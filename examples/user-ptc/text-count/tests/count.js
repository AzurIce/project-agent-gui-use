const {countText} = await import("@user/text-count");
const {equal} = await import("@gui-use/assert");
const snapshot = {nodes:[
    {id:"a",text:"Example",visible:true},
    {id:"b",text:"Other",visible:true},
    {id:"c",text:"Example",visible:false},
]};
equal(countText(snapshot, "Example"), 1);
equal(countText(snapshot, "Missing"), 0);
return {passed:true};
