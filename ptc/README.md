# PTC 内置库与用户工作区

普通 Android 构建不依赖本目录。模块运行于 QuickJS，不是 Node；没有文件、任意网络或进程 API。

本目录的 JS/MJS/JSON/Markdown 自动完整嵌入 agent 可执行文件，运行无需仓库或外部资源目录。内置源码通过 `@gui-use/<相对路径>` 加载，公开别名见 `aliases.json`；`tests/` 只作为测试资源，不注册为可导入模块。

QQ 应用适配器见 `ptc/apps/qq/README.md`，公开入口为 `@gui-use/qq`。可读取页面、验证聊天、区分消息归属、搜索导航和打开/翻页长按菜单，不包含发送、戳一戳或回应操作。

## 运行

```bash
target/debug/gui-use-agent modules
target/debug/gui-use-agent builtin apps/qq/README.md
target/debug/gui-use-agent test-builtin tests/qq.js
target/debug/gui-use-agent test-builtin tests/menu.js --fixture tests/menu.fixture.json
```

这些命令不需要手机或模型。`ptc.modules()` / `ptc.help(name)` 查询模块；`ptc.assets('@gui-use')` 列资源，`ptc.asset('@gui-use','apps/qq/README.md')` 读取固定内容和 hash。真实动作仍须用户授权及 `--allow-actions`。

## 用户包原型

`--ptc-dir PATH` 显式授予用户目录，模型才会得到 `ptc_workspace` 工具及维护说明；未指定时仍只有原有三个工具。模型可自主编辑候选包、离线测试、激活和回滚，QuickJS 本身始终没有文件系统、任意网络或进程权限。用户包不能覆盖内置命名空间。

目录结构为 `<ptc-dir>/demo/package.json`、`index.js`、`README.md`、`tests/check.js` 等，清单示例：

```json
{"description":"answer() returns 42; no UI side effects","entry":"index.js","tests":[{"file":"tests/check.js"}]}
```

`index.js` 是 ESM；测试是异步函数体，例如 `const {answer}=await import('@user/demo'); if(answer()!==42) throw new Error('incorrect');`。测试先强制加载包入口；fixture 可在清单的测试条目中指定，且必须在包内。包文档和测试资源可通过 `ptc.asset('@user/demo', path)` 读取，但只读取当前激活的固定版本，不读取候选文件。

可复制的完整纯函数示例见 `examples/user-ptc/text-count/`。

`ptc_workspace` 操作：list、read、write、remove、move、diff、test、activate、history、rollback。路径写成 `demo/index.js`；read 返回 SHA-256，修改/删除/移动需传 expected；write 的 expected:null 是仅创建，不覆盖。read 按 UTF-8 字节 offset 分页。

候选编辑不生效；test 返回不可变 revision，activate 必须指定同一 revision，且候选内容、组合后的依赖 bundle 均未改变。失败测试不替换激活代码。每次提交 PTC 固定 bundle；有任务排队/运行时，本会话禁止激活/回滚。其他进程激活也不会改变已提交任务。rollback 会在当前依赖下重跑历史版本测试，不覆盖候选文件。

维护 API 也可离线调用，完全不连接手机、host 或模型：

```bash
target/debug/gui-use-agent --ptc-dir /path/to/user-ptc workspace '{"op":"list"}'
target/debug/gui-use-agent --ptc-dir /path/to/user-ptc workspace '{"op":"test","package":"demo"}'
```

`.ptc/` 保存 active.json、内容寻址 revisions、测试凭据和 audit.jsonl；不可经工具路径访问。源码包与测试上下文记录 hash，diff 对比候选与激活内容，详细日志记录每个实际执行 bundle 的源码。审计可能包含源码/敏感数据，不应公开。

原型限制：只支持小型 JS/MJS/JSON/Markdown 包，无 npm、安装脚本或依赖求解；依赖通过 import 表达，测试上下文保守包含所有激活包。包名限小写字母数字及内部 -/_，单文件 32 KiB、每包 64 文件/256 KiB，整体 bundle 512 KiB。目录是专用、受信任的同用户工作区；拒绝静态软链接和路径穿越，但不作为抵抗同 UID 恶意进程并发替换文件的安全边界。不提供多用户服务或历史垃圾回收。

## 开发工作副本

`--module-dir ptc` 保留为开发入口。在 `modules.json` 登记逻辑名称、相对文件路径和接口说明：

```json
{
  "modules": {
    "@local/my-helper.js": {
      "path": "my-helper.js",
      "description": "describe(snapshot): return a compact summary; no UI side effects."
    }
  }
}
```

`my-helper.js` 是 ES 模块，可写 `export`、静态 `import`、相对导入和顶层 await。相对导入按逻辑模块名称解析，目标也必须登记。例如 `@local/example/index.js` 中 `./labels.js` 对应 `@local/example/labels.js`，不是任意磁盘文件。

调用入口是异步函数体：

```js
const {describe} = await import("@local/my-helper.js");
return describe(await android.ui.snapshot({filter:"visible"}));
```

开发目录每次 CLI 启动固定源码及 SHA-256，修改后重新启动生效。内置文件修改需要重编译 Rust agent，不影响 Android 构建；用户包不需要重编译。未提供开发目录时，兼容别名 `@local/ui.js` / `@local/qq.js` 指向内置库。

## 查询和操作

```js
const {ui} = await import("@local/ui.js");
const snapshot = await ui.snapshot(); // 自动读取全部分页，硬截断时报错
const menu = ui.topmostWindow(snapshot);
const matches = ui.findAll(snapshot, {windowId:menu.id, label:"Copy"});
return ui.summarize(matches);
```

- `findOne` 要求唯一匹配，错误包含候选摘要，不默认取第一个。
- `ancestors(snapshot,node)`、`descendants(snapshot,node)` 只分析这一份快照。
- `ui.tap(selector)`、`ui.longPress(selector)`、`ui.act(selector,action,text?)` 使用新的快照定位，只做一次操作。需要多步上下文时自行组合基础 RPC，并验证每一步。
- 不自动发送、删除、回应或重试。`performed/accepted` 不等于业务成功。
- 不把节点 ID 放进跨执行 `state`；模块单例也不会跨执行保留。

## 测试 fixture

```json
{"calls":[{"method":"app.list","params":{},"result":{"apps":[]}}]}
```

调用顺序、方法和参数必须完全匹配，所有预期调用都必须消耗。无 fixture 时不允许 RPC。离线测试只能证明模拟输入下的行为，不能作为真实设备操作成功的证据。
