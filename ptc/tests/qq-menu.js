const {qq} = await import("@local/qq.js");
const {equal} = await import("@gui-use/assert");
const result=await qq.openMessageMenu({title:"Fixture friend",kind:"private"},{text:"Hello",sender:"peer"});
equal(result.menu.kind,"message-menu");
equal(result.menu.items.map(i=>i.label),["复制","转发"]);
return {passed:true,checks:"QQ module through broker fixture: select exact incoming bubble, semantic long press, verify popup"};
