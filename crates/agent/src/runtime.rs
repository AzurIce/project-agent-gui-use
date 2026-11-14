//! Background PTC tasks and a single, cursor-based inbox for execution and device events.
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail, ensure};
use gui_use_host::server::{self, ControlRequest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{Instrument, instrument::WithSubscriber};

use crate::executor::{Executor, Report};
use crate::worker::CODE_LIMIT;

const EVENT_CAPACITY: usize = 512;
const BATCH_SIZE: usize = 16;

#[derive(Debug, Clone, Serialize)]
pub struct Event {
    pub seq: u64,
    pub timestamp_ms: u128,
    pub source: &'static str,
    #[serde(rename = "type")]
    pub kind: String,
    pub data: Value,
}

#[derive(Debug, Serialize)]
pub struct EventBatch {
    pub cursor: u64,
    pub events: Vec<Event>,
    pub reconcile_required: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Queued,
    Running,
    Cancelling,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Serialize)]
struct Task {
    task_id: String,
    status: TaskStatus,
    report: Option<Report>,
    #[serde(skip)]
    observed: bool,
    #[serde(skip)]
    cancel: watch::Sender<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct Stats {
    pub code_executions: usize,
    pub rpc_calls: usize,
    pub rpc_response_bytes: usize,
}

#[derive(Default)]
struct State {
    tasks: BTreeMap<String, Task>,
    active: Option<String>,
    next_task: u64,
    events: VecDeque<Event>,
    next_event: u64,
    stats: Stats,
}

impl State {
    fn emit(&mut self, source: &'static str, kind: &str, data: Value) {
        self.next_event += 1;
        let event = Event {
            seq: self.next_event,
            timestamp_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            source,
            kind: kind.into(),
            data,
        };
        tracing::debug!(target: crate::logging::RECORD_TARGET, event = "runtime.event",
            body = %crate::logging::redacted(&serde_json::to_value(&event).expect("serializable event")), "Runtime inbox event");
        if self.events.len() == EVENT_CAPACITY {
            self.events.pop_front();
        }
        self.events.push_back(event);
    }

    fn batch(&self, after: u64) -> EventBatch {
        let events = self
            .events
            .iter()
            .filter(|event| event.seq > after)
            .take(BATCH_SIZE)
            .cloned()
            .collect::<Vec<_>>();
        EventBatch {
            cursor: events.last().map_or(self.next_event, |event| event.seq),
            reconcile_required: self
                .events
                .front()
                .is_some_and(|event| event.seq > after.saturating_add(1)),
            events,
        }
    }
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Notify,
}

impl Shared {
    fn emit(&self, source: &'static str, kind: &str, data: Value) {
        self.state.lock().unwrap().emit(source, kind, data);
        self.changed.notify_waiters();
    }
}

struct Job {
    modules: crate::modules::Bundle,
    id: String,
    code: String,
    cancel: watch::Receiver<bool>,
    span: tracing::Span,
}

/// Owns all background work. Dropping it aborts the actor and event monitor;
/// the executor's kill-on-drop worker and host disconnect cancellation clean up.
pub struct Runtime {
    workspace: Option<crate::workspace::Workspace>,
    base: crate::modules::Bundle,
    worker: std::path::PathBuf,
    timeout: u64,
    shared: Arc<Shared>,
    jobs: mpsc::Sender<Job>,
    actor: JoinHandle<()>,
    monitor: JoinHandle<()>,
    delivered: u64,
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.actor.abort();
        self.monitor.abort();
    }
}

impl Runtime {
    pub async fn new(mut executor: Executor) -> Result<Self> {
        let workspace = executor.workspace.clone();
        let base = executor.bundle();
        let worker = executor.config.worker.clone();
        let timeout = executor.config.timeout_ms;
        let directory = executor.config.directory.clone();
        let device = executor.config.device.clone();
        let baseline = device_events(&directory, &device, None, 0).await?;
        let shared = Arc::new(Shared::default());
        let (jobs, mut receiver) = mpsc::channel::<Job>(1);
        let actor_shared = shared.clone();
        let actor = tokio::spawn(
            async move {
                while let Some(mut job) = receiver.recv().await {
                    {
                        let mut state = actor_shared.state.lock().unwrap();
                        let task = state.tasks.get_mut(&job.id).expect("submitted task");
                        if task.status == TaskStatus::Queued {
                            task.status = TaskStatus::Running;
                        }
                    }
                    let task_span =
                        tracing::info_span!(parent: &job.span, "task", task_id = %job.id);
                    executor.set_modules(job.modules);
                    let report = executor
                        .execute_cancellable(&job.code, &mut job.cancel)
                        .instrument(task_span)
                        .await;
                    let status = if report.cancelled {
                        TaskStatus::Cancelled
                    } else if report.ok {
                        TaskStatus::Completed
                    } else {
                        TaskStatus::Failed
                    };
                    let kind = match status {
                        TaskStatus::Completed => "task.completed",
                        TaskStatus::Cancelled => "task.cancelled",
                        _ => "task.failed",
                    };
                    {
                        let mut state = actor_shared.state.lock().unwrap();
                        state.stats.rpc_calls += report.stats.rpc_calls;
                        state.stats.rpc_response_bytes += report.stats.rpc_response_bytes;
                        let task = state.tasks.get_mut(&job.id).expect("submitted task");
                        task.status = status;
                        task.report = Some(report);
                        state.active = None;
                        // The result stays on the task; delivery/eviction of this event
                        // cannot consume or lose the result.
                        state.emit("task", kind, json!({"task_id":job.id,"status":status}));
                    }
                    actor_shared.changed.notify_waiters();
                    tracing::info!(
                        event = kind,
                        task_id = job.id,
                        "Background PTC task finished"
                    );
                }
            }
            .with_current_subscriber(),
        );
        let monitor_shared = shared.clone();
        let monitor = tokio::spawn(async move {
            let mut cursor = baseline.cursor;
            let mut unavailable = false;
            loop {
                match device_events(&directory, &device, Some(cursor), 30000).await {
                    Ok(batch) => {
                        if unavailable || batch.reconcile_required {
                            monitor_shared.emit("host", "events.reconcile_required", json!({"device":device,"reason":if unavailable {"event_source_reconnected"} else {"host_cursor_gap"}}));
                        }
                        unavailable = false;
                        cursor = batch.cursor;
                        for event in batch.events {
                            let params = &event["event"]["params"];
                            let Some(kind) = params["type"].as_str() else { continue };
                            // Forward observations, not full snapshots. Bound text
                            // in the automatic inbox; scripts can request exact data.
                            let mut data = params["data"].clone();
                            let mut truncated = false;
                            if let Some(fields) = data.as_object_mut() {
                                for value in fields.values_mut() {
                                    if let Some(text) = value.as_str().filter(|text| text.len() > 1024) {
                                        *value = json!(crate::prefix(text, 1024));
                                        truncated = true;
                                    }
                                }
                            }
                            monitor_shared.emit("device", kind, json!({"device":event["device"],"session":event["session"],"seq":params["seq"],"ts":params["ts"],"data":data,"truncated":truncated,"reconcile_required":event["reconcile_required"]}));
                        }
                    }
                    Err(_) => {
                        if !unavailable {
                            monitor_shared.emit("host", "events.unavailable", json!({"device":device,"reconcile_required":true}));
                        }
                        unavailable = true;
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                }
            }
        }.with_current_subscriber());
        Ok(Self {
            workspace,
            base,
            worker,
            timeout,
            shared,
            jobs,
            actor,
            monitor,
            delivered: 0,
        })
    }

    pub fn submit(&self, code: String) -> Result<Value> {
        ensure!(
            code.len() <= CODE_LIMIT,
            "Code exceeds 32 KiB; no code executed"
        );
        let mut state = self.shared.state.lock().unwrap();
        // Ordinary UI events often describe our own actions, animations or a delayed
        // idle notification. They are observations, not automatic task invalidation.
        ensure!(
            state.active.is_none(),
            "A PTC task is still active; inspect or cancel it before submitting more code; no code executed"
        );
        state.next_task += 1;
        let id = format!("task-{}", state.next_task);
        let (cancel, receiver) = watch::channel(false);
        self.jobs
            .try_send(Job {
                modules: match &self.workspace {
                    Some(workspace) => workspace.bundle(&self.base)?,
                    None => self.base.clone(),
                },
                id: id.clone(),
                code,
                cancel: receiver,
                span: tracing::Span::current(),
            })
            .context("PTC actor unavailable; no code executed")?;
        let task = Task {
            task_id: id.clone(),
            status: TaskStatus::Queued,
            report: None,
            observed: false,
            cancel,
        };
        let result = serde_json::to_value(&task)?;
        state.tasks.insert(id.clone(), task);
        state.active = Some(id.clone());
        state.stats.code_executions += 1;
        tracing::info!(
            event = "task.submitted",
            task_id = id,
            "Background PTC task submitted"
        );
        Ok(result)
    }

    pub fn status(&self, id: &str) -> Result<Value> {
        let mut state = self.shared.state.lock().unwrap();
        let task = state.tasks.get_mut(id).context("Unknown task_id")?;
        if task.report.is_some() {
            task.observed = true;
        }
        Ok(serde_json::to_value(task)?)
    }

    /// Wait inside the runtime, not by spending model requests on status polling.
    pub async fn wait_task(&self, id: &str, wait_ms: u64) -> Result<Value> {
        ensure!(wait_ms <= 30000, "wait_ms must be 0..30000");
        let wait = async {
            loop {
                let notified = self.shared.changed.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let terminal = {
                    let state = self.shared.state.lock().unwrap();
                    state
                        .tasks
                        .get(id)
                        .context("Unknown task_id")?
                        .report
                        .is_some()
                };
                if terminal {
                    return Ok::<(), anyhow::Error>(());
                }
                notified.await;
            }
        };
        if let Ok(result) = tokio::time::timeout(Duration::from_millis(wait_ms), wait).await {
            result?;
        }
        self.status(id)
    }

    /// A completed background report is automatically delivered at the next Step
    /// boundary. A task event alone never marks its report as observed.
    pub fn take_reports(&self) -> Vec<Value> {
        let mut state = self.shared.state.lock().unwrap();
        state
            .tasks
            .values_mut()
            .filter_map(|task| {
                if task.report.is_some() && !task.observed {
                    task.observed = true;
                    Some(serde_json::to_value(task).expect("serializable task"))
                } else {
                    None
                }
            })
            .collect()
    }

    pub fn unobserved_tasks(&self) -> Vec<String> {
        self.shared
            .state
            .lock()
            .unwrap()
            .tasks
            .values()
            .filter(|task| task.report.is_some() && !task.observed)
            .map(|task| task.task_id.clone())
            .collect()
    }

    pub fn cancel(&self, id: &str) -> Result<Value> {
        let mut state = self.shared.state.lock().unwrap();
        let task = state.tasks.get_mut(id).context("Unknown task_id")?;
        if matches!(
            task.status,
            TaskStatus::Queued | TaskStatus::Running | TaskStatus::Cancelling
        ) {
            task.status = TaskStatus::Cancelling;
            let _ = task.cancel.send(true);
        }
        if task.report.is_some() {
            task.observed = true;
        }
        Ok(serde_json::to_value(task)?)
    }

    pub fn active(&self) -> Option<String> {
        self.shared.state.lock().unwrap().active.clone()
    }

    pub fn stats(&self) -> Stats {
        self.shared.state.lock().unwrap().stats.clone()
    }

    pub fn drain_events(&mut self) -> EventBatch {
        let batch = self.pending_events();
        self.delivered = batch.cursor;
        batch
    }

    pub fn pending_events(&self) -> EventBatch {
        self.shared.state.lock().unwrap().batch(self.delivered)
    }

    pub async fn wait_events(&mut self, after: Option<u64>, timeout_ms: u64) -> Result<EventBatch> {
        ensure!(
            timeout_ms <= 30000,
            "Event wait timeout must be at most 30000 ms"
        );
        let after = after.unwrap_or(self.delivered);
        ensure!(
            after <= self.shared.state.lock().unwrap().next_event,
            "Event cursor is ahead of the inbox"
        );
        let batch = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
            loop {
                let notified = self.shared.changed.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let batch = self.shared.state.lock().unwrap().batch(after);
                if !batch.events.is_empty() || batch.reconcile_required {
                    return batch;
                }
                notified.await;
            }
        })
        .await
        .unwrap_or_else(|_| self.shared.state.lock().unwrap().batch(after));
        self.delivered = self.delivered.max(batch.cursor);
        Ok(batch)
    }

    pub async fn call_tool(&mut self, name: &str, arguments: &str) -> Value {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Code {
            code: String,
            wait_ms: Option<u64>,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Id {
            task_id: String,
            wait_ms: Option<u64>,
        }
        let result: Result<Value> = async {
            match name {
                "android_code" => {
                    let code: Code = serde_json::from_str(arguments).context(
                        "Expected {\"code\":\"JavaScript body\",\"wait_ms\":optional integer}; no code executed",
                    )?;
                    let wait_ms = code.wait_ms.unwrap_or(10000);
                    ensure!(wait_ms <= 30000, "wait_ms must be 0..30000; no code executed");
                    let task = self.submit(code.code)?;
                    self.wait_task(task["task_id"].as_str().expect("task id"), wait_ms).await
                }
                "task_status" => {
                    let id: Id = serde_json::from_str(arguments)?;
                    self.wait_task(&id.task_id, id.wait_ms.unwrap_or(30000)).await
                }
                "task_cancel" => self.cancel(&serde_json::from_str::<Id>(arguments)?.task_id),
                "ptc_workspace" => {
                    let request: crate::workspace::Request = serde_json::from_str(arguments)?;
                    if request.changes_active() { ensure!(self.active().is_none(), "Cannot activate while a PTC task is active"); }
                    self.workspace.as_ref().context("No --ptc-dir granted")?.handle(request, &self.base, &self.worker, self.timeout).await
                },
                _ => bail!("Unknown tool; no code executed"),
            }
        }
        .await;
        match result {
            Ok(value) => value,
            Err(error) => json!({"ok":false,"error":error.to_string()}),
        }
    }
}

async fn device_events(
    directory: &std::path::Path,
    device: &str,
    after: Option<u64>,
    timeout_ms: u64,
) -> Result<server::EventBatch> {
    let response = server::control(
        directory,
        ControlRequest {
            method: "host.events.wait".into(),
            params: json!({"after":after}),
            device: Some(device.into()),
            timeout_ms: Some(timeout_ms),
        },
    )
    .await?;
    serde_json::from_value(response["result"].clone())
        .context("Invalid host event batch; update the host together with the agent")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inbox_cursors_are_batched_and_report_eviction() {
        let mut state = State::default();
        for i in 0..520 {
            state.emit("device", "ui.content_changed", json!({"n":i}));
        }
        let batch = state.batch(0);
        assert!(batch.reconcile_required);
        assert_eq!(batch.events.len(), BATCH_SIZE);
        assert_eq!(batch.events[0].seq, 9);
        assert_eq!(batch.cursor, 24);
        assert!(!state.batch(batch.cursor).reconcile_required);
        assert!(state.batch(520).events.is_empty());
    }
}
