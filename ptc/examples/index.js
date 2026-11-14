import {ui} from "@local/ui.js";
import {labels} from "./labels.js";

export async function readMenu() {
    const snapshot = await ui.snapshot();
    const window = ui.topmostWindow(snapshot);
    return {window, labels:labels(ui.windowNodes(snapshot, window))};
}
