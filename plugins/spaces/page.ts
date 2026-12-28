/** The owner's page for Spaces and the page of a published snapshot. Each runs only its own script. */
import { createHash } from "node:crypto";
import { escapeHtml } from "../library/markdown.ts";
import { PLAYER } from "./viewer.ts";

const BASE_STYLE = `
  :root { color-scheme: dark; --bg: #0d0e10; --panel: #15161a; --soft: #22242a; --line: #2d3037; --fg: #ececef;
    --dim: #9b9ea8; --go: #2f6feb; --link: #7aa7ff; --bad: #ff8a80; }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0; height: 100dvh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
    font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--link); text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  header a { display: inline-flex; align-items: center; min-height: 44px; }
  h1 { font-size: 18px; margin: 0; flex: 1; min-width: 0; overflow-wrap: anywhere; }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
  .dim { color: var(--dim); font-size: 13px; }
  .stage { flex: 1 0 auto; min-height: 50vh; display: flex; }
  iframe { flex: 1; width: 100%; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
`;
const STYLE = `${BASE_STYLE}
  h2 { font-size: 20px; line-height: 1.25; margin: 0; overflow-wrap: anywhere; }
  button, .button { display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 14px;
    font-weight: 600; color: var(--fg); background: var(--soft); border: 0; border-radius: 12px; padding: 0 14px;
    min-height: 44px; cursor: pointer; }
  button:hover, .button:hover { filter: brightness(1.2); }
  button.main { color: #fff; background: var(--go); } button.bad { color: var(--bad); }
  button:disabled { opacity: .5; cursor: default; }
  button[aria-pressed=true] { outline: 2px solid var(--go); outline-offset: -2px; }
  input, select, textarea { width: 100%; font: inherit; color: inherit; background: var(--panel);
    border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; min-height: 44px; }
  main { flex: 1; min-height: 0; display: grid; grid-template-columns: 300px 1fr; }
  #side { display: flex; flex-direction: column; min-height: 0; background: var(--panel);
    border-right: 1px solid var(--line); }
  #filters { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 12px; }
  #list { list-style: none; margin: 0; padding: 0 8px 16px; overflow-y: auto; flex: 1; }
  #list .open { width: 100%; display: flex; gap: 12px; justify-content: start; text-align: left; background: none;
    font-weight: 400; padding: 8px 12px; }
  #list .open:hover, #list .open[aria-current=true] { background: var(--soft); filter: none; }
  #list .icon { font-size: 22px; } #list strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
  #list .gone { padding: 10px 12px; border-bottom: 1px solid var(--line); }
  #none { padding: 8px 20px; color: var(--dim); }
  #pane { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  #empty { margin: auto; padding: 24px; text-align: center; color: var(--dim); max-width: 440px; }
  #detail, #editor { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 16px; margin: 0;
    overflow-y: auto; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; } .row select { width: auto; max-width: 100%; }
  .links { border: 1px solid var(--line); border-radius: 14px; padding: 10px 14px; background: var(--panel); }
  .links p { margin: 0; flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
  #names { display: grid; grid-template-columns: 84px 1fr; gap: 8px; } #iconField { text-align: center; }
  #editor textarea { flex: 1; min-height: 240px; resize: none; font: 14px/1.5 ui-monospace, monospace; tab-size: 2; }
  #hint { margin: 0; }
  #note { min-height: 21px; margin: 0; padding: 4px 16px calc(8px + env(safe-area-inset-bottom)); font-size: 14px;
    color: var(--dim); } #note.bad { color: var(--bad); }
  dialog { width: min(420px, calc(100vw - 32px)); color: var(--fg); background: var(--panel);
    border: 1px solid var(--line); border-radius: 18px; padding: 20px; } dialog::backdrop { background: rgb(0 0 0 / .6); }
  dialog p { margin: 0 0 16px; overflow-wrap: anywhere; } dialog .row { justify-content: flex-end; margin-top: 16px; }
  #review { width: min(960px, calc(100vw - 32px)); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  #back { display: none; }
  @media (max-width: 760px) {
    main { display: block; } #side, #pane { height: 100%; } #side { border: 0; } #pane { display: none; }
    body.reading #side { display: none; } body.reading #pane { display: flex; } #back { display: inline-flex; }
  }
`;

// The scripts are plain template strings: a backslash, a backtick or a dollar sign before a brace in them needs escaping.
const SCRIPT = `${PLAYER}
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const HINTS = {
    html: "The page’s body. It runs without network, so put pictures in as SVG or data: addresses.",
    css: "Styles for the page.",
    js: "Runs after the HTML. zorro.state is what was saved last; await zorro.save(value) saves any JSON value.",
  };
  const FILES = Object.keys(HINTS);
  let items, trash = [], current, versions = [], opened, editing, dirty = false, ticket = 0, inTrash = false;
  let publicLinks = false, side = {};

  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const who = (by) => by === "zorro" ? "Zorro" : "you";
  const link = (kind, id, version) =>
    "/spaces/" + kind + "?id=" + encodeURIComponent(id) + (version ? "&version=" + version : "");
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };

  async function call(path, body) {
    let response;
    try {
      response = await fetch(path, body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    const answer = await response.json().catch(() => ({}));
    if (response.ok) return answer;
    throw Object.assign(new Error(answer.error || "Something went wrong."), { code: response.status });
  }
  // One action at a time, with its button off while it runs.
  const run = (task) => async (event) => {
    event?.preventDefault?.();
    const button = event?.submitter ?? event?.currentTarget;
    const lock = button instanceof HTMLButtonElement ? button : undefined;
    if (lock) lock.disabled = true;
    try { await task(event); } catch (error) { note(error.message, true); }
    if (lock) lock.disabled = false;
  };

  // Resolves to the entered text, or true when nothing was asked for; undefined when cancelled. With options, the text
  // is the value of the chosen one.
  function ask(message, action, value, options) {
    const box = $("ask"), field = $(options ? "askPick" : "askText");
    $("askMessage").textContent = message;
    $("askOk").textContent = action;
    $("askText").hidden = value === undefined || !!options;
    $("askPick").hidden = !options;
    if (options) field.replaceChildren(...options);
    field.value = value ?? "";
    box.returnValue = "";
    return new Promise((done) => {
      box.onclose = () => done(box.returnValue !== "ok" ? undefined : value === undefined ? true : field.value);
      box.showModal();
      if (options) field.focus();
      else if (value !== undefined) field.select();
    });
  }
  $("askForm").onsubmit = (event) => { event.preventDefault(); $("ask").close("ok"); };
  $("askCancel").onclick = () => $("ask").close("");

  function panel(which) {
    for (const id of ["empty", "detail", "editor"]) $(id).hidden = id !== which;
    document.body.classList.toggle("reading", which !== "empty");
    if (which !== "detail") {
      stopPlaying();
      $("stage").replaceChildren();
    }
  }
  async function leave() {
    if (dirty && !(await ask("Discard your unsaved changes?", "Discard"))) return false;
    dirty = false;
    return true;
  }

  // ---- The list ----

  const facts = (item, about) => el("span", {},
    el("strong", { textContent: item.title }), el("span", { className: "dim", textContent: about }));
  function openRow(item) {
    const about = [item.pinned ? "Pinned" : "", item.published ? "Published" : "",
      item.publicLink?.url ? "Public" : "", when(item.updatedAt)];
    const button = el("button", { type: "button", className: "open",
      onclick: run(async () => { if (await leave()) await show(item.id); }) },
      el("span", { className: "icon", textContent: item.icon }), facts(item, about.filter(Boolean).join(" · ")));
    if (item.id === current?.id) button.setAttribute("aria-current", "true");
    return el("li", {}, button);
  }
  function trashRow(item) {
    const restore = el("button", { type: "button", textContent: "Restore", onclick: run(async () => {
      if (!(await leave())) return;
      await call("/spaces/recover", { id: item.id });
      inTrash = false;
      await refresh();
      await show(item.id);
      note("Restored.");
    }) });
    const purge = el("button", { type: "button", className: "bad", textContent: "Delete forever", onclick: run(async () => {
      if (!(await ask("Delete “" + item.title + "” forever? This can’t be undone.", "Delete forever"))) return;
      await call("/spaces/purge", { id: item.id });
      await refresh();
      note("Deleted forever.");
    }) });
    restore.setAttribute("aria-label", "Restore " + item.title);
    purge.setAttribute("aria-label", "Delete " + item.title + " forever");
    return el("li", { className: "gone" }, facts(item, "Deleted " + when(item.deletedAt)),
      el("div", { className: "row" }, restore, purge));
  }
  function drawList() {
    if (!items) return;
    const query = $("find").value.trim().toLowerCase(), all = inTrash ? trash : items;
    const found = all.filter((item) => item.title.toLowerCase().includes(query));
    const focused = $("list").contains(document.activeElement);
    $("list").replaceChildren(...found.map(inTrash ? trashRow : openRow));
    if (focused) $("list").querySelector("[aria-current]")?.focus();
    $("bin").setAttribute("aria-pressed", String(inTrash));
    $("bin").textContent = "Trash" + (trash.length ? " (" + trash.length + ")" : "");
    $("none").hidden = found.length > 0;
    $("none").textContent = all.length ? "Nothing matches." : inTrash ? "The trash is empty." : "No Spaces yet.";
  }
  async function refresh() {
    const next = await call("/spaces/items");
    const same = items && JSON.stringify([next.items, next.trash]) === JSON.stringify([items, trash]);
    [items, trash] = [next.items, next.trash];
    // Redrawing an unchanged list could swallow the click that brought the window back.
    if (!same) drawList();
    // Someone else changed what is open. Loading it at once could lose what is being typed into it.
    const latest = current && items.find((item) => item.id === current.id);
    $("reload").hidden = !latest || !opened ||
      (latest.version === current.version && latest.stateRevision === opened.stateRevision);
  }
  $("find").oninput = drawList;
  $("bin").onclick = () => { inTrash = !inTrash; drawList(); };

  // ---- One Space ----

  function drawDetail() {
    const { published } = current, shown = versions.find((entry) => entry.version === opened.version);
    $("title").textContent = current.icon + " " + current.title;
    $("meta").textContent = "Version " + shown.version + " · saved by " + who(shown.by) + " " + when(shown.at);
    $("versions").replaceChildren(...versions.map((entry) => el("option", {
      value: entry.version,
      textContent: "Version " + entry.version + (entry.version === current.version ? " (latest)" : "") + " · " +
        when(entry.at) + " · " + who(entry.by),
    })));
    $("versions").value = shown.version;
    const old = shown.version !== current.version;
    $("revert").hidden = !old;
    $("edit").hidden = $("publishing").hidden = old;
    $("pin").textContent = current.pinned ? "Unpin" : "Pin";
    $("download").href = link("download", current.id, shown.version);
    $("published").textContent = !published
      ? "This is a draft. Publishing freezes a copy behind a link that works only for people signed in to Zorro."
      : published.current ? "The link shows this version, published " + when(published.at) + "."
      : "The link still shows the copy from " + when(published.at) + ", without your later changes.";
    $("publish").textContent = published ? "Update snapshot" : "Publish snapshot";
    $("publish").hidden = !!published?.current;
    for (const id of ["visit", "copy", "revoke"]) $(id).hidden = !published;
    if (published) $("visit").href = published.url;
    drawPublic(old);
  }
  function drawPublic(old) {
    const shared = current.publicLink;
    $("public").hidden = old || !(publicLinks || shared);
    $("publicNote").textContent = !shared
      ? "There is no public page. One shows a fixed copy to anyone who has its link, without scripts or saved data."
      : !shared.url ? "Public links are switched off. This one would work again if they were switched on."
      : shared.current ? "Public: anyone with the link sees this version, approved " + when(shared.at) + "."
      : "Public: anyone with the link sees version " + shared.version + ", without your later changes.";
    $("publicReview").textContent = shared ? "Review update" : "Make a public page";
    $("publicReview").hidden = !publicLinks || !!shared?.current;
    for (const id of ["publicVisit", "publicCopy", "publicRotate"]) $(id).hidden = !shared?.url;
    $("publicRevoke").hidden = !shared;
    if (shared?.url) $("publicVisit").href = shared.url;
  }
  async function show(id, version) {
    const mine = ++ticket;
    let detail, space, chat;
    try {
      [detail, space, chat] = await Promise.all([call(link("item", id)), call(link("open", id, version)),
        // The Space also opens without it.
        call(link("chat", id)).catch(() => ({}))]);
    } catch (error) {
      if (mine === ticket && error.code === 404) { close(); await refresh(); }
      throw error;
    }
    if (mine !== ticket) return;
    [current, versions, opened, publicLinks] = [detail.item, detail.versions, space, detail.publicLinks];
    history.replaceState(null, "", "/spaces?id=" + encodeURIComponent(id));
    note("");
    $("reload").hidden = true;
    drawDetail();
    drawChat(id, chat);
    drawList();
    panel("detail");
    const latest = space.version === detail.item.version;
    play($("stage"), current.title, space, latest && (async (state) => {
      const { item } = await call("/spaces/state", { id, state, base: space.stateRevision });
      space.stateRevision = item.stateRevision;
      if (opened !== space) return;
      current = item;
      drawDetail();
      note("Saved.");
    }));
  }
  function close() {
    ticket++;
    current = opened = editing = undefined;
    history.replaceState(null, "", "/spaces");
    drawList();
    panel("empty");
  }
  /** Changes the open Space and shows the result, without starting it again. */
  async function change(path, body, done) {
    const { item } = await call(path, { id: current.id, ...body });
    if (current?.id === item.id) {
      current = item;
      drawDetail();
    }
    await refresh();
    note(done);
  }
  $("versions").onchange = run(() => show(current.id, Number($("versions").value)));
  $("reload").onclick = run(() => show(current.id));
  $("revert").onclick = run(async () => {
    const { id } = current, { version } = opened;
    await call("/spaces/restore", { id, version });
    await refresh();
    await show(id);
    note("Restored version " + version + " as the latest.");
  });
  $("rename").onclick = run(async () => {
    const title = await ask("Rename this Space", "Rename", current.title);
    if (title !== undefined) await change("/spaces/update", { title }, "Renamed.");
  });
  $("icon").onclick = run(async () => {
    const icon = await ask("Choose one emoji as the icon", "Save", current.icon);
    if (icon !== undefined) await change("/spaces/update", { icon }, "Icon changed.");
  });
  $("pin").onclick = run(() =>
    change("/spaces/update", { pinned: !current.pinned }, current.pinned ? "Unpinned." : "Pinned."));
  $("discuss").onclick = run(async () => {
    const { id, title } = current;
    const text = "Change my Space “" + title + "” (id " + id + "): ";
    if (window.zorroDraft) return window.zorroDraft(text);
    // It waits in the Space's side chat, or else in the main one.
    const { chat } = await loadChat(id).catch(() => ({}));
    if (current?.id !== id) return;
    sessionStorage.setItem("zorro:draft", text);
    location.assign(chat && !chat.archived ? chatLink(chat.id) : "/");
  });

  // ---- Its side chat ----

  const chatLink = (id) => "/#thread/" + encodeURIComponent(id);
  /** Shows what the server said about the side chat of a Space, unless another one is open by now. */
  function drawChat(id, answer) {
    if (current?.id !== id) return answer;
    side = answer;
    const { available, chat, ended } = side;
    $("chat").hidden = !available;
    $("chatNote").textContent = chat ? "Side chat: " + chat.title + (chat.archived ? " (archived)" : "")
      : ended ? "The side chat of this Space was deleted." : "This Space has no side chat yet.";
    $("chatOpen").textContent = !chat ? "Start side chat" : chat.archived ? "Open archived chat" : "Open side chat";
    $("chatChoose").textContent = chat ? "Switch" : "Choose a chat";
    $("chatUnlink").hidden = !chat;
    return answer;
  }
  const loadChat = async (id) => drawChat(id, await call(link("chat", id)));
  async function setChat(id, chat, base, archived) {
    try {
      drawChat(id, await call("/spaces/chat", { id, chat, base, archived }));
    } catch (error) {
      await loadChat(id).catch(() => {});
      throw error;
    }
  }
  $("chatOpen").onclick = run(async () => {
    const { id, title } = current, before = side.chat;
    let { chat } = await loadChat(id);
    if (before && !chat) throw new Error("That side chat is no longer linked. Start or choose another one.");
    if (!chat) {
      // With a name, “New chat” does not take it for a blank one to use again.
      chat = await call("/threads", { title });
      try {
        await setChat(id, chat.id, null);
      } catch (error) {
        // Refused for sure, so the empty chat that was made just now is of no use. Otherwise it may be linked already.
        if (error.code >= 400 && error.code < 500)
          await call("/threads/update", { id: chat.id, deleted: true }).catch(() => {});
        throw error;
      }
    }
    if (current?.id === id) location.assign(chatLink(chat.id));
  });
  $("chatChoose").onclick = run(async () => {
    const { id, title } = current, base = side.chat?.id ?? null;
    const { threads } = await call("/threads");
    // Chats without a name or message are the ones “New chat” uses again.
    const found = threads
      .filter((chat) => chat.id !== "main" && !chat.channel && (chat.title || chat.last || chat.id === base))
      .sort((a, b) => Number(a.archived) - Number(b.archived));
    if (current?.id !== id) return;
    if (!found.length) return note("There are no side chats to choose from yet.");
    const options = found.map((chat) => el("option", { value: chat.id,
      textContent: (chat.title || "Side chat") + (chat.archived ? " (archived)" : "") }));
    const picked = await ask("Choose the side chat of “" + title + "”", "Choose", base ?? found[0].id, options);
    if (picked === undefined || picked === base) return;
    await setChat(id, picked, base, found.find((chat) => chat.id === picked)?.archived);
    note("Side chat chosen.");
  });
  $("chatUnlink").onclick = run(async () => {
    await setChat(current.id, null, side.chat.id);
    note("Unlinked. The chat itself stays.");
  });

  $("publish").onclick = run(async () => {
    const again = !!current.published;
    if (!(await ask(again
      ? "Update the snapshot? Its link then shows the Space as it is now, with the data saved in it."
      : "Publish a snapshot? It includes the data saved in this Space, so check it for anything private. Later changes stay out until you update it.",
      again ? "Update" : "Publish"))) return;
    await change("/spaces/publish", { base: current.version }, again ? "Snapshot updated." : "Snapshot published.");
  });
  async function copyLink(url) {
    try {
      await navigator.clipboard.writeText(new URL(url, location.origin).href);
    } catch {
      throw new Error("This browser doesn’t allow copying here. Open the link and copy its address.");
    }
    note("Link copied.");
  }
  $("copy").onclick = run(() => copyLink(current.published.url));
  $("revoke").onclick = run(async () => {
    if (!(await ask("Revoke the link? It stops working for good. Publishing again makes a new one.", "Revoke"))) return;
    await change("/spaces/revoke", {}, "Link revoked.");
  });

  // ---- The public page ----

  // Resolves to whether the owner approved what the frame shows. The server shows nothing but the page with this digest.
  function review(id, digest) {
    const box = $("review"), frame = el("iframe", { title: "Preview of the public page" });
    frame.setAttribute("sandbox", "");
    frame.src = link("public/preview", id) + "&digest=" + digest;
    $("reviewStage").replaceChildren(frame);
    box.returnValue = "";
    return new Promise((done) => {
      box.onclose = () => {
        $("reviewStage").replaceChildren();
        done(box.returnValue === "ok");
      };
      box.showModal();
    });
  }
  $("reviewOk").onclick = () => $("review").close("ok");
  $("reviewCancel").onclick = () => $("review").close("");
  $("publicReview").onclick = run(async () => {
    const { id } = current;
    const { title, version, digest } = await call(link("public/draft", id));
    $("reviewTitle").textContent = "Make version " + version + " of “" + title + "” public?";
    if (!(await review(id, digest)) || current?.id !== id) return;
    await change("/spaces/public/publish", { approve: true, version, digest }, "The public page shows this version.");
  });
  $("publicCopy").onclick = run(() => copyLink(current.publicLink.url));
  $("publicRotate").onclick = run(async () => {
    const token = new URL(current.publicLink.url).searchParams.get("token");
    if (!(await ask("Replace the public link? The old one stops working for good. The page stays the same.", "Replace"))) return;
    await change("/spaces/public/rotate", { token }, "The public page has a new link.");
  });
  $("publicRevoke").onclick = run(async () => {
    if (!(await ask("End the public page? Its link stops working for good. Copies that people made remain.", "End"))) return;
    await change("/spaces/public/revoke", {}, "The public page has ended.");
  });
  $("delete").onclick = run(async () => {
    const { id, title } = current;
    if (!(await ask("Move “" + title + "” to the trash? Its links stop working. You can restore the Space for 30 days.", "Move to trash"))) return;
    await call("/spaces/delete", { id }).catch((error) => { if (error.code !== 404) throw error; });
    close();
    await refresh();
    note("Moved to the trash.");
  });

  // ---- Editor ----

  function choose(name) {
    for (const file of FILES) {
      $(file).hidden = file !== name;
      $("show-" + file).setAttribute("aria-pressed", String(file === name));
    }
    $("hint").textContent = HINTS[name];
  }
  for (const file of FILES) {
    $("show-" + file).onclick = () => { choose(file); $(file).focus(); };
    $(file).oninput = () => { dirty = true; };
  }
  $("name").oninput = $("iconField").oninput = () => { dirty = true; };
  function compose(draft) {
    editing = draft;
    dirty = false;
    $("heading").textContent = draft.id ? "Edit Space" : "New Space";
    $("name").value = draft.title;
    $("iconField").value = draft.icon;
    for (const file of FILES) $(file).value = draft[file];
    choose("html");
    note("");
    panel("editor");
    $(draft.id ? "html" : "name").focus();
  }
  $("new").onclick = run(async () => {
    if (await leave())
      compose({ title: "", icon: "✨", html: "", css: "", js: "", requestId: crypto.randomUUID() });
  });
  $("edit").onclick = run(async () => {
    const { id, title, icon } = current;
    const source = await call(link("source", id));
    if (current?.id === id) compose({ ...source, id, title, icon, base: source.version });
  });
  $("editor").onsubmit = run(async () => {
    const { id, base, requestId } = editing;
    if (!$("html").value.trim()) { choose("html"); throw new Error("Write some HTML first."); }
    note("Saving…");
    const { item } = await call("/spaces/save", {
      ...(id ? { id, base } : { requestId }), title: $("name").value, icon: $("iconField").value,
      ...Object.fromEntries(FILES.map((file) => [file, $(file).value])),
    });
    dirty = false;
    await refresh();
    await show(item.id);
    note("Saved.");
  });
  $("cancel").onclick = run(async () => {
    if (!(await leave())) return;
    if (editing?.id) await show(editing.id);
    else close();
  });
  $("back").onclick = run(async () => { if (await leave()) close(); });

  addEventListener("beforeunload", (event) => { if (dirty) event.preventDefault(); });
  addEventListener("focus", () => {
    refresh().catch(() => {});
    if (current) loadChat(current.id).catch(() => {});
  });
  run(async () => {
    await refresh();
    const id = new URL(location.href).searchParams.get("id");
    if (id) await show(id);
  })();
`;

export const pageHtml = (maxTitle: number) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Spaces · Zorro</title>
<style>${STYLE}</style>
<header>
  <a href="/">← Chat</a>
  <h1>Spaces</h1>
  <button id="new" type="button" class="main">New</button>
</header>
<main>
  <nav id="side" aria-label="Spaces">
    <div id="filters">
      <label><span class="sr">Search titles</span><input id="find" type="search" placeholder="Search Spaces"></label>
      <button id="bin" type="button" aria-pressed="false">Trash</button>
    </div>
    <p id="none" hidden></p>
    <ul id="list"></ul>
  </nav>
  <section id="pane" aria-label="Selected Space">
    <div id="empty">
      <p>Pick a Space, make one, or ask Zorro for a tracker, checklist, calculator or dashboard.</p>
    </div>
    <article id="detail" hidden>
      <div class="row"><button id="back" type="button">← Spaces</button></div>
      <h2 id="title"></h2>
      <div id="meta" class="dim"></div>
      <div class="row">
        <button id="discuss" type="button" class="main">Ask Zorro to change it</button>
        <button id="edit" type="button">Edit</button>
        <button id="rename" type="button">Rename</button>
        <button id="icon" type="button">Icon</button>
        <button id="pin" type="button">Pin</button>
        <a id="download" class="button" download>Download</a>
        <button id="delete" type="button" class="bad">Delete</button>
        <button id="reload" type="button" class="main" hidden>Changed elsewhere: reload</button>
      </div>
      <div id="stage" class="stage"></div>
      <div class="row">
        <label><span class="sr">Version history</span><select id="versions"></select></label>
        <button id="revert" type="button" class="main" hidden>Restore this version</button>
      </div>
      <div id="chat" class="row links" hidden>
        <p id="chatNote" class="dim"></p>
        <button id="chatOpen" type="button"></button>
        <button id="chatChoose" type="button"></button>
        <button id="chatUnlink" type="button" hidden>Unlink</button>
      </div>
      <div id="publishing" class="row links">
        <p id="published" class="dim"></p>
        <button id="publish" type="button"></button>
        <a id="visit" class="button" target="_blank" rel="noopener" hidden>Open snapshot</a>
        <button id="copy" type="button" hidden>Copy link</button>
        <button id="revoke" type="button" class="bad" hidden>Revoke</button>
      </div>
      <div id="public" class="row links" hidden>
        <p id="publicNote" class="dim"></p>
        <button id="publicReview" type="button"></button>
        <a id="publicVisit" class="button" target="_blank" rel="noopener noreferrer" hidden>Open public page</a>
        <button id="publicCopy" type="button" hidden>Copy public link</button>
        <button id="publicRotate" type="button" hidden>Replace link</button>
        <button id="publicRevoke" type="button" class="bad" hidden>End public page</button>
      </div>
    </article>
    <form id="editor" hidden>
      <h2 id="heading"></h2>
      <div id="names">
        <label><span class="sr">Icon</span><input id="iconField" maxlength="32" required></label>
        <label><span class="sr">Title</span><input id="name" maxlength="${maxTitle}" placeholder="Title" required></label>
      </div>
      <div class="row" role="group" aria-label="File">
        <button id="show-html" type="button">HTML</button>
        <button id="show-css" type="button">CSS</button>
        <button id="show-js" type="button">JavaScript</button>
      </div>
      <p id="hint" class="dim"></p>
      <textarea id="html" aria-label="HTML" spellcheck="false"></textarea>
      <textarea id="css" aria-label="CSS" spellcheck="false" hidden></textarea>
      <textarea id="js" aria-label="JavaScript" spellcheck="false" hidden></textarea>
      <div class="row">
        <button class="main">Save</button>
        <button id="cancel" type="button">Cancel</button>
      </div>
    </form>
  </section>
</main>
<p id="note" role="status"></p>
<dialog id="ask" aria-labelledby="askMessage">
  <form id="askForm">
    <p id="askMessage"></p>
    <input id="askText" aria-label="New value" maxlength="${maxTitle}">
    <select id="askPick" aria-label="Side chat" hidden></select>
    <div class="row">
      <button id="askCancel" type="button">Cancel</button>
      <button id="askOk" class="main"></button>
    </div>
  </form>
</dialog>
<dialog id="review" aria-labelledby="reviewTitle" aria-describedby="reviewCaution">
  <h2 id="reviewTitle"></h2>
  <p id="reviewCaution">Anyone who gets the link can see and copy this page without signing in, also text that styles
    hide. Check it for names, addresses and anything else that is private. Later changes stay out until you approve them.</p>
  <div id="reviewStage" class="stage"></div>
  <div class="row">
    <button id="reviewCancel" type="button" autofocus>Cancel</button>
    <button id="reviewOk" type="button" class="main">Make this version public</button>
  </div>
</dialog>
<script>${SCRIPT}</script>
</html>`;

const SHARED_SCRIPT = `${PLAYER}
  const stage = document.getElementById("stage");
  if (stage) (async () => {
    const token = new URL(location.href).searchParams.get("token");
    const response = await fetch("/spaces/shared/open?token=" + encodeURIComponent(token));
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    play(stage, document.title, answer);
  })().catch(() => { stage.textContent = "This snapshot could not be loaded. Reload the page to try again."; });
`;

/** The page behind a published link, or what is left of it once the link is revoked. */
export const sharedHtml = (snapshot?: { title: string; icon: string; at: number }) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(snapshot?.title ?? "Link not found")} · Zorro</title>
<style>${BASE_STYLE} .stage, .gone { margin: 12px; }</style>
<header>
  <h1>${snapshot ? escapeHtml(`${snapshot.icon} ${snapshot.title}`) : "Link not found"}</h1>
  <span class="dim">${snapshot ? `Snapshot from ${new Date(snapshot.at).toISOString().slice(0, 10)}` : ""}</span>
</header>
${snapshot ? '<div id="stage" class="stage"></div>' : '<p class="gone">This link no longer works.</p>'}
<script>${SHARED_SCRIPT}</script>
</html>`;

const policyFor = (script: string) =>
  [
    "default-src 'none'",
    `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    // Also what keeps a Space from navigating its frame to another site.
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
export const PAGE_POLICY = policyFor(SCRIPT);
export const SHARED_POLICY = policyFor(SHARED_SCRIPT);
