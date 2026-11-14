import {ui} from "@gui-use/ui";

export function countText(snapshot, text) {
    return ui.findAll(snapshot, {text, visible:true}).length;
}
