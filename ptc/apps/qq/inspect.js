import {profile as defaults, sections, messageMenuLabels} from "./profile.js";
import {index, hasId, label, action, visible, unique, fail, clickable} from "./tree.js";

export function inspectSnapshot(snapshot, profile = defaults) {
    const tree = index(snapshot), ns = tree.baseNodes;
    const matching = id => ns.filter(n => hasId(n, id));
    const titles = matching(profile.title).filter(n => n.text);
    const inputs = matching(profile.input).filter(n => n.flags?.editable);
    const searchInputs = matching(profile.searchInput).filter(n => n.flags?.editable && n.desc === "搜索");
    let page = {kind:"unknown", profile:profile.name, windowId:tree.main.id};
    if (titles.length === 1 && inputs.length === 1 && matching(profile.send).length === 1 && ns.some(n => n.desc === "聊天设置")) {
        const group = matching(profile.groupCount).some(n => /^\(?\d+\)?$/.test(n.text || n.desc || ""));
        const privateMarker = ns.some(n => n.desc === "查看 TA 的虚拟形象");
        const chatKind = group && !privateMarker ? "group" : privateMarker && !group ? "private" : "unknown";
        page = {...page, kind:"chat", title:titles[0].text, chatKind, draftPresent:!!inputs[0].text};
    } else if (searchInputs.length === 1 && matching(profile.searchCancel).some(n => label(n) === "取消")) {
        page = {...page, kind:"search", query:searchInputs[0].text || ""};
    } else if (matching(profile.conversationList).length === 1 && matching(profile.searchEntry).some(n => n.desc === "搜索") && ns.some(n => n.text === "消息") && ns.some(n => n.text === "联系人")) {
        page = {...page, kind:"conversations"};
    }
    return {
        page,
        messages:page.kind === "chat" ? readMessages(tree, page, profile) : [],
        conversations:page.kind === "conversations" ? readConversations(tree, profile) : [],
        searchResults:page.kind === "search" ? readSearchResults(tree, profile) : [],
        menu:readMenu(tree, snapshot),
    };
}

function readMessages(tree, page, profile) {
    const lists = tree.baseNodes.filter(n => /RecyclerView$/.test(n.class_name || "") && tree.descendants(n).some(x => hasId(x, profile.messageText)));
    if (lists.length !== 1) return []; // Unsupported/empty history is not a reason to guess another list.
    const list = lists[0], rows = tree.children.get(list.id) ?? [];
    return rows.filter(visible).map(row => {
        const nodes = tree.descendants(row).filter(visible);
        const contents = nodes.filter(n => hasId(n, profile.messageText) && n.text != null);
        const avatars = nodes.filter(n => (n.desc || "").endsWith("的资料卡"));
        const avatar = avatars.length === 1 ? avatars[0] : null;
        const speakerLabels = nodes.filter(n => hasId(n, profile.senderName) && n.text);
        let sender = "unknown", senderName = null, side = "unknown";
        if (avatar) {
            const b = avatar.visible_bounds ?? avatar.bounds, w = tree.main.bounds;
            if (b && w && b.right > b.left) side = (b.left + b.right) / 2 < (w.left + w.right) / 2 ? "left" : "right";
            if (avatar.desc === "我的资料卡" && side === "right") sender = "self";
            else if (avatar.desc !== "我的资料卡" && side === "left") {
                senderName = avatar.desc.slice(0, -"的资料卡".length);
                const consistent = speakerLabels.every(n => n.text === senderName);
                if (consistent && (page.chatKind === "group" || (page.chatKind === "private" && senderName === page.title))) sender = "peer";
            }
        }
        const content = contents.length === 1 ? contents[0] : null;
        const bubble = content ? tree.ancestors(content).find(n => n.id !== row.id && nodes.includes(n) && hasId(n, profile.bubble) && action(n, "long_click")) : null;
        const ownText = contents.map(n => n.text);
        const notices = nodes.filter(n => n.text && !hasId(n, profile.messageText) && !hasId(n, profile.senderName) && !hasId(n, profile.quoteText)).map(n => n.text);
        return {
            rowId:row.id, windowId:row.window_id, kind:content ? "text" : contents.length ? "mixed" : avatar ? "other" : "notice",
            text:content?.text ?? null, textParts:ownText,
            quotedTexts:nodes.filter(n => hasId(n, profile.quoteText) && n.text).map(n => n.text),
            sender, senderName:sender === "self" ? "self" : senderName,
            evidence:{avatarLabel:avatar?.desc ?? null, side, displayNames:speakerLabels.map(n => n.text)},
            bounds:row.visible_bounds ?? row.bounds, contentId:content?.id ?? null, bubbleId:bubble?.id ?? null,
            avatarId:avatar?.id ?? null, notices:contents.length ? [] : notices,
        };
    });
}

function readConversations(tree, profile) {
    return tree.baseNodes.filter(n => hasId(n, profile.conversationRow)).map(n => {
        const pieces = (n.desc || "").split(", ,");
        return {title:pieces.length === 2 && pieces[0] ? pieces[0] : null, rowId:n.id, description:n.desc, bounds:n.visible_bounds ?? n.bounds};
    });
}

function readSearchResults(tree, profile) {
    const lists = tree.baseNodes.filter(n => hasId(n, profile.searchList));
    if (lists.length !== 1) return [];
    let section = null;
    const results = [];
    for (const group of tree.children.get(lists[0].id) ?? []) {
        const nodes = tree.descendants(group).filter(visible);
        const rows = nodes.filter(n => hasId(n, profile.searchRow));
        const headings = nodes.filter(n => hasId(n, profile.searchTitle) && n.text);
        if (!rows.length) { section = headings.length === 1 ? headings[0].text : null; continue; }
        for (const row of rows) {
            const rowNodes=tree.descendants(row).filter(visible);
            const titles = rowNodes.filter(n => hasId(n, profile.searchTitle) && n.text);
            if (titles.length !== 1) continue;
            const subtitles=rowNodes.filter(n=>hasId(n,profile.searchSubtitle)&&["联系人","群聊"].includes(n.text));
            const sectionKind=Object.hasOwn(sections,section)?sections[section]:null;
            const subtitleKind=subtitles.length===1?sections[subtitles[0].text]:null;
            const chatKind=sectionKind==="history"?"history":sectionKind&&subtitleKind&&sectionKind!==subtitleKind?"unknown":sectionKind??subtitleKind??"unknown";
            const target = clickable(tree, titles[0], group);
            results.push({title:titles[0].text, section, chatKind, kindEvidence:sectionKind?"section":subtitleKind?"row-subtitle":"unknown", rowId:row.id, targetId:target?.id ?? null});
        }
    }
    return results;
}

function readMenu(tree, snapshot) {
    const overlays = tree.windows.filter(w => w.layer > tree.main.layer);
    if (!overlays.length) return null;
    const window = overlays.reduce((a,b) => a.layer > b.layer ? a : b);
    const nodes = snapshot.nodes.filter(n => n.window_id === window.id && visible(n));
    const root = nodes.find(n => n.parent == null);
    const items = nodes.filter(n => label(n)).map(n => {
        let target = root ? clickable(tree, n, root) : null;
        if (target?.id === root?.id) target = null;
        return {label:label(n), nodeId:n.id, targetId:target?.id ?? null, bounds:n.visible_bounds ?? n.bounds};
    });
    const recognized = new Set(items.filter(i => messageMenuLabels.includes(i.label)).map(i => i.label));
    return {kind:recognized.size >= 2 ? "message-menu" : "unknown-popup", windowId:window.id, bounds:window.bounds, items};
}

export function requireChat(analysis, expected) {
    if (!expected || typeof expected.title !== "string" || !expected.title || !["private","group"].includes(expected.kind)) fail("QQ_EXPECTED_CHAT_REQUIRED", "Specify the exact chat title and kind (private/group)");
    if (analysis.page.kind !== "chat" || analysis.page.title !== expected.title || analysis.page.chatKind !== expected.kind) fail("QQ_WRONG_CHAT", "The current page is not the expected chat", {expected,actual:analysis.page});
    return analysis;
}

export function findMessage(analysis, selector) {
    const allowed = new Set(["text", "sender", "senderName"]);
    if (!selector || typeof selector.text !== "string" || !selector.text || !["self","peer"].includes(selector.sender) || (selector.senderName !== undefined && typeof selector.senderName !== "string") || Object.keys(selector).some(k => !allowed.has(k))) fail("QQ_INVALID_SELECTOR", "Message selectors require exact text and sender (self/peer); optional senderName disambiguates group members");
    const matches = analysis.messages.filter(m => m.kind === "text" && m.text === selector.text && m.sender === selector.sender && (selector.senderName === undefined || m.senderName === selector.senderName));
    if (matches.length !== 1) fail("QQ_MESSAGE_MATCH_COUNT", `Expected one message; found ${matches.length}`, {candidates:matches.slice(0,5).map(m => ({text:m.text,sender:m.sender,senderName:m.senderName,bounds:m.bounds}))});
    return matches[0];
}

export function summarize(analysis, {messageLimit=5,textLimit=120}={}) {
    if (!Number.isInteger(messageLimit)||messageLimit<0||messageLimit>20||!Number.isInteger(textLimit)||textLimit<1||textLimit>500) fail("QQ_INVALID_OPTION", "Summary limits: messageLimit 0..20, textLimit 1..500");
    const clip=value=>typeof value==="string"?value.slice(0,textLimit):value;
    const selected=messageLimit?analysis.messages.slice(-messageLimit):[];
    return {
        page:{...analysis.page,title:clip(analysis.page.title),titleTruncated:(analysis.page.title?.length??0)>textLimit},
        visibleMessages:analysis.messages.length, omittedMessages:analysis.messages.length-selected.length,
        messages:selected.map(m=>({kind:m.kind,sender:m.sender,senderName:clip(m.senderName),text:clip(m.text),textTruncated:(m.text?.length??0)>textLimit,quotedCount:m.quotedTexts.length})),
        conversations:analysis.conversations.slice(0,10).map(r=>({title:clip(r.title)})),visibleConversations:analysis.conversations.length,
        searchResults:analysis.searchResults.slice(0,10).map(r=>({title:clip(r.title),section:r.section,chatKind:r.chatKind})),visibleSearchResults:analysis.searchResults.length,
        menu:analysis.menu?{kind:analysis.menu.kind,windowId:analysis.menu.windowId,labels:analysis.menu.items.slice(0,30).map(i=>clip(i.label)),omittedItems:Math.max(0,analysis.menu.items.length-30)}:null,
    };
}
