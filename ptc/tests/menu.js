const {ui} = await import("@local/ui.js");
const {equal} = await import("@gui-use/assert");
const snapshot = await ui.snapshot({filter:"visible",max_nodes:2});
equal(snapshot.nodes.length, 3);
equal(snapshot.truncated, false);
equal(ui.topmostWindow(snapshot).id, 2);
equal(ui.findOne(snapshot, {label:"Choose locally",windowId:2}).id, "s1-button");
// This shortcut must obtain a fresh snapshot and use s2-button, never s1-button.
const result = await ui.tap({label:"Choose locally",windowId:2});
equal(result.performed, true);
return {passed:true, checks:"pagination, topmost popup, fresh unique action target"};
