import {QQ_PACKAGE} from "./profile.js";

export function fail(code, message, details = {}) {
    const error = new Error(message);
    error.code = code; error.details = details;
    throw error;
}

export function unique(values, label) {
    if (values.length !== 1) fail("QQ_AMBIGUOUS", `Expected one ${label}; found ${values.length}`, {count:values.length});
    return values[0];
}

export function visible(node) { return node.visible !== false; }
export function label(node) { return node.text || node.desc || ""; }
export function hasId(node, id) { return node.view_id === `${QQ_PACKAGE}:id/${id}`; }
export function action(node, name) { return node.actions?.includes(name) === true; }

export function index(snapshot) {
    if (snapshot.package_name !== QQ_PACKAGE) fail("QQ_NOT_FOREGROUND", "The foreground application is not QQ");
    if (snapshot.next != null || snapshot.truncated) fail("QQ_INCOMPLETE_SNAPSHOT", "QQ analysis requires all snapshot pages without hard truncation");
    const byId = new Map(), children = new Map();
    for (const node of snapshot.nodes) {
        if (byId.has(node.id)) fail("QQ_INVALID_TREE", "Duplicate node ID");
        byId.set(node.id, node);
        if (!children.has(node.parent)) children.set(node.parent, []);
        children.get(node.parent).push(node);
    }
    function descendants(root) {
        const result = [], queue = [root], seen = new Set();
        for (let i = 0; i < queue.length; i++) {
            const node = queue[i];
            if (seen.has(node.id)) fail("QQ_INVALID_TREE", "Cycle in node tree");
            seen.add(node.id); result.push(node); queue.push(...(children.get(node.id) ?? []));
        }
        return result;
    }
    function ancestors(node) {
        const result = [], seen = new Set();
        while (node) {
            if (seen.has(node.id)) fail("QQ_INVALID_TREE", "Cycle in node ancestry");
            seen.add(node.id); result.push(node);
            if (node.parent == null) break;
            node = byId.get(node.parent);
            if (!node) fail("QQ_INVALID_TREE", "Missing ancestor in captured tree");
        }
        return result;
    }
    const windows = snapshot.windows ?? [snapshot.window];
    if (windows.some(w => !w)) fail("QQ_INVALID_TREE", "Missing window metadata");
    const ids = new Set(windows.map(w => w.id));
    const main = unique(windows.filter(w => w.parent_id == null || !ids.has(w.parent_id)), "application root window");
    const baseNodes = snapshot.nodes.filter(n => n.window_id === main.id && visible(n));
    return {byId, children, descendants, ancestors, windows, main, baseNodes};
}

export function clickable(tree, node, boundary) {
    for (const current of tree.ancestors(node)) {
        if (current.window_id !== node.window_id) break;
        if (action(current, "click")) return current;
        if (current.id === boundary.id) break;
    }
    return null;
}
