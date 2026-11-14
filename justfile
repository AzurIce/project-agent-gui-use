default:
    @just --list

# 编译手机端 debug APK
build-android:
    cd android && ./gradlew :app:assembleDebug

# 安装到已连接的设备
install-android:
    cd android && ./gradlew :app:installDebug

# 仅操作明确选择的 OPPO 和本地测试界面；退出时恢复测试配置
test-device serial:
    python3 scripts/device_smoke.py --serial {{quote(serial)}}

# 编译 host 端
build-host:
    cargo build --locked -p gui-use-host -j8

# 独立 PTC agent（普通 Android 构建不依赖此执行器）
build-agent:
    cargo build --locked -p gui-use-agent -j8

# 在明确选择的 OPPO 自有测试界面上验证 PTC 编排
test-ptc-device serial:
    python3 scripts/device_smoke.py --serial {{quote(serial)}} --ptc-agent

# 本地 JSONL Inspector，提供静态页面与只读 .logs 文件列表
inspector port="4173":
    python3 inspector/server.py --port {{quote(port)}}

# Inspector 数据模型与只读日志服务测试（无 npm 依赖）
test-inspector:
    node --test --test-concurrency=4 inspector/tests/*.test.mjs
    python3 -m unittest discover -s scripts -p test_inspector_server.py

# 离线验证二进制内嵌的源码、测试和 fixture
test-ptc-builtin:
    cargo build --locked -p gui-use-agent -j8
    target/debug/gui-use-agent test-builtin tests/query.js
    target/debug/gui-use-agent test-builtin tests/menu.js --fixture tests/menu.fixture.json
    target/debug/gui-use-agent test-builtin tests/qq.js
    target/debug/gui-use-agent test-builtin tests/qq-menu.js --fixture tests/qq-menu.fixture.json

# 用工作副本模块离线测试 PTC helper，不连接手机或模型
test-ptc-modules:
    cargo build --locked -p gui-use-agent -j8
    target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/query.js
    target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/menu.js --fixture ptc/tests/menu.fixture.json
    target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/qq.js
    target/debug/gui-use-agent --module-dir ptc test --file ptc/tests/qq-menu.js --fixture ptc/tests/qq-menu.fixture.json

# 构建文档站点
docs: protocol
    notist build

# 本地预览文档
serve-docs: protocol
    notist serve

# 只用 Cargo 生成 Kotlin、TypeScript、OpenRPC 与文档数据
protocol:
    cargo run -q --locked -p gui-use-protocol-codegen

# 检查生成产物是否与 Rust 定义一致
protocol-check:
    cargo run -q --locked -p gui-use-protocol-codegen -- --check

fmt:
    cargo fmt --all

check:
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets -j8 -- -D warnings

test:
    cargo test --workspace -j8 -- --test-threads=4
    python3 -m unittest discover -s scripts -p 'test_*.py'
