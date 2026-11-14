# text-count

`countText(snapshot,text)` 只计算已有快照中精确文字且 visible 为 true 的节点数量。不读取设备，不做 UI 动作。

把整个 `text-count/` 复制到显式授予的用户 PTC 目录，先通过 workspace test，再将返回的 revision 用于 workspace activate。导入入口为 `@user/text-count`。
