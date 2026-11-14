export function labels(nodes) {
    return nodes.filter(n => n.text || n.desc).map(n => ({text:n.text, desc:n.desc, window_id:n.window_id}));
}
