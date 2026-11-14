use std::path::Path;
use std::process::Command;

use gui_use_agent::{
    modules::{Bundle, Source},
    worker::{self, Input},
};
use serde_json::{Value, json};

fn run(code: &str, modules: Bundle) -> worker::Output {
    worker::evaluate(
        Input {
            code: code.into(),
            state: json!({}),
            timeout_ms: 500,
            modules,
        },
        |_, _| panic!("No RPC expected"),
    )
    .unwrap()
}

fn manifest(root: &Path, modules: Value) {
    std::fs::write(
        root.join("modules.json"),
        json!({"modules":modules}).to_string(),
    )
    .unwrap();
}

#[test]
fn builtin_modules_are_real_esm_with_exports_and_discovery() {
    let output = run(
        "const {ui}=await import('@gui-use/ui'); const {equal}=await import('@gui-use/assert'); equal(ui.findOne({nodes:[{id:'n',text:'Copy'}]},{label:'Copy'}).id,'n'); return {bundle:ptc.bundle,help:ptc.help('@gui-use/ui'),modules:ptc.modules().length};",
        Bundle::default(),
    );
    assert!(output.error.is_none(), "{:?}", output.error);
    assert_eq!(output.result["bundle"], Bundle::default().id());
    assert_eq!(output.result["modules"], Bundle::default().sources.len());
    assert_eq!(output.modules_loaded.len(), 2);
}

#[test]
fn relative_imports_shared_instances_cycles_and_top_level_await_work() {
    let mut bundle = Bundle::default();
    for (name, code) in [
        (
            "@local/a/index.js",
            "import {value} from './value.js'; export const answer = await Promise.resolve(value + 1); export {next} from '../counter.js';",
        ),
        ("@local/a/value.js", "export const value = 41;"),
        (
            "@local/counter.js",
            "let count=0; export function next(){return ++count;}",
        ),
        (
            "@local/cycle-a.js",
            "import {b} from './cycle-b.js'; export const a=1; export function sum(){return a+b;}",
        ),
        (
            "@local/cycle-b.js",
            "export {a} from './cycle-a.js'; export const b=2;",
        ),
    ] {
        bundle.sources.insert(
            name.into(),
            Source {
                code: code.into(),
                description: "test".into(),
            },
        );
    }
    let code = "const a=await import('@local/a/index.js'); const b=await import('@local/counter.js'); const c=await import('@local/cycle-a.js'); return [a.answer,a.next(),b.next(),c.sum()];";
    let output = run(code, bundle.clone());
    assert!(output.error.is_none(), "{:?}", output.error);
    assert_eq!(output.result, json!([42, 1, 2, 3]));
    // Every code execution is disposable; module singletons are not hidden cross-Step state.
    assert_eq!(run(code, bundle).result, output.result);
}

#[test]
fn no_files_urls_native_modules_or_namespace_escapes_are_resolved() {
    let bundle = Bundle::default();
    for name in [
        "node:fs",
        "std",
        "fs",
        "/etc/passwd",
        "file:///etc/passwd",
        "https://example.com/a.js",
        "data:text/javascript,export default 1",
        "@local/missing.js",
        "@gui-use/ui/../../../escape.js",
    ] {
        let output = run(&format!("await import({});", json!(name)), bundle.clone());
        assert!(output.error.is_some(), "accepted {name}");
    }
    for (base, name) in [
        ("", "./file.js"),
        ("@local/a.js", "../file.js"),
        ("@local/a/b.js", "../../file.js"),
    ] {
        assert!(bundle.resolve(base, name).is_err());
    }
}

#[test]
fn module_sources_are_pinned_and_hashed_not_reloaded_mid_run() {
    let root = tempfile::tempdir().unwrap();
    manifest(
        root.path(),
        json!({"@local/math.js":{"path":"math.js","description":"answer"}}),
    );
    std::fs::write(root.path().join("math.js"), "export const answer=1;").unwrap();
    let first = Bundle::load(Some(root.path())).unwrap();
    std::fs::write(root.path().join("math.js"), "export const answer=2;").unwrap();
    let second = Bundle::load(Some(root.path())).unwrap();
    let code = "return (await import('@local/math.js')).answer;";
    assert_eq!(run(code, first.clone()).result, 1);
    assert_eq!(run(code, second.clone()).result, 2);
    assert_ne!(first.id(), second.id());
    assert_ne!(first.catalog(), second.catalog());
}

#[test]
fn manifest_rejects_traversal_symlinks_oversized_sources_and_reserved_names() {
    use std::os::unix::fs::symlink;
    let root = tempfile::tempdir().unwrap();
    for path in ["../secret.js", "/etc/passwd"] {
        manifest(
            root.path(),
            json!({"@local/a.js":{"path":path,"description":"test"}}),
        );
        assert!(Bundle::load(Some(root.path())).is_err());
    }
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.js"), "export const secret=1;").unwrap();
    symlink(outside.path(), root.path().join("link")).unwrap();
    manifest(
        root.path(),
        json!({"@local/a.js":{"path":"link/secret.js","description":"test"}}),
    );
    assert!(Bundle::load(Some(root.path())).is_err());
    std::fs::write(
        root.path().join("big.js"),
        " ".repeat(gui_use_agent::modules::MODULE_LIMIT + 1),
    )
    .unwrap();
    manifest(
        root.path(),
        json!({"@local/a.js":{"path":"big.js","description":"test"}}),
    );
    assert!(Bundle::load(Some(root.path())).is_err());
    manifest(
        root.path(),
        json!({"@gui-use/ui/index.js":{"path":"big.js","description":"override"}}),
    );
    assert!(Bundle::load(Some(root.path())).is_err());
}

fn cli(arguments: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
        .env_clear()
        .args(arguments)
        .output()
        .unwrap()
}

#[test]
fn offline_cli_runs_working_copy_helpers_and_fixture_actions_without_adb_or_model() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let modules = root.join("ptc");
    let query = modules.join("tests/query.js");
    let menu = modules.join("tests/menu.js");
    let fixture = modules.join("tests/menu.fixture.json");
    let qq = modules.join("tests/qq.js");
    let qq_menu = modules.join("tests/qq-menu.js");
    let qq_fixture = modules.join("tests/qq-menu.fixture.json");
    for (file, fixture) in [
        (&query, None),
        (&menu, Some(&fixture)),
        (&qq, None),
        (&qq_menu, Some(&qq_fixture)),
    ] {
        let mut args = vec![
            "--module-dir",
            modules.to_str().unwrap(),
            "test",
            "--file",
            file.to_str().unwrap(),
        ];
        if let Some(fixture) = fixture {
            args.extend(["--fixture", fixture.to_str().unwrap()]);
        }
        let output = cli(&args);
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["result"]["passed"], true);
        assert_eq!(report["execution_mode"], "offline_fixture");
        assert_eq!(report["module_bundle"].as_str().unwrap().len(), 64);
        assert!(
            report["modules"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["name"] == "@local/ui.js" || m["name"] == "@local/qq.js")
        );
    }
    assert!(cli(&["modules"]).status.success());
}

#[test]
fn module_initialization_is_deadline_bound_and_errors_identify_the_source() {
    let mut bundle = Bundle::default();
    bundle.sources.insert(
        "@local/failed.js".into(),
        Source {
            code: "export function fail(){throw new Error('module failure');}".into(),
            description: "test".into(),
        },
    );
    let output = run("(await import('@local/failed.js')).fail();", bundle.clone());
    let error = output.error.unwrap();
    assert!(
        error.contains("module failure") && error.contains("@local/failed.js"),
        "{error}"
    );
    bundle.sources.insert(
        "@local/spin.js".into(),
        Source {
            code: "while(true) {}".into(),
            description: "test".into(),
        },
    );
    let output = worker::evaluate(
        Input {
            code: "await import('@local/spin.js');".into(),
            state: json!({}),
            timeout_ms: 20,
            modules: bundle,
        },
        |_, _| panic!(),
    )
    .unwrap();
    assert!(output.error.is_some());
}

#[test]
fn offline_cli_fails_on_assertions_extra_calls_and_caught_fixture_mismatches() {
    let root = tempfile::tempdir().unwrap();
    let code = root.path().join("test.js");
    let fixture = root.path().join("fixture.json");
    std::fs::write(
        &fixture,
        r#"{"calls":[{"method":"app.list","params":{},"result":{"apps":[]}}]}"#,
    )
    .unwrap();
    for source in [
        "throw new Error('assertion failure');",
        "return 42;", // Expected call was never consumed.
        "try {await android.ui.snapshot({});} catch(e) {} return true;", // Mismatch cannot be swallowed.
        "await android.app.list({}); try {await android.app.list({});} catch(e) {} return true;",
    ] {
        std::fs::write(&code, source).unwrap();
        let output = cli(&[
            "test",
            "--file",
            code.to_str().unwrap(),
            "--fixture",
            fixture.to_str().unwrap(),
        ]);
        assert!(!output.status.success(), "accepted {source}");
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["ok"], false);
    }
}

#[test]
fn detailed_log_records_exact_pinned_sources_and_report_hashes() {
    let root = tempfile::tempdir().unwrap();
    manifest(
        root.path(),
        json!({"@local/helper.js":{"path":"helper.js","description":"test"}}),
    );
    let source = "export const answer = 'recorded original';";
    std::fs::write(root.path().join("helper.js"), source).unwrap();
    let entry = root.path().join("entry.js");
    std::fs::write(&entry, "return (await import('@local/helper.js')).answer;").unwrap();
    let log = root.path().join("test.jsonl");
    let output = cli(&[
        "--module-dir",
        root.path().to_str().unwrap(),
        "--log-file",
        log.to_str().unwrap(),
        "test",
        "--file",
        entry.to_str().unwrap(),
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    std::fs::write(
        root.path().join("helper.js"),
        "export const answer = 'changed after run';",
    )
    .unwrap();
    let records: Vec<Value> = std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let bundle = records
        .iter()
        .find(|r| r["fields"]["event"] == "modules.bundle")
        .unwrap();
    assert_eq!(bundle["fields"]["bundle_id"], report["module_bundle"]);
    let captured: Value =
        serde_json::from_str(bundle["fields"]["modules"].as_str().unwrap()).unwrap();
    assert_eq!(captured["sources"]["@local/helper.js"]["code"], source);
    let code = records
        .iter()
        .find(|r| r["fields"]["event"] == "ptc.code")
        .unwrap();
    assert_eq!(code["fields"]["module_bundle"], report["module_bundle"]);
    assert_eq!(report["modules"][0]["name"], "@local/helper.js");
    assert_ne!(
        Bundle::load(Some(root.path())).unwrap().id(),
        report["module_bundle"].as_str().unwrap()
    );
}

#[test]
fn module_bundle_count_and_cumulative_source_limits_are_enforced() {
    let mut bundle = Bundle::default();
    for index in 0..129 {
        bundle.sources.insert(
            format!("@local/{index}.js"),
            Source {
                code: String::new(),
                description: String::new(),
            },
        );
    }
    assert!(bundle.validate().is_err());
    let mut bundle = Bundle::default();
    for index in 0..5 {
        bundle.sources.insert(
            format!("@local/{index}.js"),
            Source {
                code: " ".repeat(gui_use_agent::modules::MODULE_LIMIT),
                description: String::new(),
            },
        );
    }
    assert!(bundle.validate().is_err());
}
