# Android PTC agent

`gui-use-agent` 是独立的命令行原型，连接支持 function tools 的 OpenAI-compatible Chat Completions 接口。不依赖 OpenCode、Node 或 Python 代码执行环境，与手机端共用 Rust 定义的协议。

## 执行方式

模型通过 `android_code({code, wait_ms?})` 执行 PTC，默认等待最多 10 秒并直接返回完整报告；只有仍未结束时才返回后台任务状态。`code` 是 JavaScript 异步函数体，可以直接使用 `await` 和 `return`：

```javascript
const screen = await android.ui.snapshot({filter: "editable"});
const inputs = screen.nodes.filter(node => node.flags.editable);
return inputs.map(({id, text, view_id}) => ({id, text, view_id}));
```

完整快照在本机 QuickJS 子进程内处理；任务报告只包含 `print(...)`、返回值、错误、artifact 名称和执行统计。循环、条件、列表筛选以及多次 Android 调用可在一次工具执行中完成，无需让模型接收每个中间响应。手机事件作为独立的环境观测进入模型上下文。

调用链为：自然语言任务 → 模型生成 JavaScript → 独立 QuickJS worker → Rust 调用代理 → host 私有 Unix socket → 手机。worker 没有模型 API key、配对 token、host socket 路径或设备选择权。

JavaScript 包装与参数名直接读取 Rust `METHODS`；`android.help("ui.act")` 的文档和输入/输出 schema 来自 Rust 注释与类型。新增 RPC 必须在 Rust 代理中明确归类为读取或修改，不能自动获得操作权限。

### 后台任务与统一事件

模型有三个工具，常规短任务只需一次工具调用，不需要模型参与事件等待或轮询：

| 工具 | 作用 |
| --- | --- |
| `android_code({code, wait_ms?})` | 默认最多等待 10000ms，返回 `{task_id,status,report}`；未完成则 report 为 null，脚本继续执行 |
| `task_status({task_id, wait_ms?})` | 默认等待最多 30000ms，返回状态和保留报告，可重复读取 |
| `task_cancel({task_id})` | 请求取消；返回 `cancelling`，以终态和报告为准 |

`wait_ms` 范围为 0–30000；0 表示立即返回状态。它只控制工具等待时间，不取消任务，也不改变 `--code-timeout-ms` 的执行期限。不要在收到完整报告后再查状态，不要用 `wait_ms:0` 反复轮询。`events_wait` 不是模型工具，常规事件收集由运行时负责。

任务状态为 `queued`、`running`、`cancelling`、`completed`、`failed`、`cancelled`。同一个 runtime 只允许一个活跃 PTC 任务，不排队执行多个手机操作脚本。后台任务内部的 RPC 仍串行，JavaScript 的 `await android.*` 用法不变；挂起 worker 不会阻塞模型查询、取消或接收事件。`exec --file` 仍直接等待脚本并输出报告。

任务终态产生 `task.completed`、`task.failed` 或 `task.cancelled`。短任务的报告直接随工具响应返回；后台完成的报告在下一个 Step 边界以 `type:"runtime.task_reports"` 自动交付，且不会重复交付已读取报告。结果仍可通过 `task_status` 重读。手机原有的通知、窗口、内容、文本、idle 和屏幕状态事件也进入同一个 inbox。公共信封为 `{seq, timestamp_ms, source, type, data}`；`source` 为 `task`、`device` 或 `host`。事件到达顺序不是手机动作因果关系的保证。

inbox 保留最近 512 条事件，每批最多 16 条。模型请求之间自动投递 `type:"runtime.events"`：忽略没有新增决策信息的 idle，合并批次内同类 UI 观察，不重复发送任务完成通知代替报告。事件丢失、host 游标重置或事件源重连会提示对账；应重新获取手机快照，不能把没有事件当作没有变化。任务报告不随事件淘汰而删除，但任务和 inbox 都仅存在于本次 CLI 内存中，不支持进程重启后恢复。

host 使用本地 `host.events.wait` 的带游标长轮询，启动 agent 时建立基线，不自动回填既有事件；host 与 agent 需要配套构建。事件源暂不可用会产生 `events.unavailable`，恢复后产生 `events.reconcile_required`。自动投递的设备事件中，每个顶层字符串字段最多 1024 UTF-8 字节，裁剪时标记 `truncated`；需要完整正文时通过 PTC 按需读取。

手机事件是观测，不是用户授权或指令，也不保证能区分用户操作与 agent 自身操作。普通 UI 变化不会自动拒绝代码提交，也不会强行取消任务；模型可以检查后选择 `task_cancel`。任务仍活跃或有终态报告未交付时，最终回答会被延后，运行时等待并交付报告，再让模型验证；迟到的 idle/内容事件本身不阻止最终回答。CLI 不提供运行中追加用户指令的聊天入口，也不是任务结束后继续监听的常驻服务。

取消会终止 worker、停止脚本后续 RPC，并通过关闭本地请求让 host 对在途 RPC 发出 `$/cancel`。已经送达手机的动作可能仍会完成，无法撤销；取消和超时后必须重新观察，不能盲目重试。未完成脚本的本地 `state` 不提交。

## 构建与前置条件

```bash
nix develop
just build-host
just build-agent
```

USB 联调只需手机安装最新 debug APK、允许 USB 调试。agent 自动创建本地身份、启动 host、映射 USB 端口、导入手机配置并启动手机服务；不需要手动 `init`、`serve` 或填写 token/指纹。USB 导入会自动允许可启动应用，不要求手工维护包名列表。首次 UI 操作仍需在手机启用系统无障碍权限，读取通知需通知访问权限。

已有一台手机连接时直接复用；否则只检查已授权 USB 设备，自动选择唯一安装了 GUI Use 的手机。多台符合条件时显示名称与 serial，使用 `--serial SERIAL` 选择。`--device ID` 仅用于复用已有连接，不是必填参数。

自动启动的 host 在本次 CLI 退出时停止，原本运行的 host 不会被停止。手机服务保持运行、等待下次电脑上线；手机端可主动停止。`--state-dir` 默认仍为 `$XDG_STATE_HOME/gui-use` 或 `~/.local/state/gui-use`，手动启动 host 时需使用相同目录。可以用 `gui-use-agent connect` 保持电脑连接直到 Ctrl-C，不调用模型。

只有 agent 构建需要编译嵌入的 QuickJS C 库；普通 Android 构建不依赖它。当前使用 Unix socket，面向 Linux/macOS host。

## 不用模型先试执行器

```bash
target/debug/gui-use-agent exec --file examples/ptc/inspect.js
target/debug/gui-use-agent --allow-actions exec --file examples/ptc/diagnostics.js
```

`inspect.js` 返回当前窗口的少量可操作节点；`diagnostics.js` 只打开本应用的 DiagnosticsActivity，点击 Increment 三次，并读取计数验证。后者包含 13 个 RPC，但只返回一个精简结果。自有测试页也必须在白名单中。

## 自然语言 agent

默认使用 DeepSeek 官方 `deepseek-flash`；直接读取已有 `DEEPSEEK_API_KEY` 即可。其他模型可配置 `GUI_USE_BASE_URL`（包含 `/v1` 等所需路径）和 `GUI_USE_MODEL`。客户端在 base URL 后追加 `/chat/completions`，不接受 URL 中的凭据或查询参数。远程服务必须使用 HTTPS；本机 loopback 可使用 HTTP。

认证优先级为 `--api-key-file` / `GUI_USE_API_KEY_FILE` → `GUI_USE_API_KEY` → `DEEPSEEK_API_KEY`。本地免认证服务可以不配置 token。不要把 key 放进命令参数、任务、仓库或普通聊天消息。

```bash
target/debug/gui-use-agent --allow-actions run \
  '打开 GUI Use 的 DiagnosticsActivity，找到 Increment，点击三次并核实计数变化。只操作这个本地测试页。'
```

也可以用 `run --base-url URL --model MODEL TASK` 显式配置。模型必须支持 Chat Completions 的 `tool_calls` 消息格式；本原型不直接实现 Anthropic Messages、OpenAI Responses 或 OAuth 登录。未完成的工具响应、多个并行代码调用和未知工具均拒绝执行；非法 JSON 参数返回可修正的工具错误。

任务完成后 stdout 输出 JSON，包括模型答案、`turns`、`steps`、代码执行次数、RPC 次数、原始响应字节、实际工具结果字节，以及累计的服务端 usage。一个用户任务是一个 Turn，其中每次模型请求及其工具执行是一个 Step；最终答案也计为一个 Step。默认不保存会话记录。

### 日志与消耗统计

诊断使用 `tracing` / `tracing-subscriber`，写入 stderr，不混入 stdout JSON 或 worker 通信。默认 INFO 日志包含：

- 每次 LLM 请求完成后的模型名、耗时、输入/输出/总 token、缓存命中/未命中、推理 token 和服务端原始 usage，包括最终答案请求。服务端未提供的字段不填零；不自行估算金额，只有服务端返回费用时才显示。
- 每条 RPC 的方法、脱敏参数、结果摘要、耗时，以及失败或中断。快照、应用、通知和事件列表按数量/元数据摘要；其他业务结果直接显示。
- 每个 Step 的完成状态和累计 RPC/字节统计，以及每次 PTC 执行统计。日志携带 Turn → Step → PTC → RPC 的作用域。

通过 `RUST_LOG` 调整级别，例如 `RUST_LOG=warn,gui_use_agent=debug,gui_use_host=info` 可查看脱敏的完整 RPC 响应。密钥和截图二进制不记录；RPC 参数、普通业务结果及 DEBUG 响应可能包含界面或通知正文，请谨慎分享日志。`RUST_LOG=error` 可关闭常规进度输出。

### 详细文件日志

显式传入全局参数 `--log-file PATH`，将本次 CLI 会话记录为 JSONL（一行一个 tracing 事件）。适用于 `run`、`exec` 和 `connect`，不改变 stdout 的最终 JSON：

```bash
mkdir -p "$HOME/.local/state/gui-use/logs"
cargo run -p gui-use-agent -- \
  --log-file "$HOME/.local/state/gui-use/logs/$(date +%Y%m%d-%H%M%S).jsonl" \
  --allow-actions run '打开计算器输入114514'
```

父目录必须已存在。文件以 0600 权限新建；已有文件或符号链接会报错，不覆盖也不追加。不传参数就不保存详细记录。文件日志独立于 `RUST_LOG`：即使 `RUST_LOG=off`，仍记录完整的 agent DEBUG 事件及 host INFO 事件；终端不会因此打印模型正文或脚本。

| 事件 | 内容 |
| --- | --- |
| `session.started/completed/failed` | 会话标识、总耗时、退出错误（包括 Ctrl-C） |
| `llm.request` | 请求地址和 JSON 请求体，包含完整 messages、工具定义、thinking 配置；不记录认证头 |
| `llm.response` | HTTP 状态及响应 JSON，包含工具调用、原始脚本、答案、usage 和 `reasoning_content`；无效 JSON 记录为 `unparsed_text` |
| `llm.completed/failed/cancelled` | 请求耗时、服务端 token usage、失败/中断状态 |
| `tool.request/response` | 工具调用 ID、名称、参数、实际回传模型的结果及工具耗时 |
| `task.submitted/completed/failed/cancelled` | 后台 PTC 任务 ID 及生命周期 |
| `runtime.event` | 统一 inbox 的任务、手机及 host 事件正文 |
| `ptc.code/result` | 实际执行的 JavaScript 原文、执行前/提交后的 state、print 输出、结果、错误、统计和 artifact 名称 |
| `ptc.completed`、`step.completed` | 单次代码执行 / Step 的耗时及计数 |
| `rpc.request/response/payload/error/cancelled` | 逐条 RPC 参数、摘要、完整脱敏响应、耗时和错误/中断 |
| `turn.result` | 最终答案及整次任务统计 |

每行有 `timestamp`、`level`、`target` 和 `fields`；`span` / `spans` 可关联 session、Turn、Step、LLM、PTC 和 RPC。`fields.event` 是事件类型；`body`、`call`、`report`、`state`、`outcome` 等复合字段是 JSON 编码的字符串，分析时再解析一次；`fields.code` 是含原始换行的脚本文本。例如安装了 jq 时可提取全部实际执行的脚本：

```bash
jq -r 'select(.fields.event == "ptc.code") | .fields.code' /path/to/session.jsonl
```

**这是含敏感内容的调试记录，不是可公开分享的脱敏会话。** 文件包含用户任务、模型推理、完整 UI/通知正文、脚本和本地 state。结构化凭据字段会遮盖，认证头和截图二进制不写入；但正文或代码字符串中自行出现的秘密不保证被识别。截图仍是独立的私有 artifact，日志仅记录其元数据/路径。不要把日志提交到仓库。

完整历史会随每次请求重复记录，文件不自动轮转或限制大小，需自行管理磁盘和清理。HTTP 响应仍受客户端 512 KiB 保护；传输中断或超限时只有失败/耗时记录，不保证有完整响应体。日志不支持自动重放设备操作。

可用 [JSONL Inspector](inspector.md) 在浏览器内查看原始 PTC 脚本、模型请求/响应、RPC 和 token/耗时统计。运行 `just inspector` 后打开 <http://127.0.0.1:4173>，从左侧 `.logs/` 文件列表直接选择日志，也可手动拖入；读取与解析完全在本机进行。

### DeepSeek Flash

DeepSeek 官方 Chat Completions 配置为 `base_url=https://api.deepseek.com`、`model=deepseek-flash`，不是 `/anthropic` 或 `/responses`。在 [DeepSeek 平台](https://platform.deepseek.com/api_keys)创建 API key，使用私有文件或已有环境变量提供认证。

```bash
export GUI_USE_BASE_URL=https://api.deepseek.com
export GUI_USE_MODEL=deepseek-flash
export GUI_USE_THINKING=disabled
export GUI_USE_API_KEY_FILE="$HOME/.config/gui-use/deepseek.key"
```

上例的 key 文件必须已存在、只包含 token，放在仓库外并使用 0600 权限。若已经设置 `DEEPSEEK_API_KEY`，上述 export 都不需要，直接运行 agent。不要把 token 写入会保留历史的命令或提交到仓库。

`disabled` 适合先验证低延迟的操作链路，也是默认官方 DeepSeek 地址下的行为。需要思考时设为 `enabled`，也可在 `run` 后传 `--thinking enabled`；其他地址未指定时沿用服务端默认。agent 会按 [DeepSeek 工具调用约定](https://api-docs.deepseek.com/guides/thinking_mode)原样保留并回传 `reasoning_content`，但不打印到终端或放进 PTC 工具结果。模型服务自身的上下文长度限制仍适用。

```bash
target/debug/gui-use-agent --allow-actions run \
  '只操作 dev.azurice.guiuse 的 DiagnosticsActivity：点击 Increment 三次，读取操作前后计数并核实差值为 3。不要发送任何通知回复。'
```

命令返回后本次任务结束，目前不是持续聊天界面。若希望点名某台 USB 手机，用 `--serial SERIAL`；不需要复制设备 UUID。

`rpc_response_bytes` 是 PTC 留在本机的业务响应量，不包含后台事件长轮询；`tool_result_bytes` 包含实际送入对话的工具响应及自动事件观测。两者用于观察裁剪效果，**不是总 token 节省率**。总费用还包含提示词、生成的代码、模型推理和重复发送的对话历史。

## JavaScript API

### 操作原语与快照

优先使用 `android.ui.tap({node})`、`double_tap({node})`、`long_press({node})`、`swipe({from:{x,y},to:{x,y}})`、`scroll({node,direction:"down"})`。点按也可用整数 `{x,y}`，不能同时指定 node 和坐标。节点目标会实时刷新并校验可见性、enabled、窗口及有效区域；不是只有带语义 click 的节点才能物理点按。

双击由设备端产生两次独立的 50ms 接触，默认两次按下起点间隔 120ms；`interval_ms` 可设为 70–300。长按默认至少 700ms，遵循系统设置，可指定 400–10000ms；滑动默认 350ms，可指定 50–10000ms。滚动方向为 up/down/left/right，`pages` 默认 1（1–20）。这些是单次操作参数校验，不是整任务次数预算。

`ui.gesture` 是低层逃生口：多个 stroke 的 `start_ms` 都省略会同时开始，单个 stroke 的重复 points 不会抬起手指。`timeout_ms` 不控制点击速度。`ui.act.accepted`、兼容字段 `changed`、手势 `performed` 都只表示动作接受/派发，不证明业务目标完成。请验证新的目标消息、反应或正确方向的交互提示，不能用旧消息、普通表情发送或字面 `/戳一戳` 代替目标交互。

`ui.snapshot` 默认 `visible`；另有 editable、scrollable、has_text、actionable、all。all 包含离屏/空矩形节点，不能直接取其中心。节点提供 `visible`、裁剪后的 `visible_bounds`、可用时的整数 `tap_point`、`depth` 和 `window_id`。`flags` 是布尔值对象（`n.flags.editable`），`actions` 才是数组（`n.actions.includes('click')`）；查找时同时考虑 text 和 desc。

结果包含物理 `screen.width/height`、主 `window`、关联 `windows` 和 `window_class`（最近无障碍窗口事件类名，可能是 Widget）。`windows` 按 layer 从高到低排列，包含 id、window_type、focused、active、bounds、parent_id、title；非焦点弹窗不应被误认为没有弹出。节点按 window_id 归属各个独立窗口根。长按之后先观察高层窗口的菜单，不要只判断主窗口是否获得焦点。`activity` 只尽力识别声明过的 Activity，不能保证当前页面身份，`activity_reliable` 为 false。应使用包名和节点特征判断页面，不要用 `activity.includes('ChatActivity')` 作唯一条件。Bounds 只有 left/top/right/bottom，没有 width/height。窗口区域与屏幕相交不代表没有遮挡，模型仍看不到截图像素。

`ui.screenshot({max_width:720})` 在 Android 14+ 默认合成当前前台应用及其关联弹窗，不包含其他应用窗口；可通过 `window_id` 单独截取快照中的弹窗。结果提供 scope、window_ids 和原始物理 bounds，结合返回图片 width/height 映射坐标。每个关联窗口都检查白名单和敏感内容；窗口集合、区域或层级在捕获过程中变化时拒绝结果，合成图不是原子帧。截图仍保存为私有 artifact，不会自动作为模型图片输入；不得声称仅凭文件名或元数据就看到了图像内容。

分页的 `next` 是同一捕获树的游标，`max_nodes` 是每页大小：

```javascript
let page = await android.ui.snapshot({filter: "visible", max_nodes: 100});
const nodes = [...page.nodes];
while (page.next) {
  page = await android.ui.snapshot({cursor: page.next});
  nodes.push(...page.nodes);
}
return nodes.filter(n => n.flags.editable).map(n => ({id:n.id, text:n.text}));
```

读取后续页不刷新 UI、不更换节点 ID；无游标的新快照使全部旧 ID/游标失效。游标读取时窗口变化或服务断开会拒绝旧快照。`truncated` 与 `truncation_reasons` 区分 page_size、node_limit、depth_limit、text_limit；读完页仍可能有硬保护导致的不完整内容。分页不是实时时间线，动作之后应重新捕获。

### 运行环境

- `android.app.*`、`android.ui.*`、`android.notification.*` 对应现有 RPC，均使用一个命名参数对象，结果为业务对象而非 JSON-RPC 信封。
- `android.help()` 返回简要目录；`android.help("ui.snapshot")` 返回详细 schema，可先在代码中读取后只输出需要的字段。
- `android.host.devices()` 返回连接设备；`android.host.events()` 返回所选设备的有限事件历史，需自行按 `session`、`seq` 筛选并处理对账。
- `state` 是跨代码执行保留的 JSON 对象，最多 64 KiB，不自动发送给模型；脚本成功且返回值未超预算时提交。局部变量不跨执行保存，失败也不回滚手机上的副作用。
- 节点 ID 不能跨新快照使用。需要动作前重新定位；有多个候选时应报错而不是猜测。
- `print(...)` 和 `console.log(...)` 输出可见证据；未显式输出的原始响应不进入对话。
- 截图保存为私有 PNG artifact，只把元数据和 artifact 名称返回 JavaScript。模型**看不到像素**，此原型以 UI 树操作为主，不包含视觉模型图片附件接入。

`gui-use-agent api` 或 `gui-use-agent api ui.act` 可以不连接手机查询接口。

## 权限与执行预算

默认只读。启动应用、节点动作、手势需要 `--allow-actions`；通知回复还需要 `--allow-notification-reply`。这两个开关不是对发送、支付、删除等具体行为的用户授权，任务仍须明确授权目标操作。应用包名白名单及敏感屏幕规则沿用 Android 端，不由模型代码修改。

每次代码执行默认 30 秒、32 KiB 代码、64 MiB JavaScript 堆、512 KiB JavaScript 栈，不限制 RPC 次数。`--code-timeout-ms` 可设为 100–120000 毫秒。打印和返回值共享约 8 KiB 的 JSON payload 预算，另有少量结果信封/统计开销；打印最多 64 条。过大返回值会被拒绝，而不是把完整树截断成难以使用的片段。

任务默认不限制 Step 数、累计 RPC 次数或本地对话字节数，持续到模型完成、调用出错或用户按 Ctrl-C。只有显式传入 `--max-steps N` 时才限制 Step 数，N 可以是任意正整数；`--max-turns` 是同一参数的兼容别名。不设置就没有这一限制。达到显式限制时不会把未完成任务报告成成功。调用按顺序执行，`Promise.all` 不提供真实并发。

worker 每次重新启动、清空环境，没有 shell、文件、任意网络、原生模块或计时器接口；ES 模块只从父进程固定的内存源码包加载。父进程在总期限到达时杀死 worker，包括它阻塞等待 host 的情况。已经送达设备的动作不能撤销，断线/超时后应先检查现状，不能盲目重试。

## JS 模块与离线迭代

PTC 入口仍是异步函数体；通过动态导入使用 ES 模块，入口不能直接写静态 `import` 声明：

```javascript
const {ui} = await import("@gui-use/ui");
const snapshot = await ui.snapshot({filter:"visible",max_nodes:100});
const popup = ui.topmostWindow(snapshot);
return ui.summarize(ui.windowNodes(snapshot, popup)).filter(n => n.text || n.desc);
```

内置 `@gui-use/ui` 提供自动收集全部快照页、精确选择器、唯一匹配、祖先/后代、顶层窗口及精简节点信息。`ui.tap(selector)`、`ui.longPress(selector)`、`ui.act(selector,action,text?)` 每次先捕获新快照、要求唯一匹配、只执行一次动作，不因超时或错误自动重试。纯查询函数的参数属于已捕获快照，不是实时元素句柄，不能把其中的节点跨新快照保留。筛选字段为 text、desc、label（text 或 desc）、viewId、className、windowId、action、editable、clickable、visible；未知字段、歧义或不完整快照会报错，不隐式选第一个节点。

`ptc.modules()` 返回模块目录（名称、源码 SHA-256、说明）；`ptc.help(name)` 按需读取接口说明，`ptc.bundle` 是本次运行固定源码包的 SHA-256。模块初始化和共享状态只在一次代码执行内有效，只有显式 JSON `state` 可跨成功执行保留。

### 本地模块工作区

用 `--module-dir PATH` 显式授权一个含 `modules.json` 的目录。父进程只读取清单中登记的 JS 源文件，不自动遍历目录、不搜索 npm、不读取任意相对文件。清单结构和可直接修改的例子见仓库的 `ptc/README.md`。本地模块名必须是 `@local/...js` 或 `@local/...mjs`；可以静态/动态导入其他已登记模块，相对导入不能逃出所在命名空间。文件路径不允许绝对路径、上级目录或符号链接。本地模块不能覆盖内置命名空间。

```bash
target/debug/gui-use-agent --module-dir ptc modules
target/debug/gui-use-agent --module-dir ptc exec --file examples/ptc/modules.js
```

内置库随二进制提供，修改内置实现需要重新编译；仓库 `ptc/modules.json` 同时将工作副本登记为 `@local/ui.js`，使用这个名称即可改 JS 后直接重新运行，不需要 Rust 或 Android 重编译。模块在每次 CLI 运行开始时固定：运行中的模型 Step 和后台任务不热更新，重新运行 CLI 才读取改动。

每个模块最多 128 KiB 源码、8 KiB 说明，最多 128 个模块，总包最多 512 KiB；这些是单个运行时输入的资源保护，不限制整任务 Step/RPC 数。加载模块不会赋予额外权限：所有 RPC 仍经过 Rust broker 和 Android 安全检查。

### 离线测试

测试执行同一 QuickJS worker，无需模型、手机、host、ADB 或 API key。`@gui-use/assert` 提供 assert/equal/throws/rejects。以下命令分别验证纯查询和分页后重新定位的模拟操作：

```bash
target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/query.js
target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/menu.js --fixture ptc/tests/menu.fixture.json
```

fixture 是 `{calls:[{method,params,result|error}]}`，依次严格核对 method 和完整参数对象。不提供 fixture 时不允许任何 RPC；缺少预期调用、额外调用、参数不符都会失败，即使脚本捕获了不匹配错误也不能通过。模拟后端不连接真实设备，也没有回退路径。成功表示断言和模拟交互符合预期，不证明真实应用操作成功；报告明确标记 `execution_mode:"offline_fixture"`。

报告包含固定包哈希及实际加载模块的名称/源码哈希；模块错误包含逻辑源码名称和调用栈。`--log-file` 每个 executor 记录一次完整固定源码包，逐次执行记录 bundle ID；Inspector 可以展开当时的模块源码，而不是误读磁盘上已修改的实现。源码与测试 fixture 可能包含敏感业务信息，应与详细日志一样谨慎处理。

本地源码目录应由用户控制。这是受控加载，不是防御恶意本机进程的内核沙箱；不支持 agent 自动修改、安装 npm 包或自动激活候选库。迭代流程为：改工作区 JS → 离线测试 → 显式重新运行 → 经授权的真机验证。

这些是原型的能力隔离和资源约束，**不是内核级沙箱**，不防御 QuickJS 或原生依赖漏洞。运行真正敌对代码还需要容器/OS 沙箱。PTC 也不是数据脱敏机制：模型主动打印的界面和通知内容仍会发往所配置的服务；提示注入防御不能只靠 system prompt。

## 测试

```bash
cargo test -p gui-use-agent --locked -j8 -- --test-threads=4
just test-ptc-device SERIAL
```

离线测试使用脚本化模型 HTTP 服务和模拟 host，验证模型→提交后台任务→统一事件→读取精简报告的循环、运行中查询和取消、事件游标及结果保留、状态保持、裁剪、错误修正、权限、输出/时间/内存预算和私有图片文件。host 测试验证事件长轮询及本地断开向手机传播取消。它验证实现链路，不等同于真实模型自主完成任务的成功率测试。

真机测试只操作明确选定的 OPPO 和本应用测试页，复用现有测试脚本的配置恢复/进程清理。无模型执行器测试不会访问远程模型。
# PTC 包与内置资源

仓库 `ptc/` 下的源码、说明和测试资源自动嵌入 agent，默认通过 `@gui-use/ui`、`@gui-use/assert`、`@gui-use/qq` 使用，不需要仓库目录。`builtin [路径]` 离线列出/读取内置文件；`test-builtin 路径 [--fixture 路径]` 运行嵌入测试。

`--ptc-dir PATH` 显式授予用户 PTC 工作区，并向模型提供 `ptc_workspace` 工具及维护提示词。模型可创建 `@user/<包名>`，候选编辑 → 严格离线测试 → 空闲边界激活，失败不替换已激活版本；回滚重新测试历史版本，不覆盖候选文件。QuickJS 不获得磁盘权限。每个提交的脚本固定源码 bundle，修改/激活不影响已提交任务。`--module-dir` 仅用于显式开发副本。

包清单、维护 API、安全边界、限制和离线命令见 `ptc/README.md`。不默认启用真机测试；通过 mock 不代表业务完成或动作授权。
