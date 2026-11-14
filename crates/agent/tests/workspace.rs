use gui_use_agent::{
    modules::Bundle,
    worker::{self, Input},
    workspace::{Request, Workspace},
};
use serde_json::{Value, json};
use std::{path::Path, process::Command};

async fn request(w: &Workspace, base: &Bundle, value: Value) -> anyhow::Result<Value> {
    w.handle(
        serde_json::from_value::<Request>(value)?,
        base,
        Path::new(env!("CARGO_BIN_EXE_gui-use-agent")),
        1000,
    )
    .await
}
async fn create(w: &Workspace, base: &Bundle, code: &str) {
    for (path,content) in [("demo/package.json",json!({"description":"Synthetic demo","tests":[{"file":"tests/check.js"}]}).to_string()),("demo/index.js",code.into()),("demo/tests/check.js","const {answer}=await import('@user/demo'); if(answer!==42) throw new Error('wrong answer'); return true;".into())] {
        request(w,base,json!({"op":"write","path":path,"content":content,"expected":null})).await.unwrap();
    }
}
fn evaluate(bundle: Bundle) -> Value {
    let out = worker::evaluate(
        Input {
            code: "return (await import('@user/demo')).answer;".into(),
            state: json!({}),
            timeout_ms: 500,
            modules: bundle,
        },
        |_, _| panic!("No RPC"),
    )
    .unwrap();
    assert!(out.error.is_none(), "{:?}", out.error);
    out.result
}

#[tokio::test]
async fn lifecycle_candidates_tests_activation_pinning_and_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let w = Workspace::open(dir.path()).unwrap();
    let base = Bundle::default();
    create(&w, &base, "export const answer=42;").await;
    assert!(w.bundle(&base).unwrap().resolve("", "@user/demo").is_err());
    let tested = request(&w, &base, json!({"op":"test","package":"demo"}))
        .await
        .unwrap();
    assert_eq!(tested["passed"], true);
    let revision = tested["revision"].as_str().unwrap();
    request(
        &w,
        &base,
        json!({"op":"activate","package":"demo","revision":revision}),
    )
    .await
    .unwrap();
    let pinned = w.bundle(&base).unwrap();
    assert_eq!(evaluate(pinned.clone()), 42);
    let read = request(&w, &base, json!({"op":"read","path":"demo/index.js"}))
        .await
        .unwrap();
    assert!(
        request(
            &w,
            &base,
            json!({"op":"write","path":"demo/index.js","content":"x","expected":null})
        )
        .await
        .is_err()
    );
    request(&w,&base,json!({"op":"write","path":"demo/index.js","content":"export const answer=0;","expected":read["sha256"]})).await.unwrap();
    let failed = request(&w, &base, json!({"op":"test","package":"demo"}))
        .await
        .unwrap();
    assert_eq!(failed["passed"], false);
    assert!(
        request(
            &w,
            &base,
            json!({"op":"activate","package":"demo","revision":failed["revision"]})
        )
        .await
        .is_err()
    );
    assert!(
        request(
            &w,
            &base,
            json!({"op":"activate","package":"demo","revision":revision})
        )
        .await
        .is_err()
    );
    assert_eq!(evaluate(w.bundle(&base).unwrap()), 42);
    assert_eq!(evaluate(pinned), 42);
    request(
        &w,
        &base,
        json!({"op":"rollback","package":"demo","revision":revision}),
    )
    .await
    .unwrap();
    let read = request(&w, &base, json!({"op":"read","path":"demo/index.js"}))
        .await
        .unwrap();
    assert_eq!(read["content"], "export const answer=0;");
    let diff = request(&w, &base, json!({"op":"diff","package":"demo"}))
        .await
        .unwrap();
    assert_eq!(diff["changes"].as_array().unwrap().len(), 1);
    assert!(
        !std::fs::read_to_string(dir.path().join(".ptc/audit.jsonl"))
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn paths_context_and_offline_rpc_are_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let w = Workspace::open(dir.path()).unwrap();
    let base = Bundle::default();
    for path in [
        "../escape.js",
        ".ptc/active.json",
        "demo/../escape.js",
        "demo/a.txt",
        "@gui-use/ui.js",
        "/absolute.js",
    ] {
        assert!(
            request(&w, &base, json!({"op":"write","path":path,"content":"x"}))
                .await
                .is_err(),
            "{path}"
        );
    }
    std::os::unix::fs::symlink(outside.path(), dir.path().join("evil")).unwrap();
    assert!(
        request(
            &w,
            &base,
            json!({"op":"write","path":"evil/file.js","content":"x"})
        )
        .await
        .is_err()
    );
    std::fs::remove_file(dir.path().join("evil")).unwrap();
    create(&w, &base, "export const answer=42;").await;
    let tested = request(&w, &base, json!({"op":"test","package":"demo"}))
        .await
        .unwrap();
    let mut different = base.clone();
    different
        .sources
        .get_mut("@gui-use/ui/index.js")
        .unwrap()
        .code
        .push_str("\n// changed context");
    assert!(
        request(
            &w,
            &different,
            json!({"op":"activate","package":"demo","revision":tested["revision"]})
        )
        .await
        .is_err()
    );
    let read = request(&w, &base, json!({"op":"read","path":"demo/tests/check.js"}))
        .await
        .unwrap();
    request(&w,&base,json!({"op":"write","path":"demo/tests/check.js","content":"try { await android.ui.snapshot({}); } catch {} return true;","expected":read["sha256"]})).await.unwrap();
    let failed = request(&w, &base, json!({"op":"test","package":"demo"}))
        .await
        .unwrap();
    assert_eq!(failed["passed"], false);
    let mut bundle = base;
    bundle.sources.insert(
        "@user/demo/index.js".into(),
        gui_use_agent::modules::Source {
            code: "".into(),
            description: "".into(),
        },
    );
    assert!(
        bundle
            .resolve("@user/demo/index.js", "../other/index.js")
            .is_err()
    );
    assert_eq!(
        gui_use_agent::api::tools_with_workspace(false)
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        gui_use_agent::api::tools_with_workspace(true)
            .as_array()
            .unwrap()
            .len(),
        4
    );
}

#[test]
fn embedded_qq_docs_and_tests_run_outside_checkout() {
    let directory = tempfile::tempdir().unwrap();
    for args in [
        vec!["builtin", "apps/qq/README.md"],
        vec!["test-builtin", "tests/query.js"],
        vec!["test-builtin", "tests/qq.js"],
        vec![
            "test-builtin",
            "tests/qq-menu.js",
            "--fixture",
            "tests/qq-menu.fixture.json",
        ],
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_gui-use-agent"))
            .args(args)
            .current_dir(directory.path())
            .env_remove("GUI_USE_API_KEY")
            .env_remove("DEEPSEEK_API_KEY")
            .env("PATH", "")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{} {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let out=worker::evaluate(Input{code:"const {qq}=await import('@gui-use/qq'); return {api:typeof qq.summary,doc:ptc.asset('@gui-use','apps/qq/README.md').content,assets:ptc.assets().length};".into(),state:json!({}),timeout_ms:500,modules:Bundle::default()},|_,_|panic!("No RPC")).unwrap();
    assert!(out.error.is_none(), "{:?}", out.error);
    assert_eq!(out.result["api"], "function");
    assert!(out.result["doc"].as_str().unwrap().contains("QQ"));
}

#[tokio::test]
async fn example_package_and_optimistic_file_operations() {
    let dir = tempfile::tempdir().unwrap();
    let w = Workspace::open(dir.path()).unwrap();
    let base = Bundle::default();
    for (path, content) in [
        (
            "text-count/package.json",
            include_str!("../../../examples/user-ptc/text-count/package.json"),
        ),
        (
            "text-count/index.js",
            include_str!("../../../examples/user-ptc/text-count/index.js"),
        ),
        (
            "text-count/tests/count.js",
            include_str!("../../../examples/user-ptc/text-count/tests/count.js"),
        ),
    ] {
        request(
            &w,
            &base,
            json!({"op":"write","path":path,"content":content}),
        )
        .await
        .unwrap();
    }
    let tested = request(&w, &base, json!({"op":"test","package":"text-count"}))
        .await
        .unwrap();
    assert_eq!(tested["passed"], true, "{tested}");
    request(
        &w,
        &base,
        json!({"op":"activate","package":"text-count","revision":tested["revision"]}),
    )
    .await
    .unwrap();
    request(
        &w,
        &base,
        json!({"op":"write","path":"text-count/note.md","content":"a note"}),
    )
    .await
    .unwrap();
    let read = request(&w, &base, json!({"op":"read","path":"text-count/note.md"}))
        .await
        .unwrap();
    assert!(request(&w,&base,json!({"op":"move","from":"text-count/note.md","to":"text-count/renamed.md","expected":"stale"})).await.is_err());
    request(&w,&base,json!({"op":"move","from":"text-count/note.md","to":"text-count/renamed.md","expected":read["sha256"]})).await.unwrap();
    request(
        &w,
        &base,
        json!({"op":"remove","path":"text-count/renamed.md","expected":read["sha256"]}),
    )
    .await
    .unwrap();
    let pinned = request(
        &w,
        &base,
        json!({"op":"read","path":"text-count/index.js","revision":tested["revision"]}),
    )
    .await
    .unwrap();
    assert!(pinned["content"].as_str().unwrap().contains("countText"));
    assert_eq!(
        request(&w, &base, json!({"op":"history","package":"text-count"}))
            .await
            .unwrap()["revisions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let revisions = dir.path().join(".ptc/revisions/text-count");
    std::fs::rename(&revisions, dir.path().join("saved-revisions")).unwrap();
    std::os::unix::fs::symlink(dir.path().join("saved-revisions"), &revisions).unwrap();
    assert!(
        request(
            &w,
            &base,
            json!({"op":"read","path":"text-count/index.js","revision":tested["revision"]})
        )
        .await
        .is_err()
    );
}
