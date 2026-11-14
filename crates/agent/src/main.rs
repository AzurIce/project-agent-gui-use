use std::path::PathBuf;
use std::time::Instant;

use anyhow::{Result, ensure};
use clap::{Parser, Subcommand};
use gui_use_agent::{
    agent::{self, Limits},
    api, bootstrap,
    executor::{Config, Executor},
    model::Model,
    modules::Bundle,
    offline::Fixture,
    worker,
};

#[derive(Parser)]
#[command(
    version,
    about = "Event-driven Android agent with background JavaScript PTC tasks"
)]
struct Args {
    #[arg(long, global = true)]
    state_dir: Option<PathBuf>,
    #[arg(long, global = true)]
    device: Option<String>,
    /// Select a USB phone by adb serial; otherwise reuse one connection or auto-detect one installed phone.
    #[arg(long, global = true, env = "GUI_USE_SERIAL")]
    serial: Option<String>,
    /// Enable app launch, UI actions and gestures. Android allowlisting still applies.
    #[arg(long, global = true)]
    allow_actions: bool,
    /// Additionally permit notification replies; not a blanket approval to send messages.
    #[arg(long, global = true)]
    allow_notification_reply: bool,
    #[arg(long, global = true, default_value_t = 30000)]
    code_timeout_ms: u64,
    /// Record full model/tool payloads and timings as private JSONL. Creates a new file; may contain sensitive content.
    #[arg(long, global = true)]
    log_file: Option<PathBuf>,
    /// Read an explicit modules.json source allowlist; snapshot once before the task starts.
    #[arg(long, global = true)]
    module_dir: Option<PathBuf>,
    /// Grant a user PTC workspace to the agent; candidates require offline tests before activation.
    #[arg(long, global = true)]
    ptc_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    /// List/read embedded repository assets, without a checkout, model or device.
    Builtin { path: Option<String> },
    /// Execute an embedded test entry and optional embedded RPC fixture, offline.
    TestBuiltin {
        path: String,
        #[arg(long)]
        fixture: Option<String>,
    },
    /// Offline user workspace request as a JSON object (same API as the model tool).
    Workspace { request: String },
    /// Run a natural-language task against an OpenAI-compatible chat-completions API.
    Run {
        task: String,
        #[arg(
            long,
            env = "GUI_USE_BASE_URL",
            default_value = "https://api.deepseek.com"
        )]
        base_url: String,
        #[arg(long, env = "GUI_USE_MODEL", default_value = "deepseek-flash")]
        model: String,
        /// Read a token privately; never pass the token itself as a CLI argument.
        #[arg(long, env = "GUI_USE_API_KEY_FILE")]
        api_key_file: Option<PathBuf>,
        /// Provider-specific thinking switch (supported by DeepSeek); omitted by default.
        #[arg(long, env = "GUI_USE_THINKING", value_enum)]
        thinking: Option<Thinking>,
        /// Optional step limit within this user turn. Omit to run until completion or Ctrl-C.
        #[arg(long, visible_alias = "max-turns")]
        max_steps: Option<usize>,
    },
    /// Execute a local PTC program without a model (same runtime and permission policy).
    Exec {
        #[arg(long)]
        file: PathBuf,
    },
    /// Execute a PTC test offline, with strict fixture RPCs and no phone/model/host connection.
    Test {
        #[arg(long)]
        file: PathBuf,
        /// JSON {calls:[{method,params,result|error}]}; omitted means no RPC is allowed.
        #[arg(long)]
        fixture: Option<PathBuf>,
    },
    /// List pinned module names, SHA-256 hashes and descriptions without a device or model.
    Modules,
    /// Inspect the Rust-derived API without connecting to a device or model.
    Api { method: Option<String> },
    /// Automatically prepare host/USB connection and keep it available until Ctrl-C.
    Connect,
    #[command(hide = true)]
    PtcWorker,
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum Thinking {
    Enabled,
    Disabled,
}

fn main() -> Result<()> {
    let args = Args::parse();
    if matches!(args.command, Action::PtcWorker) {
        return worker::run();
    }
    gui_use_agent::logging::init(args.log_file.as_deref())?;
    let started = Instant::now();
    let session = tracing::info_span!("agent_session", session_id = %format!("{}-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis(), std::process::id()));
    let _entered = session.enter();
    if let Some(path) = &args.log_file {
        tracing::warn!(path = %path.display(), "详细日志已启用，包含模型请求、推理和界面正文；请勿公开分享");
    }
    tracing::info!(event = "session.started", "Agent session started");
    let result = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?
        .block_on(run(args));
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(()) => tracing::info!(
            event = "session.completed",
            elapsed_ms,
            "Agent session completed"
        ),
        Err(error) => {
            tracing::error!(event = "session.failed", elapsed_ms, error = %error, "Agent session failed or interrupted")
        }
    }
    result
}

async fn run(args: Args) -> Result<()> {
    if let Action::Api { method } = args.command {
        println!(
            "{}",
            serde_json::to_string_pretty(
                &method.map_or_else(api::catalog, |name| api::help(&name))
            )?
        );
        return Ok(());
    }
    ensure!(
        (100..=120000).contains(&args.code_timeout_ms),
        "Code timeout must be between 100 and 120000 ms"
    );
    let modules = Bundle::load(args.module_dir.as_deref())?;
    let workspace = args
        .ptc_dir
        .as_deref()
        .map(gui_use_agent::workspace::Workspace::open)
        .transpose()?;
    if let Action::Builtin { path } = &args.command {
        match path {
            Some(path) => print!("{}", gui_use_agent::embedded::read(path)?),
            None => println!("{}", gui_use_agent::embedded::catalog()),
        }
        return Ok(());
    }
    if let Action::Workspace { request } = &args.command {
        let result = workspace
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("workspace requires --ptc-dir"))?
            .handle(
                serde_json::from_str(request)?,
                &modules,
                &std::env::current_exe()?,
                args.code_timeout_ms,
            )
            .await?;
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }
    if matches!(args.command, Action::Modules) {
        println!(
            "{}",
            serde_json::to_string_pretty(&{
                let modules = match &workspace {
                    Some(w) => w.bundle(&modules)?,
                    None => modules.clone(),
                };
                serde_json::json!({"bundle":modules.id(),"modules":modules.catalog(),"aliases":modules.aliases,"revisions":modules.revisions})
            })?
        );
        return Ok(());
    }
    let directory = args.state_dir.unwrap_or_else(|| {
        std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| ".".into()))
                    .join(".local/state")
            })
            .join("gui-use")
    });
    let run_id = format!(
        "{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis(),
        std::process::id()
    );
    let artifacts = directory.join("agent-artifacts").join(run_id);
    if let Action::TestBuiltin { path, fixture } = &args.command {
        let code = gui_use_agent::embedded::read(path)?;
        let fixture = Fixture::parse(match fixture {
            Some(path) => gui_use_agent::embedded::read(path)?,
            None => "{}",
        })?;
        let mut executor = Executor::new(Config {
            worker: std::env::current_exe()?,
            directory,
            device: "offline-fixture".into(),
            artifacts,
            allow_actions: true,
            allow_notification_reply: true,
            timeout_ms: args.code_timeout_ms,
        })
        .with_modules(match &workspace {
            Some(w) => w.bundle(&modules)?,
            None => modules,
        })
        .with_fixture(fixture);
        let report = executor.execute(code).await;
        println!("{}", serde_json::to_string_pretty(&report)?);
        ensure!(report.ok, "Embedded offline test failed");
        return Ok(());
    }
    if let Action::Test { file, fixture } = &args.command {
        let code = read_code(file)?;
        let fixture = match fixture {
            Some(path) => {
                ensure!(
                    std::fs::metadata(path)?.is_file()
                        && std::fs::metadata(path)?.len() <= 16 * 1024 * 1024,
                    "Fixture must be a regular file of at most 16 MiB"
                );
                use std::io::Read;
                let mut fixture = String::new();
                std::fs::File::open(path)?
                    .take(16 * 1024 * 1024 + 1)
                    .read_to_string(&mut fixture)?;
                ensure!(fixture.len() <= 16 * 1024 * 1024, "Fixture exceeds 16 MiB");
                Fixture::parse(&fixture)?
            }
            None => Fixture::parse("{}")?,
        };
        let mut executor = Executor::new(Config {
            worker: std::env::current_exe()?,
            directory,
            device: "offline-fixture".into(),
            artifacts,
            // These permit matching MOCK actions only. The fixture backend has no host fallback.
            allow_actions: true,
            allow_notification_reply: true,
            timeout_ms: args.code_timeout_ms,
        })
        .with_modules(match &workspace {
            Some(w) => w.bundle(&modules)?,
            None => modules.clone(),
        })
        .with_fixture(fixture);
        let work = executor.execute(&code);
        let report = tokio::select! {
            report = work => report,
            _ = tokio::signal::ctrl_c() => anyhow::bail!("Offline test interrupted; worker terminated"),
        };
        println!("{}", serde_json::to_string_pretty(&report)?);
        ensure!(report.ok, "Offline PTC test failed");
        return Ok(());
    }
    let work = async {
        // Validate the model configuration before touching a phone; don't pay for a
        // model request until host/device preparation has succeeded.
        let model = if let Action::Run {
            base_url,
            model,
            api_key_file,
            thinking,
            max_steps,
            ..
        } = &args.command
        {
            ensure!(
                max_steps.is_none_or(|steps| steps > 0),
                "max-steps must be positive when specified"
            );
            let key = match api_key_file {
                Some(path) => {
                    ensure!(
                        std::fs::metadata(path)?.len() <= 16384,
                        "API key file exceeds limit"
                    );
                    Some(std::fs::read_to_string(path)?.trim().to_owned())
                }
                None => std::env::var("GUI_USE_API_KEY")
                    .or_else(|_| std::env::var("DEEPSEEK_API_KEY"))
                    .ok(),
            };
            if base_url == "https://api.deepseek.com" {
                ensure!(
                    key.as_ref()
                        .is_some_and(|key| !key.is_empty() && key != "DEEPSEEK_API_KEY"),
                    "请先设置 DEEPSEEK_API_KEY 或 GUI_USE_API_KEY（需要变量内容，不是变量名称）"
                );
            }
            let mut configured =
                Model::new(base_url, model.clone(), key)?.with_workspace(workspace.is_some());
            if let Some(thinking) = thinking {
                configured = configured.with_thinking(matches!(thinking, Thinking::Enabled));
            } else if base_url == "https://api.deepseek.com" {
                configured = configured.with_thinking(false);
            }
            Some(configured)
        } else {
            None
        };
        let connection =
            bootstrap::prepare(&directory, args.device.as_deref(), args.serial.as_deref()).await?;
        if matches!(args.command, Action::Connect) {
            tracing::info!("已连接，手机服务可在后台运行。按 Ctrl-C 退出电脑端 host。");
            std::future::pending::<()>().await;
        }
        let mut executor = Executor::new(Config {
            worker: std::env::current_exe()?,
            directory,
            device: connection.device.clone(),
            artifacts: artifacts.clone(),
            allow_actions: args.allow_actions,
            allow_notification_reply: args.allow_notification_reply,
            timeout_ms: args.code_timeout_ms,
        })
        .with_modules(modules);
        executor.workspace = workspace.clone();
        match args.command {
            Action::Exec { file } => {
                if let Some(workspace) = &workspace {
                    executor.set_modules(workspace.bundle(&executor.bundle())?);
                }
                let code = read_code(&file)?;
                let report = executor.execute(&code).await;
                println!("{}", serde_json::to_string_pretty(&report)?);
                ensure!(report.ok, "PTC execution did not complete successfully");
            }
            Action::Run {
                task, max_steps, ..
            } => {
                let outcome = agent::run(
                    model.as_ref().expect("configured model"),
                    executor,
                    &task,
                    Limits { steps: max_steps },
                )
                .await?;
                println!("{}", serde_json::to_string_pretty(&outcome)?);
            }
            _ => unreachable!(),
        }
        if artifacts.exists() {
            tracing::info!(path = %artifacts.display(), "Private screenshot artifacts");
        }
        Ok(())
    };
    tokio::select! {
        result = work => result,
        _ = tokio::signal::ctrl_c() => anyhow::bail!("Interrupted; PTC worker terminated. Device side effects are not rolled back."),
    }
}

fn read_code(path: &std::path::Path) -> Result<String> {
    use std::io::Read;
    ensure!(
        std::fs::metadata(path)?.is_file(),
        "Code entry must be a regular file"
    );
    let mut code = String::new();
    std::fs::File::open(path)?
        .take(worker::CODE_LIMIT as u64 + 1)
        .read_to_string(&mut code)?;
    ensure!(code.len() <= worker::CODE_LIMIT, "Code file exceeds 32 KiB");
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_does_not_limit_steps_unless_explicitly_requested() {
        let args = Args::try_parse_from(["gui-use-agent", "run", "list apps"]).unwrap();
        assert!(matches!(
            args.command,
            Action::Run {
                max_steps: None,
                ..
            }
        ));
        for flag in ["--max-steps", "--max-turns"] {
            let args = Args::try_parse_from(["gui-use-agent", "run", flag, "100000", "list apps"])
                .unwrap();
            assert!(matches!(
                args.command,
                Action::Run {
                    max_steps: Some(100000),
                    ..
                }
            ));
        }
    }
}
