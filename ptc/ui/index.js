// Snapshot-bound queries are pure. Action shortcuts always locate in a NEW snapshot and act once.
const selectorKeys = new Set(["text", "desc", "label", "viewId", "className", "windowId", "action", "editable", "clickable", "visible"]);

function predicate(selector) {
    if (typeof selector === "function") return selector;
    if (!selector || typeof selector !== "object" || Array.isArray(selector)) throw new Error("Expected a selector object or predicate");
    for (const [key, value] of Object.entries(selector)) {
        if (!selectorKeys.has(key)) throw new Error(`Unknown selector key: ${key}`);
        const expected = ["editable", "clickable", "visible"].includes(key) ? "boolean" : key === "windowId" ? "number" : "string";
        if (typeof value !== expected) throw new Error(`Invalid selector value: ${key}`);
    }
    return node => Object.entries(selector).every(([key, value]) => {
        switch (key) {
            case "text": return node.text === value;
            case "desc": return node.desc === value;
            case "label": return node.text === value || node.desc === value;
            case "viewId": return node.view_id === value;
            case "className": return node.class_name === value;
            case "windowId": return node.window_id === value;
            case "action": return node.actions?.includes(value) === true;
            case "editable": case "clickable": return node.flags?.[key] === value;
            case "visible": return node.visible === value;
        }
    });
}

export function findAll(snapshot, selector) { return snapshot.nodes.filter(predicate(selector)); }

export function summarize(nodes) {
    return nodes.map(n => ({id:n.id, text:n.text, desc:n.desc, view_id:n.view_id, window_id:n.window_id, bounds:n.visible_bounds ?? n.bounds, actions:n.actions}));
}

export function findOne(snapshot, selector) {
    const matches = findAll(snapshot, selector);
    if (matches.length !== 1) {
        const error = new Error(`Expected exactly one node; found ${matches.length}`);
        error.code = "MATCH_COUNT";
        error.candidates = summarize(matches.slice(0, 5));
        throw error;
    }
    return matches[0];
}

function boundNode(snapshot, node) {
    const id = typeof node === "string" ? node : node?.id;
    const current = snapshot.nodes.find(n => n.id === id);
    if (!current || (typeof node === "object" && current !== node)) throw new Error("Node does not belong to this snapshot");
    return current;
}

export function ancestors(snapshot, node) {
    const byId = new Map(snapshot.nodes.map(n => [n.id, n]));
    let current = boundNode(snapshot, node);
    const result = [], visited = new Set([current.id]);
    while (current.parent != null) {
        current = byId.get(current.parent);
        if (!current) throw new Error("Missing ancestor; collect all snapshot pages first");
        if (visited.has(current.id)) throw new Error("Cycle in snapshot ancestry");
        visited.add(current.id); result.push(current);
    }
    return result;
}

export function descendants(snapshot, node) {
    const root = boundNode(snapshot, node);
    const children = new Map();
    for (const n of snapshot.nodes) {
        if (!children.has(n.parent)) children.set(n.parent, []);
        children.get(n.parent).push(n);
    }
    const result = [], queue = [...(children.get(root.id) ?? [])], visited = new Set([root.id]);
    for (let index = 0; index < queue.length; index++) {
        const n = queue[index];
        if (visited.has(n.id)) throw new Error("Cycle in snapshot descendants");
        visited.add(n.id); result.push(n); queue.push(...(children.get(n.id) ?? []));
    }
    return result;
}

export function topmostWindow(snapshot) {
    const windows = snapshot.windows ?? (snapshot.window ? [snapshot.window] : []);
    if (!windows.length) throw new Error("Snapshot has no windows");
    return windows.reduce((a, b) => (b.layer ?? 0) > (a.layer ?? 0) ? b : a);
}

export function windowNodes(snapshot, window = topmostWindow(snapshot)) {
    const id = typeof window === "number" ? window : window.id;
    return snapshot.nodes.filter(n => n.window_id === id);
}

export function createUi(device) {
    async function snapshot(options = {}) {
        if (options.cursor != null) throw new Error("ui.snapshot collects a fresh complete snapshot; use android.ui.snapshot for cursor control");
        let page = await device.ui.snapshot(options);
        const first = page, nodes = [...page.nodes], cursors = new Set(), ids = new Set(nodes.map(n => n.id));
        if (ids.size !== nodes.length) throw new Error("Duplicate snapshot node IDs");
        const reasons = new Set(page.truncation_reasons ?? []);
        while (page.next != null) {
            if (cursors.has(page.next)) throw new Error("Repeated snapshot cursor");
            cursors.add(page.next);
            page = await device.ui.snapshot({cursor:page.next});
            if (page.seq !== first.seq || page.package_name !== first.package_name || JSON.stringify(page.windows) !== JSON.stringify(first.windows)) throw new Error("Snapshot changed during pagination");
            for (const n of page.nodes) {
                if (ids.has(n.id)) throw new Error("Duplicate snapshot node IDs");
                ids.add(n.id); nodes.push(n);
            }
            for (const reason of page.truncation_reasons ?? []) reasons.add(reason);
        }
        reasons.delete("page_size");
        if (reasons.size || (page.truncated && !(page.truncation_reasons?.length))) throw new Error(`Incomplete snapshot: ${[...reasons].join(", ") || "unknown truncation"}`);
        return {...first, nodes, next:null, truncated:false, truncation_reasons:[]};
    }
    async function locate(selector, options) { return findOne(await snapshot(options), selector); }
    async function tap(selector, options) {
        const node = await locate(selector, options);
        return device.ui.tap({node:node.id});
    }
    async function longPress(selector, options) {
        const node = await locate(selector, options);
        return device.ui.long_press({node:node.id});
    }
    async function act(selector, action, text, options) {
        const node = await locate(selector, options);
        return device.ui.act({node:node.id, action, ...(text === undefined ? {} : {text})});
    }
    return Object.freeze({snapshot, findAll, findOne, ancestors, descendants, topmostWindow, windowNodes, summarize, locate, tap, longPress, act});
}

export const ui = createUi(android);
