// Synthetic snapshots modeled on observed QQ structure. No real contacts or messages.
const {inspectSnapshot, requireChat, findMessage, createQq, summarize} = await import("@local/qq.js");
const {assert, equal, throws, rejects} = await import("@gui-use/assert");
const pkg="com.tencent.mobileqq", expected={title:"Fixture friend",kind:"private"};
const id = name => `${pkg}:id/${name}`;
function node(name,parent,extra={}) {
    return {id:name,parent,window_id:1,class_name:"android.widget.TextView",text:null,desc:null,view_id:null,visible:true,
        flags:{editable:false},actions:["select"],bounds:{left:0,top:0,right:1080,bottom:2000},...extra};
}
function chat(messages=[{key:"peer",text:"Hello",sender:"peer"},{key:"self",text:"Hello",sender:"self"}], kind="private",title=expected.title) {
    const window={id:1,parent_id:null,layer:0,focused:true,bounds:{left:0,top:0,right:1080,bottom:2354}};
    const ns=[node("root",null),node("title","root",{view_id:id("3s7"),text:title}),node("input","root",{view_id:id("input"),flags:{editable:true}}),node("send","root",{view_id:id("send_btn"),text:"发送"}),node("settings","root",{desc:"聊天设置"}),
        node("back","root",{view_id:id("ivTitleBtnLeft"),desc:"返回消息未读9",actions:["click"]}),
        node("history","root",{class_name:"androidx.recyclerview.widget.RecyclerView"})];
    if(kind==="private") ns.push(node("private-marker","root",{desc:"查看 TA 的虚拟形象"}));
    if(kind==="group") ns.push(node("count","root",{view_id:id("3s5"),text:"(6)"}));
    for(const [i,m] of messages.entries()) {
        const row=`${m.key}-row`,bubble=`${m.key}-bubble`;
        ns.push(node(row,"history",{class_name:"android.view.ViewGroup",bounds:{left:0,top:300+i*220,right:1080,bottom:520+i*220}}));
        const speaker=m.name ?? title;
        if(m.sender!=="unknown") ns.push(node(`${m.key}-avatar`,row,{desc:m.sender==="self"?"我的资料卡":`${speaker}的资料卡`,bounds:m.sender==="self"?{left:920,top:330,right:1040,bottom:450}:{left:40,top:330,right:160,bottom:450}}));
        if(kind==="group" && m.sender==="peer") ns.push(node(`${m.key}-speaker`,row,{view_id:id("mjq"),text:m.displayName ?? speaker}));
        ns.push(node(bubble,row,{view_id:id("p66"),class_name:"android.widget.LinearLayout",actions:["long_click"]}));
        ns.push(node(`${m.key}-text`,bubble,{view_id:id("mjn"),text:m.text}));
        if(m.quote) ns.push(node(`${m.key}-quote`,bubble,{view_id:id("2sy"),text:m.quote}));
    }
    return {seq:1,package_name:pkg,window,windows:[window],nodes:ns,next:null,truncated:false,truncation_reasons:[]};
}
function menu(snapshot,second=false) {
    const popup={id:2,parent_id:1,layer:1,focused:false,bounds:{left:30,top:700,right:900,bottom:1300}};
    const ns=[...snapshot.nodes,node("popup",null,{window_id:2})];
    for(const [i,text] of (second?["引用","收藏","向上翻页"]:["复制","转发","向下翻页"]).entries()) {
        ns.push(node(`item-${i}`,"popup",{window_id:2,actions:["click"]}),node(`label-${i}`,`item-${i}`,{window_id:2,text}));
    }
    return {...snapshot,windows:[popup,...snapshot.windows],nodes:ns};
}
function mock(frames, {accepted=true}={}) {
    const calls=[];
    const device={ui:{snapshot:async params=>{calls.push(["snapshot",params]);assert(frames.length,"Unexpected snapshot read");return frames.shift();},
        act:async params=>{calls.push(["act",params]);return {accepted};},
        tap:async params=>{calls.push(["tap",params]);return {performed:accepted};},
        long_press:async params=>{calls.push(["long_press",params]);return {performed:accepted};},
        wait:async params=>{calls.push(["wait",params]);return {matched:true};}},
        app:{launch:async params=>{calls.push(["launch",params]);return {accepted};}}};
    return {qq:createQq(device),calls};
}

const snapshot=chat();
const parsed=inspectSnapshot(snapshot);
equal(parsed.page.chatKind,"private");equal(parsed.page.title,expected.title);
equal(parsed.messages.map(m=>m.sender),["peer","self"]);
const compact=summarize(parsed,{messageLimit:1,textLimit:3});
equal(compact.omittedMessages,1);equal(compact.messages[0].text,"Hel");assert(compact.messages[0].textTruncated);
equal(summarize(parsed,{messageLimit:0}).messages,[]);
equal(findMessage(parsed,{text:"Hello",sender:"peer"}).bubbleId,"peer-bubble");
throws(()=>findMessage(parsed,{text:"Hello"}),"require exact text and sender");
throws(()=>findMessage(parsed,{text:"Hello",sender:"peer",rowId:"old-id"}),"require exact text and sender");
throws(()=>requireChat(parsed,{...expected,title:"Fixture"}),"not the expected chat");
throws(()=>requireChat(parsed,{...expected,kind:"group"}),"not the expected chat");
throws(()=>inspectSnapshot({...snapshot,package_name:"other.app"}),"not QQ");
throws(()=>inspectSnapshot({...snapshot,truncated:true}),"all snapshot pages");
const unknown=inspectSnapshot(chat([{key:"a",text:"Hello",sender:"unknown"}]));
equal(unknown.messages[0].sender,"unknown");
throws(()=>findMessage(unknown,{text:"Hello",sender:"peer"}),"found 0");
const duplicates=inspectSnapshot(chat([{key:"a",text:"Hello",sender:"peer"},{key:"b",text:"Hello",sender:"peer"}]));
throws(()=>findMessage(duplicates,{text:"Hello",sender:"peer"}),"found 2");
const quoted=inspectSnapshot(chat([{key:"a",text:"Reply",sender:"peer",quote:"Hello"}]));
equal(quoted.messages[0].quotedTexts,["Hello"]);
throws(()=>findMessage(quoted,{text:"Hello",sender:"peer"}),"found 0");
const group=inspectSnapshot(chat([{key:"a",name:"Member A",text:"Hello",sender:"peer"},{key:"b",name:"Member B",text:"Hello",sender:"peer"}],"group","Fixture group"));
equal(group.page.chatKind,"group");
throws(()=>findMessage(group,{text:"Hello",sender:"peer"}),"found 2");
equal(findMessage(group,{text:"Hello",sender:"peer",senderName:"Member B"}).rowId,"b-row");
equal(inspectSnapshot(chat([{key:"a",name:"Member A",displayName:"Different member",text:"Hi",sender:"peer"}],"group","Fixture group")).messages[0].sender,"unknown");
const popup=menu(snapshot);
equal(inspectSnapshot(popup).menu.kind,"message-menu");
equal(inspectSnapshot({...popup,window:popup.windows[0]}).page.title,expected.title); // Primary focus need not be the base.
equal(inspectSnapshot(popup).menu.items[0].targetId,"item-0");

let m=mock([snapshot,popup]);
equal((await m.qq.openMessageMenu(expected,{text:"Hello",sender:"peer"})).menu.windowId,2);
equal(m.calls.filter(c=>c[0]==="act"),[["act",{node:"peer-bubble",action:"long_click"}]]);
m=mock([snapshot,popup]);
await m.qq.openMessageMenu(expected,{text:"Hello",sender:"peer"},{mode:"physical"});
equal(m.calls.filter(c=>c[0]==="long_press").length,1);
m=mock([snapshot,snapshot]);
await rejects(()=>m.qq.openMessageMenu(expected,{text:"Hello",sender:"peer"}),"No recognizable message menu");
equal(m.calls.filter(c=>c[0]==="act").length,1);
m=mock([snapshot]);
await rejects(()=>m.qq.openMessageMenu({...expected,title:"Other"},{text:"Hello",sender:"peer"}),"not the expected chat");
equal(m.calls.filter(c=>c[0]==="act").length,0);
m=mock([popup]);
await rejects(()=>m.qq.openMessageMenu(expected,{text:"Hello",sender:"peer"}),"current popup");
equal(m.calls.filter(c=>c[0]==="act").length,0);
m=mock([popup,menu(snapshot,true)]);
equal((await m.qq.menuPage(expected,"next")).items[2].label,"向上翻页");
equal(m.calls.filter(c=>c[0]==="act"),[["act",{node:"item-2",action:"click"}]]);
m=mock([popup,popup]);await rejects(()=>m.qq.menuPage(expected,"next"),"did not change");
m=mock([snapshot]);await m.qq.openChat(expected);equal(m.calls.length,1);

// Search rows are scoped by section, not a global name match or preview text.
function search(query="",duplicate=false) {
    const base=chat([]);base.nodes=[node("root",null),node("search-input","root",{view_id:id("zoc"),desc:"搜索",text:query,flags:{editable:true}}),node("cancel","root",{view_id:id("zns"),text:"取消",actions:["click"]}),node("results","root",{view_id:id("eap")})];
    for(const [key,title] of [["contacts","联系人"],["groups","群聊"],["history","聊天记录"]]) {
        base.nodes.push(node(`${key}-heading`,"results"),node(`${key}-label`,`${key}-heading`,{view_id:id("title"),text:title}),node(`${key}-group`,"results"));
        for(let i=0;i<(key==="contacts"&&duplicate?2:1);i++) {
            const k=`${key}-${i}`;
            base.nodes.push(node(`${k}-click`,`${key}-group`,{actions:["click"]}),node(`${k}-row`,`${k}-click`,{view_id:id("dpr")}),node(`${k}-title`,`${k}-row`,{view_id:id("title"),text:expected.title}));
        }
    }
    return base;
}
const results=inspectSnapshot(search(expected.title));
equal(results.searchResults.map(r=>r.chatKind),["private","group","history"]);
const frequent=search(expected.title);
frequent.nodes.find(n=>n.id==="contacts-label").text="最常使用";
frequent.nodes.push(node("frequent-kind","contacts-0-row",{view_id:id("bgt"),text:"联系人"}));
equal(inspectSnapshot(frequent).searchResults[0].chatKind,"private");
equal(inspectSnapshot(frequent).searchResults[0].kindEvidence,"row-subtitle");
const unknownSection=search(expected.title);
unknownSection.nodes.find(n=>n.id==="contacts-label").text="Other section";
equal(inspectSnapshot(unknownSection).searchResults[0].chatKind,"unknown");
const conflict=search(expected.title);
conflict.nodes.push(node("wrong-kind","contacts-0-row",{view_id:id("bgt"),text:"群聊"}));
equal(inspectSnapshot(conflict).searchResults[0].chatKind,"unknown");
m=mock([search(),search(expected.title),snapshot]);
await m.qq.openChat(expected);
equal(m.calls.filter(c=>c[0]==="act"),[["act",{node:"search-input",action:"set_text",text:expected.title}],["act",{node:"contacts-0-click",action:"click"}]]);
m=mock([search(expected.title,true),search(expected.title,true)]);
await rejects(()=>m.qq.openChat(expected),"found 2");equal(m.calls.filter(c=>c[0]==="act").length,0);
m=mock([search(),search(expected.title),chat([],"group",expected.title)]);
await rejects(()=>m.qq.openChat(expected),"not the expected chat");
function conversations() {
    const s=chat([]);
    s.nodes=[node("root",null),node("list","root",{view_id:id("obo")}),node("search-entry","root",{view_id:id("zq9"),desc:"搜索",actions:["click"]}),node("tab-1","root",{text:"消息"}),node("tab-2","root",{text:"联系人"}),node("conversation","list",{view_id:id("aua"),desc:"Fixture friend, ,Synthetic preview,12:00"})];
    return s;
}
equal(inspectSnapshot(conversations()).conversations[0].title,expected.title);
m=mock([snapshot,search(expected.title),conversations()]);
equal((await m.qq.backToConversations()).page.kind,"conversations");
equal(m.calls.filter(c=>c[0]==="act").map(c=>c[1].node),["back","cancel"]);
m=mock([snapshot,snapshot]);
await rejects(()=>m.qq.backToConversations(),"unsupported or repeated page");
equal(m.calls.filter(c=>c[0]==="act").length,1);
const draft=chat();draft.nodes.find(n=>n.id==="input").text="unsent draft";
m=mock([draft]);await rejects(()=>m.qq.backToConversations(),"nonempty draft");equal(m.calls.filter(c=>c[0]==="act").length,0);
m=mock([conversations(),conversations(),search(),frequent,snapshot]);
await m.qq.openChat(expected);
equal(m.calls.filter(c=>c[0]==="act").map(c=>c[1].node),["search-entry","search-input","contacts-0-click"]);
assert(!Object.hasOwn(m.qq,"sendText")&&!Object.hasOwn(m.qq,"poke")&&!Object.hasOwn(m.qq,"react"));
return {passed:true,checks:"QQ page identity, owner/quote/duplicate safeguards, scoped search, fresh bubble targets, menu observation and paging; no send/reaction APIs"};
