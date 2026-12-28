const tabs = {
  feed: ["Feed", "Personal updates and goal briefings from your background reviews."],
  ideas: ["Ideas", "Suggestions drawn from your conversations."],
  goals: ["Goals", "Keep a record of your progress and what comes next."],
  actions: ["Actions", "Review the details before approving. Only approve requests you recognize."],
  permissions: ["Permissions", "Decide what Zorro may do without asking. Every outgoing email needs your approval."],
  watches: ["Watches", "Check public pages periodically for changes."],
  reflections: ["Reflections and skills", "What Zorro concluded from your conversations, and workflows it can use again."],
  activity: ["Activity", "Background reviews, decisions about messages to you, and work by specialists."],
  settings: ["Settings", "Choose when Zorro can interrupt you and how often."],
};
// Links elsewhere still use the old name of this tab.
const renamed = {memory:"reflections"};
const insightKinds = {feed:["feed","briefing"],ideas:["idea"],reflections:["reflection","skill"]};
const $ = s => document.querySelector(s);
const node = (parent,tag,text) => {
  const el=document.createElement(tag);
  if(text !== undefined) el.textContent=text;
  parent.append(el);
  return el;
};
const when = t => t ? new Date(t).toLocaleString() : "";
const show = value => typeof value==="string" ? value : JSON.stringify(value,null,2);
const link = (par,title,href) => {const a=node(par,"a",title);a.href=href;return a};
const card = (par,title,meta,text) => {
  const block=node(par,"article");
  if(meta) node(block,"small",meta);
  node(block,"h2",title);
  if(text) node(block,"p",text);
  return block;
};
const details=(par,label,value)=>{
  const el=node(par,"details");
  node(el,"summary",label);
  node(el,"p",show(value));
};
const disabled="This plugin is disabled.";
async function api(path,body){
  const res=await fetch(path,body===undefined ? {cache:"no-store"} : {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  if(!res.ok){
    const text=await res.text();
    let message=text;
    try{message=JSON.parse(text).error}catch{if(res.status===404)message=disabled}
    throw Object.assign(Error(String(message||"Request failed.").slice(0,250)),{status:res.status});
  }
  return res.json();
}
// Undefined when the plugin that serves the path is off.
const optional=path=>api(path).catch(e=>{if(e.status!==404)throw e});
async function perform(el,fn){
  el.disabled=true;
  try {
    // fn returns false when the owner changed their mind.
    if(await fn()===false)return;
    await load();
    // The control that was used is gone, so keyboard and screen reader users continue from the heading.
    if(!el.isConnected)$("h1").focus();
  }
  catch(e){$("#status").textContent=e.message}
  finally{el.disabled=false}
}
function button(par,title,fn,main){
  const b=node(par,"button",title);
  b.type="button";
  if(main)b.className="main";
  b.onclick=()=>perform(b,fn);
  return b;
}
function choice(par,label,options,value){
  const holder=node(par,"label",label);
  const select=node(holder,"select");
  for(const [key,title] of options) node(select,"option",title).value=key;
  select.value=value;
  return select;
}
function check(par,label){
  const holder=node(par,"label");
  const input=node(holder,"input");
  input.type="checkbox";
  holder.append(document.createTextNode(label));
  return input;
}
function editor(par,title,fields,submit,{intro,changesOnly=false}={}){
  const form=node(par,"form");
  node(form,"h2",title);
  const controls=[];
  intro?.(form,controls);
  for(const [name,label,type="text",value="",required=false] of fields){
    const holder=node(form,"label");
    const input=node(holder,type==="textarea"?"textarea":"input");
    input.name=name;
    if(type!=="textarea") input.type=type;
    if(type==="number") input.min=0;
    if(type==="checkbox") input.checked=Boolean(value);
    else {holder.prepend(document.createTextNode(label));input.value=value ?? ""}
    if(type==="checkbox") holder.append(document.createTextNode(label));
    input.required=required;
    controls.push(input);
  }
  const b=node(form,"button","Save");
  b.type="submit";
  const values=()=>{
    const data={};
    for(const c of controls) {
      if(c.type==="checkbox") data[c.name]=c.checked;
      else if(c.type==="number") {if(c.value)data[c.name]=c.valueAsNumber}
      else data[c.name]=c.value.trim();
    }
    return data;
  };
  const initial=changesOnly?values():null;
  form.onsubmit=e=>{
    e.preventDefault();
    const data=values();
    if(initial) for(const name of Object.keys(data)) {
      if(initial[name]===data[name]) delete data[name];
    }
    return perform(b,()=>submit(data));
  };
}
async function insights(root,tab){
  const {items}=await api("/intelligence");
  const list=items.filter(x=>insightKinds[tab].includes(x.kind)).sort((a,b)=>b.at-a.at);
  if(!list.length) card(root,"Nothing here yet",null,"New entries appear after Zorro has enough information to complete a review.");
  for(const item of list){
    const block=card(root,item.title,item.kind+" · "+when(item.at),item.text);
    if(item.sources?.length){
      const evidence=node(block,"details");
      node(evidence,"summary","Evidence · "+item.sources.length);
      for(const source of item.sources){
        if(source.kind==="web" && source.url?.startsWith("https://")){
          const a=link(evidence,source.url,source.url);
          a.target="_blank";a.rel="noreferrer";
        }
        node(evidence,"small",[source.speaker,when(source.at)].filter(Boolean).join(" · "));
        node(evidence,"blockquote",source.quote);
      }
    }
    if(item.previous?.length) details(block,"Earlier versions",item.previous.map(v=>when(v.at)+"\n"+v.text).join("\n\n"));
    button(block,"Remove",async()=>{
      if(confirm("Remove this entry and related insights based on the same evidence?")) await api("/intelligence/remove",{id:item.id});
    });
  }
}
// Deferred scripts have all run by DOMContentLoaded. This script always starts before that event.
const ready=["loading","interactive"].includes(document.readyState)
  ? new Promise(resolve=>addEventListener("DOMContentLoaded",resolve,{once:true}))
  : Promise.resolve();
const provided=async name=>{
  if(!globalThis[name]) await ready;
  return globalThis[name];
};
// Scripts of their own draw these tabs. The root is no longer connected once the owner has opened another tab.
// `tools` is the place beside the heading for what can be done on the whole tab.
async function goals(root,tab,tools){
  const render=await provided("zorroGoals");
  if(!render) throw Error("Goals could not be loaded. Reload the page to try again.");
  if(root.isConnected) await render(root,tools);
}
async function stream(root,tab,tools){
  // Without its script, the feed is still readable as a plain list.
  const render=(await provided("zorroStream"))??insights;
  if(root.isConnected) await render(root,tab,tools);
}
const delegated={goals,feed:stream,ideas:stream};
const kinds={calendar_create:"Create calendar events",reminder_create:"Create reminders",email_draft:"Save email drafts",email_send:"Send email",browser_open:"Open web pages",app_open:"Open apps"};
const kindName=kind=>kinds[kind]??kind.replaceAll("_"," ");
const connectorName=connector=>connector==="local"?"This computer":connector;
const statuses={approved:"Approved, waiting to start",running:"Running",succeeded:"Done",failed:"Failed",uncertain:"Unconfirmed, check the destination",denied:"Declined",expired:"Expired",blocked:"Refused by your rules"};
const fieldNames={to:"To",subject:"Subject",body:"Message",calendar:"Calendar",list:"List",title:"Title",start:"Starts",end:"Ends",due:"Due",notes:"Notes",url:"Address",app:"App"};
const remaining=t=>{
  const minutes=Math.max(0,Math.round((t-Date.now())/60000));
  const [count,unit]=minutes<60?[minutes,"minute"]:minutes<2880?[Math.round(minutes/60),"hour"]:[Math.round(minutes/1440),"day"];
  return "in "+count+" "+unit+(count===1?"":"s");
};
function payload(par,a){
  const list=node(par,"dl");
  const row=(name,value)=>{node(list,"dt",name);node(list,"dd",value)};
  for(const [key,value] of Object.entries(a.args)) row(fieldNames[key]??key,["start","end","due"].includes(key)?when(value):value);
  row("Through",connectorName(a.connector));
}
// The reason is the model's claim. The quoted message comes from the stored conversation.
function reason(par,a){
  if(a.why) node(par,"p","Zorro's reason: "+a.why);
  const from=a.origin;
  if(!from) return;
  node(par,"small",(from.attended?"From your request":"Unattended work · "+from.source)+(from.at?" · "+when(from.at):"")).className=from.attended?"":"warn";
  if(from.text) node(par,"blockquote",from.text);
}
function record(par,a){
  const block=card(par,a.summary,(statuses[a.status]??a.status)+" · "+when(a.updatedAt),a.error||a.result);
  const more=node(block,"details");
  node(more,"summary","Details and evidence");
  reason(more,a);
  payload(more,a);
  if(a.events?.length) node(more,"p",a.events.map(e=>when(e.at)+" · "+e.what).join("\n"));
  node(more,"small","Action "+a.id);
}
function request(par,title,r){
  const block=card(par,title,"Asked "+when(r.createdAt)+(r.expiresAt?" · expires "+remaining(r.expiresAt):""));
  block.id="action-"+r.id;
  return block;
}
function proposal(root,a,pending,capabilities){
  const block=request(root,a.summary,a);
  reason(block,a);
  payload(block,a);
  const capability=capabilities.find(c=>c.kind===a.kind);
  const available=capability?.available && capability.connector===a.connector;
  if(!available) node(block,"p","This connector is unavailable or changed. You can decline this request.").className="warn";
  const decide=(decision,options={})=>api("/actions/decide",{id:a.id,decision,...options});
  if(available) button(block,"Approve once",()=>decide("approve"),true);
  const repeatable=available && capability.standing;
  if(repeatable && a.origin){
    const same=pending.filter(b=>b.kind===a.kind && b.scope===a.scope && b.connector===a.connector && b.origin?.task===a.origin.task).length;
    button(block,same>1?"Allow all "+same+" for this task":"Allow for this task",()=>
      confirm("Allow this and further requests to "+kindName(a.kind).toLowerCase()+" for "+a.scope+" while Zorro works on this task? The permission ends after 12 hours.") && decide("approve",{task:true}));
  }
  button(block,"Deny",()=>decide("deny"));
  if(repeatable){
    const always=node(block,"details");
    node(always,"summary","Always allow for "+a.scope);
    const days=choice(always,"For how long",[["7","7 days"],["30","30 days"],["90","90 days"],["","Until I revoke it"]],"30");
    const unattended=check(always,"Also when I did not start the work, such as scheduled jobs");
    button(always,"Approve and always allow",()=>decide("approve",{standing:true,days:days.value?Number(days.value):null,unattended:unattended.checked}));
  }else if(available) node(block,"small","This kind of action needs your approval every time.");
}
// Requests to connected apps are decided on their own page, which shows exactly what would be sent.
function appRequest(root,r){
  const block=request(root,r.name,r);
  node(block,"p",r.slug+" · "+r.toolkit+(r.account?" · account "+r.account:""));
  link(block,"Review and decide →",r.href);
}
async function actions(root){
  // Either plugin can be off without hiding what waits in the other.
  const [own,apps]=await Promise.all([optional("/actions"),optional("/connections/requests")]);
  if(!own && !apps) throw Error(disabled);
  const {actions=[],settled=0,capabilities=[]}=own??{};
  const {requests=[]}=apps??{};
  const pending=actions.filter(a=>a.status==="pending");
  const waiting=[...pending,...requests].sort((a,b)=>b.createdAt-a.createdAt);
  if(!waiting.length) card(root,"No approvals waiting");
  for(const r of waiting) r.href ? appRequest(root,r) : proposal(root,r,pending,capabilities);
  if(actions.some(a=>["approved","running"].includes(a.status))){
    const version=revision;
    // Never move the page while the owner reads details or is about to press a button.
    const refresh=()=>{
      if(version!==revision)return;
      const section=$("section");
      if(document.hidden || section.querySelector("details[open]") || section.contains(document.activeElement)) setTimeout(refresh,2000);
      else load();
    };
    setTimeout(refresh,2000);
  }
  if(!own) return;
  node(root,"h2","History");
  const past=node(root,"div");
  const finished=actions.filter(a=>a.status!=="pending").sort((a,b)=>b.updatedAt-a.updatedAt);
  if(!finished.length) node(past,"p","Nothing has run yet.");
  for(const a of finished) record(past,a);
  let offset=finished.filter(a=>!["approved","running"].includes(a.status)).length;
  if(settled>offset){
    const more=node(root,"button","Show older");
    more.type="button";
    more.onclick=async()=>{
      more.disabled=true;
      try{
        const page=await api("/actions/history?offset="+offset);
        for(const a of page.actions) record(past,a);
        offset+=page.actions.length;
        if(offset>=page.total || !page.actions.length) more.remove();
      }catch(e){$("#status").textContent=e.message}
      more.disabled=false;
    };
  }
}
async function permissions(root){
  const {permissions,capabilities,settings,changes}=await api("/actions");
  if(!capabilities.length) card(root,"No device actions are on",null,"Zorro cannot use apps on your computer until you list them in the configuration. Every change in a connected app, such as Gmail, asks for your approval.");
  for(const connector of new Set(capabilities.map(c=>c.connector))){
    const block=card(root,connectorName(connector),"Connector","These rules cover every destination on this connector. “Never” also overrides the permissions below.");
    for(const c of capabilities.filter(c=>c.connector===connector)){
      const rule=node(block,"div");
      rule.className="rule";
      node(rule,"h3",kindName(c.kind));
      node(rule,"small",c.description+(c.available?"":" Not available right now.")+(c.standing?"":" Needs your approval every time."));
      const modes=[...(c.standing?[["allow","Allow without asking"]]:[]),["ask","Ask me"],["deny","Never"]];
      const pair=node(rule,"div");
      pair.className="pair";
      const own=choice(pair,"When you ask for it",modes,c.attended);
      const alone=choice(pair,"In unattended work",modes,c.unattended);
      for(const select of [own,alone]){
        select.setAttribute("aria-label",kindName(c.kind)+", "+select.parentElement.firstChild.textContent.toLowerCase());
        select.onchange=()=>perform(select,async()=>{
          const undo=()=>{own.value=c.attended;alone.value=c.unattended};
          if(select.value==="allow" && !confirm(kindName(c.kind)+" without asking, for every destination on this connector"+(select===alone?", even in work you did not start":"")+"?")){undo();return false}
          // Unattended work cannot be looser than your own requests.
          const order=["allow","ask","deny"];
          if(order.indexOf(alone.value)<order.indexOf(own.value)) select===own?alone.value=own.value:own.value=alone.value;
          try{await api("/actions/rule",{kind:c.kind,connector,attended:own.value,unattended:alone.value})}
          catch(e){undo();throw e}
        });
      }
    }
  }
  const describe=p=>[kindName(p.kind),connectorName(p.connector),p.task?"one task only":"",p.unattended?"also unattended":""].filter(Boolean).join(" · ");
  const usage=p=>"Granted "+when(p.createdAt)+"\n"+(p.expiresAt?"Ends "+when(p.expiresAt):"No end date")+"\n"+(p.uses?"Used "+p.uses+(p.uses===1?" time":" times")+", last "+when(p.lastUsedAt):"Not used yet");
  node(root,"h2","Permissions you granted");
  const active=permissions.filter(p=>p.active);
  if(!active.length) node(root,"p","None. You can grant one when you approve a request.");
  for(const p of active) button(card(root,p.scope,describe(p),usage(p)),"Revoke",()=>api("/actions/revoke",{id:p.id}));
  const ended=permissions.filter(p=>!p.active);
  if(ended.length) details(root,"Ended permissions · "+ended.length,ended.map(p=>p.scope+" · "+describe(p)+" · "+(p.revokedAt?"revoked "+when(p.revokedAt):"expired "+when(p.expiresAt))).join("\n"));
  editor(root,"Waiting requests",[["pendingHours","Hours before an unanswered request expires (1 to 168)","number",settings.pendingHours,true]],data=>api("/actions/settings",data));
  if(changes.length) details(root,"Changes to permissions",changes.map(c=>when(c.at)+" · "+c.text).join("\n"));
}
const watchStatuses={active:"Watching",complete:"Finished",cancelled:"Cancelled",expired:"Expired"};
async function watches(root){
  const {watches}=await api("/api/watches");
  editor(root,"Watch a page",[["title","Name","text","",true],["url","Public URL","url","",true],["minutes","Minutes between checks","number",60,true],["contains","Optional phrase to watch for"],["once","Stop after the first match","checkbox"]],data=>{
    if(!data.contains) delete data.contains;
    return api("/api/watches",data);
  });
  for(const w of watches){
    const block=card(root,w.title,watchStatuses[w.status]??w.status,w.url);
    node(block,"p",w.lastError || (w.status==="active" ? "Next check · "+when(w.nextAt) : w.checkedAt ? "Last check · "+when(w.checkedAt) : "Never checked"));
    if(w.contains)node(block,"p","Watching for “"+w.contains+"”");
    if(w.status==="active") button(block,"Cancel watch",()=>api("/api/watches/cancel",{id:w.id}));
  }
}
async function settings(root){
  link(card(root,"Permissions",null,"What Zorro may do on its own, for how long, and what it must ask about."),"Review permissions →","#permissions");
  const initiative=await api("/api/initiative").catch(()=>null);
  if(!initiative?.settings) card(root,"Proactive messages",null,"These settings are unavailable. The proactive plugin may be off.");
  else proactive(root,initiative);
  await alerts(root);
}
function proactive(root,{settings:s,timezone,today,paces}){
  const intro=(form,controls)=>{
    if(today) node(form,"p",`Today in ${timezone} · ${today.sent} of ${s.dailyLimit} messages · ${today.reviews} of ${s.modelDailyLimit} private reviews`);
    if(!paces) return;
    node(form,"small","Try a pace, then save to apply it. Quiet hours, pause and preferences stay as you set them.");
    const choices=node(form,"div");
    const status=node(form,"small");
    status.setAttribute("role","status");
    for(const [name,values] of [["Active",paces.active],["Light",paces.light]]){
      const pick=node(choices,"button",name+" · up to "+values.dailyLimit+" messages");
      pick.type="button";
      pick.onclick=()=>{
        for(const c of controls) if(Object.hasOwn(values,c.name)) {
          const v=values[c.name];
          c.value=Array.isArray(v)?v.join(", "):String(v);
        }
        status.textContent=name+" pace loaded. Review the times and limits below, then save.";
      };
    }
  };
  editor(root,"Proactive messages",[
    ["enabled","Allow proactive reviews","checkbox",s.enabled],
    ["afterChat","Review after a conversation","checkbox",s.afterChat],
    ["quietAfterMinutes","Minutes of quiet before that review","number",s.quietAfterMinutes],
    ["reviewTimes","Review times (24-hour local time, separated by commas)","text",s.reviewTimes.join(", ")],
    ["quietStart","Quiet hours start","time",s.quietStart],["quietEnd","Quiet hours end","time",s.quietEnd],
    ["dailyLimit","Most messages per day","number",s.dailyLimit],["modelDailyLimit","Most model reviews per day","number",s.modelDailyLimit],
    ["spacingMinutes","Fewest minutes between messages","number",s.spacingMinutes],
    ["sourceDailyLimit","Most messages from one source per day","number",s.sourceDailyLimit],
    ["sourceCooldownMinutes","Minutes between messages from one source, before feedback adjustments","number",s.sourceCooldownMinutes],
    ["preferences","What should Zorro look for?","textarea",s.preferences]
  ], data=>{
    if(data.reviewTimes!==undefined) data.reviewTimes=data.reviewTimes.split(",").map(v=>v.trim()).filter(Boolean);
    if(Object.keys(data).length) return api("/api/initiative/settings",data);
  },{intro,changesOnly:true});
  const paused=s.pausedUntil>Date.now();
  const pause=card(root,"Pause proactive messages",paused?"Paused until "+when(s.pausedUntil):"Not paused","Reminders and watches you asked for still reach you.");
  button(pause,"Pause for a day",()=>api("/api/initiative/settings",{pausedUntil:Date.now()+86400000}));
  if(paused) button(pause,"Resume",()=>api("/api/initiative/settings",{pausedUntil:null}));
}
async function alerts(root){
  const notify=await api("/notify").catch(()=>null);
  if(notify?.configured) {
    const block=card(root,"Phone alerts for new messages",notify.enabled?"On":"Off",notify.lastError);
    node(block,"small","Alerts for waiting approvals have their own switch in Channels.");
    button(block,notify.enabled?"Turn off":"Turn on",()=>api("/notify",{enabled:!notify.enabled}));
  } else card(root,"Phone alerts",null,"Configure the notify plugin with your ntfy topic to enable phone alerts.");
  if(location.protocol==="https:"){
    const logout=node(root,"form");
    logout.action="/logout";
    logout.method="post";
    node(logout,"button","Sign out").type="submit";
  }
}
const workflowNames={nightly:"Nightly review",study:"Goal study"};
async function activity(root){
  // One source that is off or failing does not hide the others.
  const [intelligence,initiative,specialists]=await Promise.all(["/intelligence","/api/initiative","/specialists"].map(path=>api(path).catch(()=>null)));
  for(const w of intelligence?.workflows??[]) card(root,workflowNames[w.name]??w.name,w.nextAt?"Next run · "+when(w.nextAt):"Not run yet",w.lastError || (w.lastRunAt && "Last run · "+when(w.lastRunAt)));
  for(const d of initiative?.pending??[]) card(root,d.title,"Pending · "+d.source,d.detail);
  for(const d of initiative?.decisions.slice(0,30)??[]) card(root,d.source,when(d.at),d.result);
  for(const s of specialists?.items??[]) details(root,s.role+" · "+s.status+" · "+s.task,s.result||"Working");
  if(!root.children.length) node(root,"p","No recent activity.");
}
// Each page comes from a plugin, which can be off. Offline says nothing about the page, so its link stays.
async function checkPage(a){
  try{
    const res=await fetch(a.getAttribute("href"));
    a.hidden=res.status===404;
    await res.body?.cancel();
  }catch{}
}
let revision=0;
let opened="";
// "#actions/<id>" opens the tab at one request. What follows a "?", as in "#goals?goal=<id>", is for the tab's own script.
async function load(){
  const stamp=++revision;
  const [name,target]=location.hash.slice(1).split("?")[0].split("/");
  // The library has a page of its own.
  if(name==="library"){location.replace("/files");return}
  const key=renamed[name]??name;
  const tab=Object.hasOwn(tabs,key)?key:"feed";
  const [title,intro]=tabs[tab];
  $("h1").textContent=title;
  $("#intro").textContent=intro;
  document.title=title+" · Zorro";
  for(const a of document.querySelectorAll("#tabs a")){
    if(a.hash==="#"+tab)a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  }
  const own=delegated[tab];
  $("main").className=own?"reading":"";
  $("section").replaceChildren();
  $("section").setAttribute("aria-busy","true");
  $("#status").textContent="Loading…";
  // New for every load, so a tab that answers late cannot put its buttons beside another heading.
  $("#tools").replaceChildren();
  const tools=node($("#tools"),"div");
  tools.className="tools";
  // A delegated tab keeps updating its root, so that is an element on the page. The others appear once complete.
  const root=own?node($("section"),"div"):document.createDocumentFragment();
  try{
    const render=own??({actions,permissions,watches,settings,activity})[tab]??insights;
    await render(root,tab,tools);
    if(stamp!==revision)return;
    if(!own) $("section").replaceChildren(root);
    $("section").setAttribute("aria-busy","false");
    $("#status").textContent="";
    const request=target && document.getElementById("action-"+target);
    if(request)request.classList.add("focus");
    if(target && opened!==location.hash){
      if(request)request.scrollIntoView({block:"center"});
      else $("#status").textContent="That request is no longer waiting. See the history below.";
    }
    opened=location.hash;
  }catch(e){
    if(stamp!==revision)return;
    $("#tools").replaceChildren();
    $("section").replaceChildren();
    $("section").setAttribute("aria-busy","false");
    $("#status").textContent=e.message;
    if(e.message===disabled)return;
    const again=node($("section"),"button","Try again");
    again.type="button";
    again.onclick=async()=>{
      await load();
      $("h1").focus();
    };
  }
}
// Every popup on the page is a `details.menu`, also those that the tabs' own scripts make. Only one is open.
function closeMenus(except){
  for(const menu of document.querySelectorAll("details.menu[open]")) if(menu!==except) menu.open=false;
}
const menuAround=target=>target?.closest?.("details.menu");
addEventListener("focusin",e=>closeMenus(menuAround(e.target)));
addEventListener("click",e=>{
  const menu=menuAround(e.target);
  closeMenus(menu);
  if(!menu?.open || !e.target.closest("a,button"))return;
  menu.open=false;
  // What was chosen is hidden now. After a link the heading of the new tab comes next.
  if(e.target.closest("a")) $("h1").focus();
  else menu.querySelector("summary").focus();
});
addEventListener("keydown",e=>{
  if(e.key!=="Escape")return;
  const menu=document.querySelector("details.menu[open]");
  if(!menu)return;
  menu.open=false;
  menu.querySelector("summary").focus();
});
for(const [key,[label]] of Object.entries(tabs)) link($("#tabs"),label,"#"+key);
for(const a of document.querySelectorAll("#links a")) checkPage(a);
addEventListener("hashchange",load);
load();
