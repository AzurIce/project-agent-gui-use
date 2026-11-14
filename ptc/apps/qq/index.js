import {createUi} from "@gui-use/ui";
import {QQ_PACKAGE, profile as defaults} from "./profile.js";
import {inspectSnapshot, requireChat, findMessage, summarize} from "./inspect.js";
import {fail, hasId, label, action, unique} from "./tree.js";

export {inspectSnapshot, requireChat, findMessage, summarize, QQ_PACKAGE};
export {profile} from "./profile.js";

export function createQq(device, profile = defaults) {
    const ui = createUi(device);
    async function capture() {
        const snapshot = await ui.snapshot({filter:"visible"});
        return {snapshot, analysis:inspectSnapshot(snapshot, profile)};
    }
    async function inspect() { return (await capture()).analysis; }
    async function readChat(expected) { return requireChat(await inspect(), expected); }
    function noPopup(analysis) { if (analysis.menu) fail("QQ_POPUP_OPEN", "Inspect or dismiss the current popup before navigating/pressing another message"); }
    async function settle() { await device.ui.wait({until:"idle",timeout_ms:5000}); }
    async function clickNode(snapshot, id) {
        const node = unique(snapshot.nodes.filter(n => n.id === id), "current target");
        if (!action(node,"click")) fail("QQ_UNSUPPORTED_LAYOUT", "Target has no supported semantic click");
        const result = await device.ui.act({node:node.id,action:"click"});
        if (!result.accepted) fail("QQ_ACTION_REJECTED", "QQ did not accept the navigation action");
    }
    async function backToConversations() {
        let current=await capture();
        const visited=new Set();
        while (current.analysis.page.kind !== "conversations") {
            const {snapshot,analysis}=current; noPopup(analysis);
            if (analysis.page.kind==="chat" && analysis.page.draftPresent) fail("QQ_DRAFT_PRESENT", "Refusing to leave a chat with a nonempty draft");
            if (!["chat","search"].includes(analysis.page.kind) || visited.has(analysis.page.kind)) fail("QQ_NAVIGATION_NOT_VERIFIED", "Back navigation reached an unsupported or repeated page; no retry was performed", {page:analysis.page});
            visited.add(analysis.page.kind);
            const nodes=snapshot.nodes.filter(n => n.window_id===analysis.page.windowId);
            const back=analysis.page.kind==="chat" ? nodes.filter(n=>hasId(n,profile.back)&&(n.desc||"").startsWith("返回消息")) : nodes.filter(n=>hasId(n,profile.searchCancel)&&label(n)==="取消");
            await clickNode(snapshot,unique(back,"QQ back control").id); await settle();
            current=await capture();
        }
        noPopup(current.analysis);
        return current.analysis;
    }
    async function openChat(expected) {
        // Validate caller intent even if not currently in a chat.
        if (!expected || typeof expected.title !== "string" || !expected.title || !["private","group"].includes(expected.kind)) fail("QQ_EXPECTED_CHAT_REQUIRED", "Specify exact title and private/group kind");
        let current = await capture(); noPopup(current.analysis);
        if (current.analysis.page.kind === "chat" && current.analysis.page.title === expected.title && current.analysis.page.chatKind === expected.kind) return current.analysis;
        if (current.analysis.page.kind !== "search") {
            if (current.analysis.page.kind !== "conversations") await backToConversations();
            current = await capture();
            if (current.analysis.page.kind !== "conversations") fail("QQ_UNSUPPORTED_LAYOUT", "Expected the conversations page");
            const entry = unique(current.snapshot.nodes.filter(n => hasId(n,profile.searchEntry) && n.desc === "搜索"), "QQ search entry");
            if (action(entry,"click")) await clickNode(current.snapshot,entry.id);
            else {
                const result=await device.ui.tap({node:entry.id});
                if (!result.performed) fail("QQ_ACTION_REJECTED", "Search tap was cancelled");
            }
            await settle(); current = await capture();
        }
        if (current.analysis.page.kind !== "search") fail("QQ_SEARCH_NOT_OBSERVED", "Did not observe QQ search input");
        const field = unique(current.snapshot.nodes.filter(n => hasId(n,profile.searchInput) && n.flags?.editable && n.desc === "搜索"), "dedicated search input");
        if (field.text !== expected.title) {
            const result = await device.ui.act({node:field.id,action:"set_text",text:expected.title});
            if (!result.accepted) fail("QQ_ACTION_REJECTED", "Search input was rejected");
        }
        await device.ui.wait({until:"text",value:expected.kind === "private" ? "联系人" : "群聊",timeout_ms:5000});
        await settle(); // Search headings can precede the asynchronously replaced result rows.
        current = await capture();
        if (current.analysis.page.kind !== "search" || current.analysis.page.query !== expected.title) fail("QQ_SEARCH_NOT_OBSERVED", "Search query changed unexpectedly");
        const matches = current.analysis.searchResults.filter(r => r.title === expected.title && r.chatKind === expected.kind);
        const result = unique(matches,"exact QQ search result in the requested section");
        if (!result.targetId) fail("QQ_UNSUPPORTED_LAYOUT", "Search result has no bounded clickable target");
        await clickNode(current.snapshot,result.targetId); await settle();
        return requireChat(await inspect(),expected);
    }
    async function openMessageMenu(expected, selector, {mode="semantic"} = {}) {
        if (!["semantic","physical"].includes(mode)) fail("QQ_INVALID_OPTION", "Menu mode must be semantic or physical");
        const {snapshot,analysis} = await capture(); requireChat(analysis,expected); noPopup(analysis);
        const message = findMessage(analysis,selector);
        if (!message.bubbleId) fail("QQ_UNSUPPORTED_MESSAGE", "No unique long-click message bubble was identified");
        const target = unique(snapshot.nodes.filter(n => n.id === message.bubbleId),"message bubble");
        const result = mode === "semantic" ? await device.ui.act({node:target.id,action:"long_click"}) : await device.ui.long_press({node:target.id});
        if (!(mode === "semantic" ? result.accepted : result.performed)) fail("QQ_ACTION_REJECTED", "QQ did not accept the long press");
        await settle(); const after = requireChat(await inspect(),expected);
        if (after.menu?.kind !== "message-menu") fail("QQ_MENU_NOT_OBSERVED", "No recognizable message menu appeared; no retry was performed", {menu:after.menu});
        return {page:after.page, menu:after.menu};
    }
    async function menuPage(expected, direction) {
        if (!["next","previous"].includes(direction)) fail("QQ_INVALID_OPTION", "Menu direction must be next or previous");
        const {snapshot,analysis} = await capture(); requireChat(analysis,expected);
        if (analysis.menu?.kind !== "message-menu") fail("QQ_MENU_NOT_OBSERVED", "No recognizable message menu is open");
        const label = direction === "next" ? "向下翻页" : "向上翻页";
        const item = unique(analysis.menu.items.filter(i => i.label === label),"menu paging control");
        if (!item.targetId) fail("QQ_UNSUPPORTED_LAYOUT", "Menu paging control is not actionable");
        await clickNode(snapshot,item.targetId); await settle();
        const after=requireChat(await inspect(),expected);
        if (after.menu?.kind !== "message-menu") fail("QQ_MENU_NOT_OBSERVED", "Menu disappeared after paging");
        if (JSON.stringify(after.menu.items.map(i => i.label).sort()) === JSON.stringify(analysis.menu.items.map(i => i.label).sort())) fail("QQ_MENU_PAGE_NOT_CHANGED", "Menu labels did not change after paging; no retry was performed");
        return after.menu;
    }
    async function launch() {
        const result = await device.app.launch({package_name:QQ_PACKAGE});
        if (!result.accepted) fail("QQ_ACTION_REJECTED", "QQ launch was rejected");
        await settle(); return inspect();
    }
    return Object.freeze({launch, inspect, summary:async options=>summarize(await inspect(),options), readChat, openChat, backToConversations, openMessageMenu, menuPage, findMessage});
}

export const qq = createQq(android);
