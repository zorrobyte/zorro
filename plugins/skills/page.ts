import { createHash } from "node:crypto";

const SCRIPT = String.raw`
const $ = id => document.getElementById(id);
const el = (tag, text, attrs = {}) => Object.assign(document.createElement(tag), {textContent: text}, attrs);
let busy = false;
function button(label, fn) {
  const b = el("button", label, {type:"button"});
  b.onclick = async () => {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (err) { $("status").textContent = String(err.message || err); }
    finally { busy = false; }
  };
  return b;
}
async function update(body) {
  const res = await fetch("/skills/update", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || "Could not save.");
  await load();
}
function editor(title, body) {
  const box = el("div", "");
  const name = el("input", "", {value:title, maxLength:100});
  name.setAttribute("aria-label", "Skill title");
  const steps = el("textarea", "", {value:body, maxLength:4000, rows:5});
  steps.setAttribute("aria-label", "Procedure");
  box.append(el("label","Title"), name, el("label","Procedure"), steps);
  return {box, values:()=>({title:name.value, body:steps.value})};
}
function drawProposal(p) {
  const card = el("article","");
  card.append(el("h3",p.title), el("p",p.amendment ? "Proposed amendment · review evidence before approving." : "New suggested procedure · not yet active."));
  const edit = editor(p.title,p.body);
  const evidence = el("details","");
  evidence.append(el("summary","Review source quotes"));
  for (const source of p.quotes) evidence.append(el("blockquote",source.speaker + ": " + source.quote));
  card.append(edit.box,evidence);
  const accept = button("Approve procedure",()=>update({action:"approve",token:p.token,expected:p.expected,...edit.values()}));
  accept.disabled = p.blocked;
  if (p.blocked) card.append(el("p","Existing skill is locked or archived."));
  card.append(accept,button("Dismiss",()=>update({action:"dismiss",token:p.token,expected:p.expected})));
  return card;
}
function drawSkill(s) {
  const card = el("article","");
  card.append(el("h3",s.current.title),el("p",[s.archived?"Archived":"Active",s.pinned?"Pinned":"",s.locked?"Locked":"",s.current.evidence?"Learned and approved":"Owner-authored", "Version "+s.current.version].filter(Boolean).join(" · ")));
  const edit = editor(s.current.title,s.current.body);
  const mutate = (action,other={})=>update({action,id:s.id,expected:s.generation,...other});
  card.append(edit.box);
  const provenance=el("details","");
  provenance.append(el("summary","Provenance"));
  provenance.append(el("p",s.current.actor+" · "+new Date(s.current.at).toLocaleString()+" · digest "+s.current.digest.slice(0,12)));
  if(s.current.evidence) provenance.append(el("p","Review item "+s.current.evidence.item+" · source messages "+s.current.evidence.sources.join(", ")));
  card.append(provenance);
  const save = button("Save edit",()=>mutate("edit",edit.values())); save.disabled=s.locked;
  const archive = button(s.archived?"Restore":"Archive",()=>mutate(s.archived?"restore":"archive")); archive.disabled=s.locked || (!s.archived && s.pinned);
  const forget = button("Forget skill",()=>{if(confirm("Forget this skill and other skills sharing its evidence? The original chat and background notes remain.")) return mutate("forget");}); forget.disabled=s.locked;
  const download = el("a","Download SKILL.md",{href:"/skills/export?id="+encodeURIComponent(s.id)});
  card.append(save,button(s.pinned?"Unpin":"Pin",()=>mutate(s.pinned?"unpin":"pin")),button(s.locked?"Unlock":"Lock",()=>mutate(s.locked?"unlock":"lock")),archive,forget,download);
  const history=el("details","");
  history.append(el("summary","Earlier revisions ("+s.history.length+")"));
  for(const v of s.history){
    const row=el("section","");
    row.append(el("h4","Version "+v.version+" · "+v.actor),el("pre",v.title+"\n"+v.body));
    const rollback=button("Restore this revision",()=>mutate("rollback",{version:v.version}));rollback.disabled=s.locked;
    row.append(rollback);history.append(row);
  }
  card.append(history);
  return card;
}
async function load(){
  const res=await fetch("/skills/state");
  if(!res.ok) throw new Error("Could not load skills.");
  const state=await res.json();
  $("proposals").replaceChildren(...(state.proposals.length?state.proposals.map(drawProposal):[el("p","No new proposals.")]));
  $("registry").replaceChildren(...(state.skills.length?state.skills.map(drawSkill):[el("p","No approved skills yet.")]));
  $("status").textContent="Ready";
}
const newSkill=editor("","");
$("new-skill").append(newSkill.box,button("Create skill",()=>update({action:"create",...newSkill.values()}).then(()=>{newSkill.box.querySelector("input").value="";newSkill.box.querySelector("textarea").value="";})));
$("refresh").onclick=()=>load().catch(err=>$("status").textContent=err.message);
load().catch(err=>$("status").textContent=err.message);
`;
const digest = createHash("sha256").update(SCRIPT).digest("base64");
export const PAGE_POLICY = `default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
export const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Skills · Zorro</title>
<style>
:root{color-scheme:light dark;font:16px system-ui;--line:light-dark(#ddd6cd,#49433d);--go:light-dark(#a3381c,#f0785f)}body{margin:0;padding:20px;max-width:900px;margin-inline:auto}header{display:flex;align-items:center;gap:16px}h1{flex:1}a{color:var(--go)}article{border:1px solid var(--line);padding:16px;border-radius:14px;margin:12px 0}input,textarea{box-sizing:border-box;display:block;width:100%;padding:8px;margin:4px 0 10px;font:inherit;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}button,a{margin:5px 8px 5px 0}button{font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:8px;cursor:pointer}button:disabled{opacity:.5;cursor:default}blockquote,pre{white-space:pre-wrap;overflow-wrap:anywhere}details{padding:10px 0}section{margin-top:20px}
</style><header><a href="/">← Chat</a><h1>Skills</h1><button id="refresh">Refresh</button></header>
<p>Reusable procedures learned from background reviews. Review a proposal and its source evidence before activating it. A skill does not grant permissions or run code.</p><p id="status" role="status">Loading…</p>
<section><h2>Review suggested skills</h2><div id="proposals"></div></section><section><h2>Approved registry</h2><div id="registry"></div></section>
<section><h2>Create a procedure</h2><div id="new-skill"></div></section><script>${SCRIPT}</script></html>`;
