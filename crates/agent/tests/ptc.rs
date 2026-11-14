use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

use gui_use_agent::{
    agent::{self, Limits},
    executor::{Config, Executor, read_frame},
    model::Model,
    runtime::Runtime,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixListener};
use tracing::instrument::WithSubscriber;

#[derive(Clone, Default)]
struct LogBuffer(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for LogBuffer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl LogBuffer {
    fn events(&self) -> Vec<Value> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn subscriber(&self) -> impl tracing::Subscriber + Send + Sync + 'static {
        let buffer = self.clone();
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .with_writer(move || buffer.clone())
            .json()
            .finish()
    }
}

fn executor(directory: &std::path::Path, actions: bool) -> Executor {
    Executor::new(Config {
        worker: env!("CARGO_BIN_EXE_gui-use-agent").into(),
        directory: directory.into(),
        device: "fixture-device".into(),
        artifacts: directory.join("artifacts"),
        allow_actions: actions,
        allow_notification_reply: false,
        timeout_ms: 3000,
    })
}

struct Host {
    task: tokio::task::JoinHandle<()>,
    calls: Arc<AtomicUsize>,
    count: Arc<AtomicUsize>,
    events: Arc<std::sync::Mutex<Vec<Value>>>,
    changed: Arc<tokio::sync::Notify>,
}

#[tokio::test]
async fn workspace_runtime_rejects_busy_activation_and_pins_each_job() {
    let dir = tempfile::tempdir().unwrap();
    let _host = host(dir.path()).await;
    let packages = tempfile::tempdir().unwrap();
    let workspace = gui_use_agent::workspace::Workspace::open(packages.path()).unwrap();
    let mut exec = executor(dir.path(), false);
    exec.workspace = Some(workspace);
    let mut runtime = Runtime::new(exec).await.unwrap();
    for (path, content) in [
        (
            "demo/package.json",
            r#"{"description":"runtime fixture","tests":[{"file":"tests/test.js"}]}"#,
        ),
        ("demo/index.js", "export const answer=42;"),
        ("demo/tests/test.js", "return true;"),
    ] {
        let result = runtime
            .call_tool(
                "ptc_workspace",
                &json!({"op":"write","path":path,"content":content}).to_string(),
            )
            .await;
        assert_eq!(result["written"], true, "{result}");
    }
    let tested = runtime
        .call_tool("ptc_workspace", r#"{"op":"test","package":"demo"}"#)
        .await;
    let result = runtime
        .call_tool(
            "ptc_workspace",
            &json!({"op":"activate","package":"demo","revision":tested["revision"]}).to_string(),
        )
        .await;
    assert_eq!(result["activated"], true, "{result}");
    runtime.submit("await android.ui.wait({until:'text',value:'slow'}); return (await import('@user/demo')).answer;".into()).unwrap();
    let result = runtime
        .call_tool(
            "ptc_workspace",
            &json!({"op":"rollback","package":"demo","revision":tested["revision"]}).to_string(),
        )
        .await;
    assert!(
        result["error"].as_str().unwrap().contains("active"),
        "{result}"
    );
    let read = runtime
        .call_tool("ptc_workspace", r#"{"op":"read","path":"demo/index.js"}"#)
        .await;
    runtime.call_tool("ptc_workspace",&json!({"op":"write","path":"demo/index.js","content":"export const answer=7;","expected":read["sha256"]}).to_string()).await;
    let status = runtime.wait_task("task-1", 3000).await.unwrap();
    assert_eq!(status["report"]["result"], 42, "{status}");
    let tested = runtime
        .call_tool("ptc_workspace", r#"{"op":"test","package":"demo"}"#)
        .await;
    let result = runtime
        .call_tool(
            "ptc_workspace",
            &json!({"op":"activate","package":"demo","revision":tested["revision"]}).to_string(),
        )
        .await;
    assert_eq!(result["activated"], true, "{result}");
    runtime
        .submit("return (await import('@user/demo')).answer;".into())
        .unwrap();
    let status = runtime.wait_task("task-2", 3000).await.unwrap();
    assert_eq!(status["report"]["result"], 7, "{status}");
}

impl Host {
    fn emit(&self, kind: &str, data: Value) {
        let mut events = self.events.lock().unwrap();
        let seq = events.len() + 1;
        events.push(json!({"cursor":seq,"device":"fixture-device","session":1,"event":{"jsonrpc":"2.0","method":"events","params":{"seq":seq,"ts":"2026-11-13T00:00:00Z","type":kind,"data":data}},"reconcile_required":false}));
        drop(events);
        self.changed.notify_waiters();
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn host(directory: &std::path::Path) -> Host {
    let listener = UnixListener::bind(directory.join("control.sock")).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let count = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let counter = count.clone();
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let changed = Arc::new(tokio::sync::Notify::new());
    let history = events.clone();
    let signal = changed.clone();
    let task = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            let stream = tokio::select! {
                incoming = listener.accept() => incoming.unwrap().0,
                _ = connections.join_next(), if !connections.is_empty() => continue,
            };
            let seen = seen.clone();
            let counter = counter.clone();
            let history = history.clone();
            let signal = signal.clone();
            connections.spawn(async move {
            let (reader, mut writer) = stream.into_split();
            let request: Value = serde_json::from_slice(
                &read_frame(&mut BufReader::new(reader), 65536)
                    .await
                    .unwrap(),
            )
            .unwrap();
            if request["method"] == "host.devices" {
                writer
                    .write_all(b"{\"result\":[{\"id\":\"fixture-device\"}]}\n")
                    .await
                    .unwrap();
                return;
            }
            assert_eq!(request["device"], "fixture-device");
            if request["method"] == "host.events.wait" {
                let after = request["params"]["after"].as_u64();
                let timeout = request["timeout_ms"].as_u64().unwrap();
                let batch = || {
                    let events = history.lock().unwrap();
                    let cursor = events.len() as u64;
                    let selected = after.map_or_else(Vec::new, |after| events.iter().filter(|event| event["cursor"].as_u64().unwrap() > after).cloned().collect::<Vec<_>>());
                    json!({"result":{"cursor":cursor,"events":selected,"reconcile_required":false}})
                };
                let response = tokio::time::timeout(Duration::from_millis(timeout), async {
                    loop {
                        let notified = signal.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        let response = batch();
                        if after.is_none() || response["result"]["cursor"].as_u64() != after { return response; }
                        notified.await;
                    }
                }).await.unwrap_or_else(|_| batch());
                let _ = writer.write_all(format!("{response}\n").as_bytes()).await;
                return;
            }
            seen.fetch_add(1, Ordering::Relaxed);
            let response = match request["method"].as_str().unwrap() {
                "ui.snapshot" => {
                    let mut nodes = (0..1000).map(|i| json!({"id":format!("background-{i}"),"text":format!("PRIVATE_UNSELECTED_ROW_{i}"),"actions":[]})).collect::<Vec<_>>();
                    nodes.push(json!({"id":"increment","text":"Increment","actions":["click"]}));
                    nodes.push(json!({"id":"counter","text":format!("Count: {}",counter.load(Ordering::Relaxed)),"actions":[]}));
                    json!({"result":{"package_name":"dev.azurice.guiuse","nodes":nodes,"truncated":false}})
                }
                "ui.act" => {
                    counter.fetch_add(1, Ordering::Relaxed);
                    json!({"result":{"changed":true}})
                }
                "app.list" => json!({"result":{"apps":[]}}),
                "ui.screenshot" => {
                    json!({"result":{"mime":"image/png","width":1,"height":1,"bytes":11},"binary":"iVBORw0KGgpQTkc="})
                }
                "ui.wait" => {
                    if request["params"]["value"] == "blocked" {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                    if request["params"]["value"] == "slow" {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    json!({"result":{"matched":true}})
                }
                _ => panic!("Unexpected method: {}", request["method"]),
            };
            let _ = writer.write_all(format!("{response}\n").as_bytes()).await;
            });
        }
    });
    Host {
        task,
        calls,
        count,
        events,
        changed,
    }
}

async fn scripted_model(replies: Vec<Value>) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
    scripted_model_status(replies, 200).await
}

async fn scripted_model_status(
    replies: Vec<Value>,
    status: u16,
) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
    scripted_model_hook(replies, status, |_| async {}).await
}

async fn scripted_model_hook<F, Fut>(
    replies: Vec<Value>,
    status: u16,
    mut before_reply: F,
) -> (String, tokio::task::JoinHandle<Vec<Value>>)
where
    F: FnMut(usize) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let mut requests = Vec::new();
        for (index, reply) in replies.into_iter().enumerate() {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut header = String::new();
            reader.read_line(&mut header).await.unwrap();
            assert!(header.starts_with("POST /v1/chat/completions "));
            let mut length = 0;
            loop {
                header.clear();
                reader.read_line(&mut header).await.unwrap();
                if header == "\r\n" {
                    break;
                }
                if let Some(value) = header.to_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse::<usize>().unwrap();
                }
            }
            assert!(length <= 1024 * 1024);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            requests.push(serde_json::from_slice(&body).unwrap());
            before_reply(index).await;
            let body = reply.to_string();
            reader.get_mut().write_all(format!("HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        }
        requests
    });
    (format!("http://{address}/v1"), task)
}

fn tool(id: &str, code: &str) -> Value {
    json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":id,"type":"function","function":{"name":"android_code","arguments":json!({"code":code}).to_string()}}]}}],
        "usage":{"prompt_tokens":100,"completion_tokens":20}})
}

fn done(text: &str) -> Value {
    json!({"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":text}}]})
}

fn runtime_tool(id: &str, name: &str, arguments: Value) -> Value {
    json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"reasoning_content":"","tool_calls":[{"id":id,"type":"function","function":{"name":name,"arguments":arguments.to_string()}}]}}]})
}

/// Normal short PTC calls return their report in the same tool result.
async fn scripted_agent(replies: Vec<Value>) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
    scripted_model(replies).await
}

#[tokio::test]
async fn model_code_host_loop_filters_large_trees_and_verifies_actions() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let executor = executor(directory.path(), true);
    let (base, server) = scripted_agent(vec![
        tool("inspect", "const s=await android.ui.snapshot({filter:'all'}); state.before=Number(s.nodes.find(n=>n.text?.startsWith('Count:')).text.split(':')[1]); return {before:state.before};"),
        tool("act", "const s=await android.ui.snapshot({filter:'all'}); const n=s.nodes.find(n=>n.text==='Increment'); await android.ui.act({node:n.id,action:'click'}); await android.ui.wait({until:'idle'}); const after=await android.ui.snapshot({filter:'all'}); return {before:state.before,after:after.nodes.find(n=>n.text?.startsWith('Count:')).text};"),
        done("Verified Count: 1"),
    ]).await;
    let model = Model::new(&base, "fixture-model".into(), None).unwrap();
    let outcome = agent::run(
        &model,
        executor,
        "Click Increment once and verify",
        Limits::default(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.code_executions, 2);
    assert_eq!(outcome.steps, 3); // Two code blocks + final answer, not seven control rounds.
    assert_eq!(outcome.rpc_calls, 5);
    assert_eq!(outcome.answer, "Verified Count: 1");
    assert_eq!(host.count.load(Ordering::Relaxed), 1);
    assert!(outcome.rpc_response_bytes > 100 * outcome.tool_result_bytes);
    let requests = server.await.unwrap();
    assert_eq!(requests[0]["tools"].as_array().unwrap().len(), 3);
    assert!(
        requests[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["function"]["name"] != "events_wait")
    );
    assert!(requests[0].get("thinking").is_none());
    for request in &requests {
        assert!(!request.to_string().contains("PRIVATE_UNSELECTED_ROW"));
    }
    let tools = requests.last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .collect::<Vec<_>>();
    let result: Value = serde_json::from_str(tools[1]["content"].as_str().unwrap()).unwrap();
    assert_eq!(
        result["report"]["result"],
        json!({"before":0,"after":"Count: 1"})
    );
    assert!(result["report"].get("state").is_none());
}

#[tokio::test]
async fn deepseek_thinking_payload_is_retained_across_tool_rounds() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let reasoning = "opaque-provider-payload\n原样保留";
    let mut first = tool("first", "state.n=41; return state.n;");
    first["choices"][0]["message"]["reasoning_content"] = json!(reasoning);
    let mut second = tool("second", "return state.n+1;");
    second["choices"][0]["message"]["reasoning_content"] = json!("");
    let (base, server) = scripted_agent(vec![first, second, done("42")]).await;
    let model = Model::new(&base, "deepseek-flash".into(), None)
        .unwrap()
        .with_thinking(true);
    let outcome = agent::run(&model, executor, "Compute 42", Limits::default())
        .await
        .unwrap();
    assert_eq!(outcome.answer, "42");
    let requests = server.await.unwrap();
    for request in &requests {
        assert_eq!(request["thinking"], json!({"type":"enabled"}));
    }
    let codes = requests.last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["tool_calls"][0]["function"]["name"] == "android_code")
        .collect::<Vec<_>>();
    assert_eq!(codes[0]["reasoning_content"], reasoning);
    assert!(codes[0]["content"].is_null());
    assert_eq!(codes[1]["reasoning_content"], "");
    assert_eq!(requests[1]["messages"][2]["reasoning_content"], reasoning);
}

#[tokio::test]
async fn deepseek_non_thinking_mode_can_be_selected_explicitly() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let (base, server) = scripted_model(vec![done("Ready")]).await;
    let model = Model::new(&base, "deepseek-flash".into(), None)
        .unwrap()
        .with_thinking(false);
    agent::run(&model, executor, "Say ready", Limits::default())
        .await
        .unwrap();
    assert_eq!(
        server.await.unwrap()[0]["thinking"],
        json!({"type":"disabled"})
    );
}

#[tokio::test]
async fn permissions_are_enforced_outside_javascript() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut executor = executor(directory.path(), false);
    let denied = executor
        .execute("await android.ui.act({node:'increment',action:'click'});")
        .await;
    assert!(!denied.ok && denied.error.unwrap().contains("Actions are disabled"));
    assert_eq!(host.calls.load(Ordering::Relaxed), 0);
    executor.config.allow_actions = true;
    let denied = executor
        .execute("await android.notification.reply({key:'n',text:'no'});")
        .await;
    assert!(!denied.ok && denied.error.unwrap().contains("replies are disabled"));
    let bypass = executor
        .execute("return JSON.parse(__rpc('host.read_secret','{}'));")
        .await;
    assert!(
        bypass.result["error"]["message"]
            .as_str()
            .unwrap()
            .contains("not exposed")
    );
    assert_eq!(host.calls.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn screenshots_are_private_artifacts_not_base64_in_model_results() {
    use std::os::unix::fs::PermissionsExt;
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let mut executor = executor(directory.path(), false);
    let result = executor
        .execute("return await android.ui.screenshot({max_width:320});")
        .await;
    assert!(result.ok, "{:?}", result.error);
    assert_eq!(result.result["artifact"], "screenshot-1.png");
    let path = directory.path().join("artifacts/screenshot-1.png");
    assert_eq!(
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!serde_json::to_string(&result).unwrap().contains("iVBOR"));
}

#[tokio::test]
async fn deadline_kills_worker_even_when_rpc_is_blocked_and_state_is_not_committed() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut executor = executor(directory.path(), true);
    assert!(executor.execute("state.kept='yes'; return null;").await.ok);
    executor.config.timeout_ms = 200;
    let started = Instant::now();
    let result = executor.execute("state.kept='no'; await android.ui.act({node:'increment',action:'click'}); await android.ui.wait({until:'text',value:'blocked'});").await;
    assert!(!result.ok && result.error.unwrap().contains("NOT rolled back"));
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(host.count.load(Ordering::Relaxed), 1);
    assert_eq!(executor.execute("return state.kept;").await.result, "yes");
}

#[tokio::test]
async fn malformed_arguments_can_be_repaired_without_executing_unknown_tools() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let mut bad = tool("bad", "return 1;");
    bad["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"] = json!("not JSON");
    let (base, server) = scripted_agent(vec![bad, tool("retry", "return 42;"), done("42")]).await;
    let outcome = agent::run(
        &Model::new(&base, "fixture".into(), None).unwrap(),
        executor,
        "Compute 42",
        Limits::default(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.code_executions, 1);
    assert_eq!(outcome.rpc_calls, 0);
    assert!(
        server.await.unwrap()[1]
            .to_string()
            .contains("no code executed")
    );
    let mut bad = tool("unknown", "return 1;");
    bad["choices"][0]["message"]["tool_calls"][0]["function"]["name"] = json!("shell");
    let (base, server) = scripted_model(vec![bad]).await;
    assert!(
        agent::run(
            &Model::new(&base, "fixture".into(), None).unwrap(),
            self::executor(directory.path(), false),
            "Test",
            Limits::default()
        )
        .await
        .is_err()
    );
    server.await.unwrap();
}

#[tokio::test]
async fn explicitly_requested_step_limit_does_not_report_unfinished_tasks_as_success() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let (base, server) = scripted_model(vec![tool("one", "return 1;")]).await;
    let model = Model::new(&base, "fixture".into(), None).unwrap();
    assert!(
        agent::run(&model, executor, "Test", Limits { steps: Some(1) })
            .await
            .unwrap_err()
            .to_string()
            .contains("--max-steps limit")
    );
    server.await.unwrap();
}

#[tokio::test]
async fn default_run_continues_without_step_rpc_or_context_budgets() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let mut replies = Vec::new();
    for step in 0..13 {
        let calls = if step == 0 { 40 } else { 11 };
        let code = format!(
            "for(let i=0;i<{calls};i++) await android.app.list({{}}); state.n=(state.n||0)+1; return state.n; /*{}*/",
            "x".repeat(16 * 1024)
        );
        replies.push(tool(&format!("step-{step}"), &code));
    }
    replies.push(done("Finished after thirteen code executions"));
    let (base, server) = scripted_agent(replies).await;
    let outcome = agent::run(
        &Model::new(&base, "fixture".into(), None).unwrap(),
        executor,
        "Continue until done",
        Limits::default(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.turns, 1);
    assert_eq!(outcome.steps, 14);
    assert_eq!(outcome.code_executions, 13);
    assert_eq!(outcome.rpc_calls, 172);
    assert_eq!(host.calls.load(Ordering::Relaxed), 172);
    assert_eq!(outcome.answer, "Finished after thirteen code executions");
    let requests = server.await.unwrap();
    assert!(requests.last().unwrap()["messages"].to_string().len() > 192 * 1024);
}

#[test]
fn model_urls_do_not_allow_remote_cleartext_or_url_credentials() {
    for base in [
        "http://example.com/v1",
        "https://token@example.com/v1",
        "https://example.com/v1?key=secret",
    ] {
        assert!(Model::new(base, "test".into(), None).is_err());
    }
}

#[test]
fn cli_api_needs_no_model_device_or_running_host() {
    let directory = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .args(["--state-dir", directory.path().to_str().unwrap(), "api"])
        .env("GUI_USE_ADB", "/missing/adb")
        .output()
        .unwrap();
    assert!(output.status.success());
    let catalog: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        catalog.as_array().unwrap().len(),
        gui_use_protocol::METHODS.len()
    );
    assert!(!directory.path().join("pairing.json").exists());
}

#[test]
fn missing_deepseek_key_fails_before_initializing_host_or_touching_usb() {
    let directory = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .args([
            "--state-dir",
            directory.path().to_str().unwrap(),
            "run",
            "--base-url",
            "https://api.deepseek.com",
            "list apps",
        ])
        .env_remove("GUI_USE_API_KEY_FILE")
        .env_remove("GUI_USE_API_KEY")
        .env_remove("DEEPSEEK_API_KEY")
        .env("GUI_USE_ADB", "/missing/adb")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("请先设置 DEEPSEEK_API_KEY"));
    assert!(!directory.path().join("pairing.json").exists());
}

#[tokio::test]
async fn tracing_reports_each_llm_usage_and_rpc_in_steps_of_one_turn() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let executor = executor(directory.path(), false);
    let mut first = tool(
        "inspect",
        "const s=await android.ui.snapshot({filter:'all'}); return {nodes:s.nodes.length};",
    );
    first["usage"] = json!({"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,
        "prompt_cache_hit_tokens":80,"prompt_cache_miss_tokens":20,
        "completion_tokens_details":{"reasoning_tokens":6},"cost":0.01});
    let mut last = done("1002 nodes");
    last["usage"] = json!({"prompt_tokens":50,"completion_tokens":4,"total_tokens":54,
        "prompt_cache_hit_tokens":40,"prompt_cache_miss_tokens":10,
        "completion_tokens_details":{"reasoning_tokens":0},"cost":0.005});
    let (base, server) = scripted_agent(vec![first, last]).await;
    let model = Model::new(
        &base,
        "fixture".into(),
        Some("MODEL_KEY_MUST_NOT_APPEAR".into()),
    )
    .unwrap();
    let logs = LogBuffer::default();
    let outcome = agent::run(&model, executor, "Inspect nodes", Limits::default())
        .with_subscriber(logs.subscriber())
        .await
        .unwrap();
    assert_eq!(outcome.turns, 1);
    assert_eq!(outcome.steps, 2);
    assert_eq!(outcome.usage["total_tokens"], 174);
    assert_eq!(outcome.usage["prompt_cache_hit_tokens"], 120);
    assert_eq!(
        outcome.usage["completion_tokens_details"]["reasoning_tokens"],
        6
    );
    assert!((outcome.usage["cost"].as_f64().unwrap() - 0.015).abs() < 0.000001);
    let events = logs.events();
    let llm = events
        .iter()
        .filter(|e| e["fields"]["event"] == "llm.completed")
        .collect::<Vec<_>>();
    assert_eq!(llm.len(), 2); // Tool execution and final answer; no model polling.
    assert_eq!(llm[0]["fields"]["input_tokens"], 100);
    assert_eq!(llm[0]["fields"]["cached_tokens"], 80);
    assert_eq!(llm[0]["fields"]["reasoning_tokens"], 6);
    assert_eq!(llm[1]["fields"]["output_tokens"], 4);
    for (index, event) in llm.iter().enumerate() {
        let spans = event["spans"].as_array().unwrap();
        assert!(
            spans
                .iter()
                .any(|span| span["name"] == "agent_turn" && span["turn"] == 1)
        );
        assert!(
            spans
                .iter()
                .any(|span| span["name"] == "step" && span["step"] == index + 1)
        );
    }
    let request = events
        .iter()
        .find(|e| e["fields"]["event"] == "rpc.request")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(request["fields"]["params"].as_str().unwrap()).unwrap(),
        json!({"filter":"all"})
    );
    assert_eq!(request["span"]["method"], "ui.snapshot");
    let response = events
        .iter()
        .find(|e| e["fields"]["event"] == "rpc.response")
        .unwrap();
    let result: Value =
        serde_json::from_str(response["fields"]["result"].as_str().unwrap()).unwrap();
    assert_eq!(result["node_count"], 1002);
    let text = events.iter().map(Value::to_string).collect::<String>();
    assert!(!text.contains("MODEL_KEY_MUST_NOT_APPEAR"));
    assert!(!text.contains("PRIVATE_UNSELECTED_ROW")); // Full trees require DEBUG.
    server.await.unwrap();
}

async fn wait_for_calls(host: &Host, count: usize) {
    tokio::time::timeout(Duration::from_secs(1), async {
        while host.calls.load(Ordering::Relaxed) < count {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn background_tasks_and_phone_events_share_an_inbox_and_cancel_preserves_state() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut runtime = Runtime::new(executor(directory.path(), true))
        .await
        .unwrap();
    let first = runtime
        .submit("state.kept='yes'; return state.kept;".into())
        .unwrap();
    assert_eq!(first["status"], "queued");
    assert!(first["report"].is_null());
    let initial = runtime.wait_events(Some(0), 1000).await.unwrap();
    assert_eq!(initial.events[0].kind, "task.completed");
    assert_eq!(runtime.status("task-1").unwrap()["report"]["result"], "yes");

    let started = Instant::now();
    runtime.submit("state.kept='no'; await android.ui.wait({until:'text',value:'blocked'}); await android.ui.act({node:'increment',action:'click'});".into()).unwrap();
    assert!(started.elapsed() < Duration::from_millis(100));
    wait_for_calls(&host, 1).await;
    assert_eq!(runtime.status("task-2").unwrap()["status"], "running");
    assert!(
        runtime
            .submit("return 99;".into())
            .unwrap_err()
            .to_string()
            .contains("still active")
    );
    host.emit(
        "ui.window_changed",
        json!({"package_name":"fixture","activity":"OtherActivity"}),
    );
    let observed = runtime
        .wait_events(Some(initial.cursor), 1000)
        .await
        .unwrap();
    assert_eq!(observed.events[0].source, "device");
    assert_eq!(observed.events[0].kind, "ui.window_changed");
    assert_eq!(runtime.status("task-2").unwrap()["status"], "running");
    assert_eq!(runtime.cancel("task-2").unwrap()["status"], "cancelling");
    let cancelled = runtime
        .wait_events(Some(observed.cursor), 1000)
        .await
        .unwrap();
    assert_eq!(cancelled.events[0].source, "task");
    assert_eq!(cancelled.events[0].kind, "task.cancelled");
    assert!(cancelled.cursor > observed.cursor);
    let status = runtime.status("task-2").unwrap();
    assert_eq!(status["status"], "cancelled");
    assert_eq!(status["report"]["cancelled"], true);
    assert_eq!(status["report"]["stats"]["rpc_calls"], 1);
    assert!(
        status["report"]["error"]
            .as_str()
            .unwrap()
            .contains("NOT rolled back")
    );
    assert_eq!(runtime.status("task-2").unwrap(), status);
    assert_eq!(runtime.cancel("task-2").unwrap(), status);
    assert_eq!(host.count.load(Ordering::Relaxed), 0);
    runtime.submit("return state.kept;".into()).unwrap();
    runtime
        .wait_events(Some(cancelled.cursor), 1000)
        .await
        .unwrap();
    assert_eq!(runtime.status("task-3").unwrap()["report"]["result"], "yes");
    assert_eq!(runtime.stats().code_executions, 3);
    assert_eq!(runtime.stats().rpc_calls, 1);
}

#[tokio::test]
async fn task_failure_is_an_event_but_the_result_is_retained_and_replayable() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let mut executor = executor(directory.path(), false);
    executor.config.timeout_ms = 100;
    let mut runtime = Runtime::new(executor).await.unwrap();
    runtime
        .submit("await android.ui.wait({until:'text',value:'blocked'});".into())
        .unwrap();
    let events = runtime.wait_events(Some(0), 1000).await.unwrap();
    assert_eq!(events.events[0].kind, "task.failed");
    assert!(events.events[0].data.get("report").is_none());
    let status = runtime.status("task-1").unwrap();
    assert_eq!(status["status"], "failed");
    assert_eq!(status["report"]["cancelled"], false);
    assert!(
        status["report"]["error"]
            .as_str()
            .unwrap()
            .contains("deadline exceeded")
    );
    assert_eq!(
        runtime.wait_events(Some(0), 0).await.unwrap().events[0].seq,
        events.events[0].seq
    );
    assert_eq!(runtime.status("task-1").unwrap(), status);
    assert!(
        runtime
            .wait_events(None, 0)
            .await
            .unwrap()
            .events
            .is_empty()
    );
    assert!(runtime.wait_events(Some(u64::MAX), 0).await.is_err());
    assert!(runtime.wait_events(None, 30001).await.is_err());
    assert!(runtime.status("other-task").is_err());
    assert_eq!(runtime.stats().rpc_calls, 1);
}

#[tokio::test]
async fn code_wait_timeout_does_not_cancel_and_status_waits_for_the_terminal_report() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let mut runtime = Runtime::new(executor(directory.path(), false))
        .await
        .unwrap();
    let result = runtime.call_tool("android_code", &json!({"code":"await android.ui.wait({until:'text',value:'slow'}); state.done=42; return state.done;","wait_ms":1}).to_string()).await;
    assert!(matches!(
        result["status"].as_str().unwrap(),
        "queued" | "running"
    ));
    assert!(result["report"].is_null());
    let result = runtime
        .call_tool("task_status", r#"{"task_id":"task-1"}"#)
        .await;
    assert_eq!(result["status"], "completed");
    assert_eq!(result["report"]["result"], 42);
    assert!(runtime.take_reports().is_empty()); // Returned reports are not delivered twice.
    assert_eq!(runtime.status("task-1").unwrap(), result); // Still retained/replayable.
}

#[tokio::test]
async fn background_reports_are_automatically_delivered_once_and_bad_wait_never_submits() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let mut runtime = Runtime::new(executor(directory.path(), false))
        .await
        .unwrap();
    let bad = runtime
        .call_tool("android_code", r#"{"code":"return 1;","wait_ms":30001}"#)
        .await;
    assert_eq!(bad["ok"], false);
    assert_eq!(runtime.stats().code_executions, 0);
    runtime.submit("return 42;".into()).unwrap();
    runtime.wait_events(Some(0), 1000).await.unwrap();
    let reports = runtime.take_reports();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["report"]["result"], 42);
    assert!(runtime.take_reports().is_empty());
    assert!(runtime.unobserved_tasks().is_empty());
}

#[tokio::test]
async fn every_new_pointer_primitive_is_denied_outside_javascript_without_action_permission() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut executor = executor(directory.path(), false);
    for code in [
        "await android.ui.tap({x:1,y:1});",
        "await android.ui.double_tap({node:'n'});",
        "await android.ui.long_press({node:'n'});",
        "await android.ui.swipe({from:{x:1,y:1},to:{x:2,y:2}});",
        "await android.ui.scroll({node:'n',direction:'down'});",
    ] {
        let report = executor.execute(code).await;
        assert!(!report.ok);
        assert!(report.error.unwrap().contains("Actions are disabled"));
    }
    assert_eq!(host.calls.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn imported_helpers_cannot_bypass_broker_permissions_and_report_their_source_hashes() {
    use gui_use_agent::modules::{Bundle, Source};
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut modules = Bundle::default();
    modules.sources.insert(
        "@local/action.js".into(),
        Source {
            code: "export async function act(){return android.ui.tap({x:1,y:1});}".into(),
            description: "test permission boundary".into(),
        },
    );
    let id = modules.id();
    let mut executor = executor(directory.path(), false).with_modules(modules);
    let report = executor
        .execute("const {act}=await import('@local/action.js'); await act();")
        .await;
    assert!(!report.ok);
    assert!(report.error.unwrap().contains("Actions are disabled"));
    assert_eq!(report.module_bundle, id);
    assert_eq!(report.modules[0].name, "@local/action.js");
    assert_eq!(report.modules[0].sha256.len(), 64);
    assert_eq!(host.calls.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn dropping_runtime_stops_followup_device_actions() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let runtime = Runtime::new(executor(directory.path(), true))
        .await
        .unwrap();
    runtime.submit("await android.ui.wait({until:'text',value:'slow'}); await android.ui.act({node:'increment',action:'click'});".into()).unwrap();
    wait_for_calls(&host, 1).await;
    drop(runtime);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(host.calls.load(Ordering::Relaxed), 1);
    assert_eq!(host.count.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn model_can_inspect_and_cancel_a_task_without_waiting_for_its_rpc() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let (base, server) = scripted_model(vec![
        runtime_tool(
            "submit",
            "android_code",
            json!({"code":"await android.ui.wait({until:'text',value:'blocked'});","wait_ms":0}),
        ),
        runtime_tool(
            "inspect",
            "task_status",
            json!({"task_id":"task-1","wait_ms":0}),
        ),
        runtime_tool("cancel", "task_cancel", json!({"task_id":"task-1"})),
        runtime_tool("result", "task_status", json!({"task_id":"task-1"})),
        done("Cancelled, not completed"),
    ])
    .await;
    let started = Instant::now();
    let outcome = agent::run(
        &Model::new(&base, "fixture".into(), None).unwrap(),
        executor(directory.path(), false),
        "Inspect then cancel",
        Limits::default(),
    )
    .await
    .unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(outcome.answer, "Cancelled, not completed");
    let requests = server.await.unwrap();
    let last = requests.last().unwrap()["messages"].as_array().unwrap();
    let result = |id| {
        serde_json::from_str::<Value>(
            last.iter()
                .find(|message| message["tool_call_id"] == id)
                .unwrap()["content"]
                .as_str()
                .unwrap(),
        )
        .unwrap()
    };
    assert!(result("submit")["report"].is_null());
    assert!(matches!(
        result("inspect")["status"].as_str().unwrap(),
        "queued" | "running"
    ));
    assert_eq!(result("result")["status"], "cancelled");
}

#[tokio::test]
async fn final_answer_is_deferred_until_the_task_report_has_been_read() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let (base, server) = scripted_model(vec![
        runtime_tool("submit", "android_code", json!({"code":"await android.ui.wait({until:'text',value:'slow'}); return 42;","wait_ms":0})),
        done("Premature success"),
        done("Verified 42"),
    ])
    .await;
    let outcome = agent::run(
        &Model::new(&base, "fixture".into(), None).unwrap(),
        executor(directory.path(), false),
        "Compute 42",
        Limits::default(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.answer, "Verified 42");
    assert!(
        server.await.unwrap()[2]["messages"]
            .to_string()
            .contains("runtime.task_reports")
    );
}

#[tokio::test]
async fn automatic_phone_events_are_bounded_observations_and_do_not_consume_results() {
    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let mut runtime = Runtime::new(executor(directory.path(), false))
        .await
        .unwrap();
    host.emit(
        "notification.posted",
        json!({"key":"n","title":"untrusted","text":"x".repeat(20000)}),
    );
    let events = runtime.wait_events(Some(0), 1000).await.unwrap();
    assert_eq!(events.events[0].kind, "notification.posted");
    assert_eq!(events.events[0].data["truncated"], true);
    assert_eq!(
        events.events[0].data["data"]["text"]
            .as_str()
            .unwrap()
            .len(),
        1024
    );
    runtime.submit("return 42;".into()).unwrap();
    runtime
        .wait_events(Some(events.cursor), 1000)
        .await
        .unwrap();
    assert_eq!(runtime.drain_events().events.len(), 0);
    assert_eq!(runtime.status("task-1").unwrap()["report"]["result"], 42);
}

#[tokio::test]
async fn events_received_during_model_planning_do_not_reject_code_and_enter_context() {
    let directory = tempfile::tempdir().unwrap();
    let host = Arc::new(host(directory.path()).await);
    let event_host = host.clone();
    let (base, server) = scripted_model_hook(
        vec![tool("fresh", "return 42;"), done("Verified 42")],
        200,
        move |index| {
            let host = event_host.clone();
            async move {
                if index == 0 {
                    host.emit(
                        "ui.window_changed",
                        json!({"package_name":"fixture","activity":"ChangedDuringPlanning"}),
                    );
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        },
    )
    .await;
    let outcome = agent::run(
        &Model::new(&base, "fixture".into(), None).unwrap(),
        executor(directory.path(), false),
        "Observe then compute",
        Limits::default(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.code_executions, 1);
    assert_eq!(outcome.answer, "Verified 42");
    let requests = server.await.unwrap();
    let messages = requests[1]["messages"].as_array().unwrap();
    let result: Value = serde_json::from_str(
        messages
            .iter()
            .find(|message| message["tool_call_id"] == "fresh")
            .unwrap()["content"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(result["report"]["result"], 42);
    assert!(
        messages
            .iter()
            .filter(|message| message["role"] == "user")
            .any(|message| message["content"]
                .as_str()
                .unwrap()
                .contains("ChangedDuringPlanning"))
    );
}

#[tokio::test]
async fn tracing_marks_missing_usage_and_failed_requests_without_inventing_cost() {
    let (base, server) = scripted_model(vec![
        done("ok"),
        json!({"error":"RAW_BODY_MUST_NOT_BE_LOGGED"}),
    ])
    .await;
    let model = Model::new(&base, "fixture".into(), None).unwrap();
    let logs = LogBuffer::default();
    model
        .complete(&[json!({"role":"user","content":"test"})])
        .with_subscriber(logs.subscriber())
        .await
        .unwrap();
    assert!(
        model
            .complete(&[json!({"role":"user","content":"test"})])
            .with_subscriber(logs.subscriber())
            .await
            .is_err()
    );
    let events = logs.events();
    let success = events
        .iter()
        .find(|e| e["fields"]["event"] == "llm.completed")
        .unwrap();
    assert_eq!(success["fields"]["usage_reported"], false);
    assert!(success["fields"].get("input_tokens").is_none());
    assert!(events.iter().any(|e| e["fields"]["event"] == "llm.failed"));
    assert!(
        !events
            .iter()
            .map(Value::to_string)
            .collect::<String>()
            .contains("RAW_BODY_MUST_NOT_BE_LOGGED")
    );
    server.await.unwrap();
}

#[tokio::test]
async fn tracing_records_denied_and_interrupted_rpc_calls() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let mut executor = executor(directory.path(), false);
    let logs = LogBuffer::default();
    assert!(
        !executor
            .execute("await android.ui.act({node:'increment',action:'click'});")
            .with_subscriber(logs.subscriber())
            .await
            .ok
    );
    executor.config.timeout_ms = 100;
    assert!(
        !executor
            .execute("await android.ui.wait({until:'text',value:'blocked'});")
            .with_subscriber(logs.subscriber())
            .await
            .ok
    );
    let events = logs.events();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["fields"]["event"] == "rpc.request")
            .count(),
        2
    );
    assert!(events.iter().any(|e| e["fields"]["event"] == "rpc.error"));
    assert!(
        events
            .iter()
            .any(|e| e["fields"]["event"] == "rpc.cancelled")
    );
}

fn read_events(path: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[tokio::test]
async fn private_file_log_records_model_scripts_tools_rpc_and_timing_independently_of_console() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().unwrap();
    let host = host(directory.path()).await;
    let log_file = directory.path().join("session.jsonl");
    let code = "// SCRIPT_ONLY_MARKER\nfor(let i=0;i<2;i++) await android.app.list({});\nconst s=await android.ui.snapshot({filter:'all'});\nconst image=await android.ui.screenshot({max_width:320});\nstate.count=s.nodes.length; print('selected',state.count); return {nodes:state.count,image};";
    let mut first = tool("inspect", code);
    first["choices"][0]["message"]["reasoning_content"] = json!("PRIVATE_MODEL_REASONING");
    let (base, server) = scripted_agent(vec![
        first,
        tool("fail", "throw new Error('SCRIPT_FAILURE');"),
        done("Finished"),
    ])
    .await;
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .args([
            "--state-dir",
            directory.path().to_str().unwrap(),
            "--log-file",
            log_file.to_str().unwrap(),
            "run",
            "--base-url",
            &base,
            "--model",
            "fixture",
            "--thinking",
            "enabled",
            "Inspect fixture",
        ])
        .env_remove("GUI_USE_API_KEY_FILE")
        .env_remove("GUI_USE_SERIAL")
        .env("GUI_USE_API_KEY", "MODEL_KEY_MUST_NOT_APPEAR")
        .env("RUST_LOG", "off")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let outcome: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(outcome["steps"], 3);
    assert_eq!(host.calls.load(Ordering::Relaxed), 4);
    assert!(output.stderr.is_empty());
    assert_eq!(
        std::fs::metadata(&log_file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let events = read_events(&log_file);
    let select = |name: &str| {
        events
            .iter()
            .filter(|e| e["fields"]["event"] == name)
            .collect::<Vec<_>>()
    };
    assert_eq!(select("llm.request").len(), 3);
    assert_eq!(select("llm.response").len(), 3);
    assert_eq!(select("llm.completed").len(), 3);
    let body: Value =
        serde_json::from_str(select("llm.request")[0]["fields"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["messages"][1]["content"], "Inspect fixture");
    assert_eq!(body["thinking"]["type"], "enabled");
    let sources = select("ptc.code");
    assert_eq!(sources.len(), 2);
    assert_eq!(sources[0]["fields"]["code"], code);
    assert!(
        sources[0]["spans"]
            .as_array()
            .unwrap()
            .iter()
            .any(|span| span["name"] == "step" && span["step"] == 1)
    );
    assert_eq!(select("tool.request").len(), 2);
    assert_eq!(select("tool.response").len(), 2);
    let results = select("ptc.result");
    assert_eq!(results.len(), 2);
    let report: Value =
        serde_json::from_str(results[1]["fields"]["report"].as_str().unwrap()).unwrap();
    assert_eq!(report["ok"], false);
    assert!(report["error"].as_str().unwrap().contains("SCRIPT_FAILURE"));
    assert_eq!(select("rpc.request").len(), 4);
    assert_eq!(select("rpc.payload").len(), 4);
    for event in select("llm.completed")
        .into_iter()
        .chain(select("step.completed"))
        .chain(select("tool.response"))
        .chain(select("session.completed"))
    {
        assert!(event["fields"]["elapsed_ms"].is_u64(), "{event}");
    }
    assert_eq!(select("session.completed").len(), 1);
    assert_eq!(select("turn.result").len(), 1);
    let text = std::fs::read_to_string(&log_file).unwrap();
    assert!(text.contains("PRIVATE_MODEL_REASONING"));
    assert!(text.contains("PRIVATE_UNSELECTED_ROW"));
    assert!(!text.contains("MODEL_KEY_MUST_NOT_APPEAR"));
    assert!(!text.contains("iVBORw0KGgpQTkc="));
    server.await.unwrap();
}

#[tokio::test]
async fn console_debug_never_prints_record_only_script_or_model_payloads() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let (base, server) = scripted_agent(vec![
        tool("one", "/* PRIVATE_SCRIPT_MARKER */ return 42;"),
        done("ok"),
    ])
    .await;
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .args([
            "--state-dir",
            directory.path().to_str().unwrap(),
            "run",
            "--base-url",
            &base,
            "--model",
            "fixture",
            "PRIVATE_TASK_MARKER",
        ])
        .env_remove("GUI_USE_API_KEY_FILE")
        .env_remove("GUI_USE_SERIAL")
        .env("GUI_USE_API_KEY", "MODEL_KEY_MUST_NOT_APPEAR")
        .env("RUST_LOG", "gui_use_agent=trace")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice::<Value>(&output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("llm.completed"));
    assert!(!stderr.contains("PRIVATE_SCRIPT_MARKER"));
    assert!(!stderr.contains("PRIVATE_TASK_MARKER"));
    assert!(!stderr.contains("MODEL_KEY_MUST_NOT_APPEAR"));
    server.await.unwrap();
}

#[test]
fn file_log_never_overwrites_existing_files_or_follows_symlinks() {
    let directory = tempfile::tempdir().unwrap();
    let existing = directory.path().join("existing.jsonl");
    std::fs::write(&existing, "KEEP").unwrap();
    let link = directory.path().join("link.jsonl");
    std::os::unix::fs::symlink(&existing, &link).unwrap();
    for path in [
        &existing,
        &link,
        &directory.path().join("missing/session.jsonl"),
    ] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
            .arg("--log-file")
            .arg(path)
            .arg("api")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("Cannot create private log file"));
    }
    assert_eq!(std::fs::read_to_string(existing).unwrap(), "KEEP");
}

#[tokio::test]
async fn tracing_records_cancelled_llm_request_duration() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let model = Model::new(
        &format!("http://{}/v1", listener.local_addr().unwrap()),
        "fixture".into(),
        None,
    )
    .unwrap();
    let logs = LogBuffer::default();
    async {
        assert!(
            tokio::time::timeout(Duration::from_millis(50), model.complete(&[]))
                .await
                .is_err()
        );
    }
    .with_subscriber(logs.subscriber())
    .await;
    let events = logs.events();
    let cancelled = events
        .iter()
        .find(|e| e["fields"]["event"] == "llm.cancelled")
        .unwrap();
    assert!(cancelled["fields"]["elapsed_ms"].as_u64().unwrap() >= 40);
}

#[tokio::test]
async fn file_log_records_http_failures_and_session_duration() {
    let directory = tempfile::tempdir().unwrap();
    let _host = host(directory.path()).await;
    let log_file = directory.path().join("failure.jsonl");
    let (base, server) = scripted_model_status(
        vec![json!({"error":{"message":"FIXTURE_RATE_LIMIT", "token":"SECRET_ECHO"}})],
        429,
    )
    .await;
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .args([
            "--state-dir",
            directory.path().to_str().unwrap(),
            "--log-file",
            log_file.to_str().unwrap(),
            "run",
            "--base-url",
            &base,
            "--model",
            "fixture",
            "test failure",
        ])
        .env_remove("GUI_USE_API_KEY_FILE")
        .env_remove("GUI_USE_SERIAL")
        .env("GUI_USE_API_KEY", "MODEL_KEY_MUST_NOT_APPEAR")
        .env("RUST_LOG", "off")
        .output()
        .await
        .unwrap();
    assert!(!output.status.success());
    let events = read_events(&log_file);
    let response = events
        .iter()
        .find(|e| e["fields"]["event"] == "llm.response")
        .unwrap();
    assert_eq!(response["fields"]["status"], 429);
    assert!(events.iter().any(|e| e["fields"]["event"] == "llm.failed"));
    let failed = events
        .iter()
        .find(|e| e["fields"]["event"] == "session.failed")
        .unwrap();
    assert!(failed["fields"]["elapsed_ms"].is_u64());
    let text = std::fs::read_to_string(log_file).unwrap();
    assert!(text.contains("FIXTURE_RATE_LIMIT"));
    assert!(!text.contains("SECRET_ECHO"));
    assert!(!String::from_utf8_lossy(&output.stderr).contains("FIXTURE_RATE_LIMIT"));
    server.await.unwrap();
}
