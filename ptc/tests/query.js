const {ui, createUi} = await import("@local/ui.js");
const {assert, equal, throws, rejects} = await import("@gui-use/assert");
const snapshot = {
    windows:[{id:1,layer:0},{id:2,layer:1,focused:false}],
    nodes:[
        {id:"base", parent:null, window_id:1, text:null, desc:null, flags:{}},
        {id:"popup", parent:null, window_id:2, text:null, desc:null, flags:{}},
        {id:"copy", parent:"popup", window_id:2, text:"Copy", desc:null, flags:{clickable:true}, actions:["click"]},
        {id:"copy2", parent:"base", window_id:1, text:null, desc:"Copy", flags:{clickable:false}, actions:[]},
    ],
};
equal(ui.topmostWindow(snapshot).id, 2);
equal(ui.windowNodes(snapshot).map(n => n.id), ["popup", "copy"]);
equal(ui.findAll(snapshot, {label:"Copy"}).length, 2);
const copy = ui.findOne(snapshot, {label:"Copy", windowId:2});
equal(copy.id, "copy");
equal(ui.ancestors(snapshot, copy).map(n => n.id), ["popup"]);
equal(ui.descendants(snapshot, "popup").map(n => n.id), ["copy"]);
const ambiguous = throws(() => ui.findOne(snapshot, {label:"Copy"}), "found 2");
equal(ambiguous.code, "MATCH_COUNT");
equal(ambiguous.candidates.length, 2);
throws(() => ui.findOne(snapshot, {text:"Missing"}), "found 0");
throws(() => ui.findAll(snapshot, {typo:"Copy"}), "Unknown selector key");
throws(() => ui.findAll(snapshot, {clickable:"true"}), "Invalid selector value");
throws(() => ui.ancestors(snapshot, {...copy}), "does not belong");
const incomplete = createUi({ui:{snapshot:async () => ({nodes:[],next:null,truncated:true,truncation_reasons:["node_limit"]})}});
await rejects(() => incomplete.snapshot(), "Incomplete snapshot");
let taps = 0;
const failed = createUi({ui:{snapshot:async () => ({...snapshot,next:null}),tap:async () => { taps++; throw new Error("timeout after delivery"); }}});
await rejects(() => failed.tap({label:"Copy",windowId:2}), "timeout after delivery");
equal(taps, 1); // Do not silently retry a side effect.
const repeated = createUi({ui:{snapshot:async () => ({seq:1,package_name:"fixture",nodes:[],next:"same",truncated:true,truncation_reasons:["page_size"]})}});
await rejects(() => repeated.snapshot(), "Repeated snapshot cursor");
let page = 0;
const duplicate = createUi({ui:{snapshot:async () => ({seq:1,package_name:"fixture",nodes:[{id:"duplicate"}],next:page++ === 0 ? "next" : null,truncated:false,truncation_reasons:[]})}});
await rejects(() => duplicate.snapshot(), "Duplicate snapshot node IDs");
const cyclic = {nodes:[{id:"a",parent:"b"},{id:"b",parent:"a"}]};
throws(() => ui.ancestors(cyclic, "a"), "Cycle");
throws(() => ui.descendants(cyclic, "a"), "Cycle");
throws(() => ui.ancestors({nodes:[{id:"a",parent:"missing"}]}, "a"), "Missing ancestor");
equal({b:2,a:1},{a:1,b:2});
throws(() => equal(undefined, null), "Values differ");
assert(ptc.modules().some(m => m.name === "@gui-use/ui/index.js"));
equal(ptc.help("@gui-use/ui").name, "@gui-use/ui/index.js");
return {passed:true, checks:"unique queries, selectors, relationships, windows, incomplete snapshots, no side-effect retry"};
