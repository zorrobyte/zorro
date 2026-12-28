/**
 * Everything around the conversation: the chat list, search, menus, approvals and messages on their way.
 * Runs after the script in page.html and uses its names: thread, items, marks, busy, text, post, get, say, visit,
 * setReply, latest, older, log, live, atLatest.
 */
(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const EMOJI = { "👍": "Thumbs up", "❤️": "Heart", "😂": "Laughing", "🎉": "Celebrate", "🤔": "Thinking", "👎": "Thumbs down" };
  const make = (tag, props = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
  };

  // ---- Welcome ----

  const prompts = ["Help me plan my day. ", "Remind me to ", "My goal is to "];
  document.querySelectorAll("#welcome button").forEach((button, index) => {
    button.type = "button";
    button.onclick = () => {
      if (!text.value) text.value = prompts[index];
      text.focus();
      text.dispatchEvent(new Event("input"));
    };
  });

  // ---- Approvals ----

  /** Whether approvals.js, which has run by now if the server has it, counts the requests of every plugin. */
  const counted = () => !!window.zorroApprovals?.served;
  function showCount(count) {
    const all = counted();
    const label = (id, name, mine) => {
      const link = byId(id); // The server leaves out the link to a page it does not have.
      if (link) link.textContent = mine && count ? `${name} (${count})` : name;
    };
    label("approvals", "Actions", !all);
    label("approvals-page", "Approvals", all);
    const what = all ? "request" : "action", waiting = byId("waiting");
    waiting.href = all ? "/approvals" : "/desk#actions";
    waiting.hidden = !count;
    waiting.textContent = `${count === 1 ? `1 ${what} needs` : `${count} ${what}s need`} your approval`;
  }
  /** Counts the local actions here, only while approvals.js cannot. */
  async function refresh() {
    if (document.hidden || counted()) return;
    try {
      const response = await fetch("/actions");
      if (!response.ok) return;
      const { actions } = await response.json();
      if (!counted()) showCount(actions.filter((action) => action.status === "pending").length);
    } catch {
      // The next round tries again.
    }
  }
  function follow() {
    showCount(window.zorroApprovals?.count ?? 0);
    refresh();
    // The plugin may have been switched off, or on again, since the page was made.
    const link = window.zorroApprovals && byId("approvals-page");
    if (link && (link.hidden || !counted())) checkPage(link);
  }
  follow();
  window.addEventListener("zorro-approvals", follow);
  setInterval(refresh, 30000);
  document.addEventListener("visibilitychange", refresh);

  // ---- Pages ----

  /**
   * The server leaves out links to pages it does not have. This page can stay open for days, though, while plugins are
   * switched off. HEAD asks whether a page is there without loading it.
   */
  async function checkPage(link) {
    const [path] = link.getAttribute("href").split("#");
    if (path === "/desk") return;
    try {
      link.hidden = (await fetch(path, { method: "HEAD" })).status === 404;
    } catch {
      // Offline says nothing about the page, so the link stays.
    }
  }
  byId("more").addEventListener("toggle", () => {
    if (byId("more").open) document.querySelectorAll("#pages a").forEach(checkPage);
  });

  // ---- One sheet for every menu, question and form ----

  const sheet = byId("sheet");
  /**
   * Shows choices and resolves to the value of the one taken, or undefined when dismissed.
   * With an `input`, resolves to `{ value, input }`.
   */
  function ask({ title, about, emoji, input, actions }) {
    const form = make("form", { method: "dialog" });
    if (emoji) {
      const row = make("div", { className: "emoji" });
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "React");
      for (const [sign, name] of Object.entries(EMOJI)) {
        const button = make("button", { className: "plain", value: `react ${sign}`, textContent: sign });
        button.setAttribute("aria-label", name);
        button.setAttribute("aria-pressed", String(emoji.current === sign));
        row.append(button);
      }
      form.append(row);
    }
    let field;
    if (input) {
      field = make(input.long ? "textarea" : "input", { value: input.value ?? "", maxLength: input.long ? 4000 : 120, placeholder: input.placeholder ?? "" });
      field.setAttribute("aria-label", input.label);
    }
    const buttons = actions.map(({ value, label, danger }) =>
      make("button", { className: danger ? "plain danger" : "plain", value, textContent: label }));
    // The first submit button is what Enter in the field presses.
    form.append(...(field ? [field] : []), ...buttons, make("button", { className: "plain", value: "", textContent: "Cancel" }));
    const heading = make("h2", { id: "sheet-title", textContent: title });
    sheet.replaceChildren(heading, ...(about ? [make("p", { textContent: about })] : []), form);
    sheet.returnValue = "";
    return new Promise((resolve) => {
      sheet.onclose = () => {
        const value = sheet.returnValue || undefined;
        resolve(value && field ? { value, input: field.value.trim() } : value);
      };
      sheet.showModal();
      field?.select();
    });
  }
  sheet.addEventListener("click", (event) => { if (event.target === sheet) sheet.close(""); });

  /** Posts a change and says what went wrong, if anything. Returns the response when it went through. */
  async function change(path, body) {
    const response = await post(path, body).catch(() => undefined);
    if (response?.ok) return response;
    const reason = response && response.status < 500 ? await response.text().catch(() => "") : "";
    say(reason || "That didn’t go through. Try again.", true);
    return undefined;
  }

  // ---- Chats ----

  let chats = [];
  const nameOf = (chat) => chat.title || "New chat";
  const ago = (at) => {
    if (!at) return "";
    const date = new Date(at);
    return Date.now() - at < 20 * 3600e3
      ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : date.toLocaleDateString([], { month: "short", day: "numeric" });
  };
  function chatRow(chat) {
    const name = make("span", { className: "name" }, ...(chat.pinned ? [make("span", { textContent: "📌", ariaLabel: "Pinned" })] : []), make("b", { textContent: nameOf(chat) }));
    if (chat.unread) name.append(make("span", { className: "badge", textContent: chat.unread > 99 ? "99+" : chat.unread, ariaLabel: `${chat.unread} unread` }));
    const last = chat.last ? `${chat.last.role === "owner" ? "You: " : ""}${chat.last.text}` : "";
    const about = [chat.busy ? "Working…" : "", ago(chat.last?.at), last].filter(Boolean).join(" · ");
    const link = make("a", { href: `#thread/${chat.id}` }, name, make("small", { textContent: about || "Nothing yet" }));
    if (chat.id === thread) link.setAttribute("aria-current", "page");
    const row = make("li", { className: chat.unread ? "unread" : "" }, link);
    if (chat.id !== "main") {
      const menu = make("button", { type: "button", className: "plain icon", textContent: "⋯" });
      menu.setAttribute("aria-label", `Options for ${nameOf(chat)}`);
      menu.onclick = () => chatMenu(chat.id);
      row.append(menu);
    }
    return row;
  }
  function showChats() {
    const archived = chats.filter((chat) => chat.archived);
    // A list that is redrawn under the keyboard focus must not lose it.
    const focused = document.activeElement?.closest?.("#threads a, #archived a")?.getAttribute("href");
    byId("threads").replaceChildren(...chats.filter((chat) => !chat.archived).map(chatRow));
    byId("archived").replaceChildren(...archived.map(chatRow));
    byId("archive").hidden = !archived.length;
    if (focused) document.querySelector(`#chats a[href="${focused}"]`)?.focus();
    const current = chats.find((chat) => chat.id === thread);
    byId("title").textContent = current ? nameOf(current) : "";
    const unread = chats.reduce((sum, chat) => sum + (chat.archived ? 0 : chat.unread), 0);
    document.title = unread ? `(${unread}) Zorro` : "Zorro";
  }
  window.addEventListener("zorro-event", ({ detail: event }) => {
    if (event.type === "message" && event.message.role === "zorro") refresh();
    if (event.type !== "threads") return;
    chats = event.threads;
    showChats();
    // Deleted on another device.
    if (!chats.some((chat) => chat.id === thread)) visit("main");
  });
  window.addEventListener("zorro-thread", () => {
    showChats();
    browse(false);
  });

  // The list also comes over the event stream, but possibly before this script has loaded.
  get("/threads", {}).then(({ threads }) => {
    chats = threads;
    showChats();
  }, () => {});

  byId("new").onclick = async () => {
    byId("new").disabled = true;
    const response = await change("/threads", {});
    byId("new").disabled = false;
    if (!response) return;
    const { id } = await response.json();
    chats.push({ id, title: "", unread: 0 });
    visit(id);
    text.focus();
  };

  async function chatMenu(id) {
    const chat = chats.find((chat) => chat.id === id);
    if (!chat) return;
    const own = id !== "main", open = id === thread;
    const taken = await ask({
      title: nameOf(chat),
      actions: [
        ...(open ? [{ value: "reset", label: "Start a fresh context" }, { value: "compact", label: "Summarise earlier messages for Zorro" }] : []),
        ...(own ? [{ value: "rename", label: "Rename" }] : []),
        ...(own && !chat.archived ? [{ value: "pin", label: chat.pinned ? "Unpin" : "Pin" }] : []),
        { value: "unread", label: "Mark as unread" },
        ...(own ? [{ value: "archive", label: chat.archived ? "Restore from archive" : "Archive" }, { value: "delete", label: "Delete chat", danger: true }] : []),
      ],
    });
    if (taken === "rename") {
      const answer = await ask({ title: "Rename chat", input: { label: "Name", value: chat.title }, actions: [{ value: "save", label: "Save" }] });
      if (answer?.input) await change("/threads/update", { id, title: answer.input });
    } else if (taken === "pin") await change("/threads/update", { id, pinned: !chat.pinned });
    else if (taken === "unread") await change("/threads/read", { id, unread: true });
    else if (taken === "archive") {
      if ((await change("/threads/update", { id, archived: !chat.archived })) && !chat.archived && open) visit("main");
    } else if (taken === "delete") {
      const sure = await ask({
        title: `Delete “${nameOf(chat)}”?`,
        about: "It leaves every list and search, and anything Zorro is doing in it stops. This cannot be undone.",
        actions: [{ value: "yes", label: "Delete chat", danger: true }],
      });
      if (sure && (await change("/threads/update", { id, deleted: true })) && id === thread) visit("main");
    } else if (taken === "reset") {
      const answer = await ask({
        title: "Start a fresh context",
        about: "Zorro stops seeing the messages so far. You keep them here, and long-term memory stays.",
        input: { long: true, label: "Note to start from", placeholder: "Optional: what should Zorro still know?" },
        actions: [{ value: "reset", label: "Start fresh" }],
      });
      if (answer) await change("/context", { thread: id, action: "reset", note: answer.input || undefined });
    } else if (taken === "compact") {
      const response = await change("/context", { thread: id, action: "compact" });
      if (response && !(await response.json()).compacted) say("There is not enough to summarise yet.");
    }
  }
  byId("options").onclick = () => chatMenu(thread);

  // ---- Messages ----

  /** Changes what Zorro can see. If Zorro is working, asks before stopping that. */
  async function changeContext(id, action, turn) {
    const body = { thread, id, action, turn };
    if (busy) {
      const sure = await ask({
        title: "Zorro is working",
        about: "It has already read this message for what it is doing now, so that has to stop first.",
        actions: [{ value: "yes", label: "Stop and continue", danger: true }],
      });
      if (!sure) return;
      body.stop = true;
    }
    await change("/messages/context", body);
  }
  window.addEventListener("zorro-menu", async ({ detail: id }) => {
    const item = items.get(id);
    if (!item) return;
    const from = thread, hidden = marks.hidden.includes(id), mine = item.role === "owner", current = marks.reactions[id];
    const taken = await ask({
      title: mine ? "Your message" : "Zorro’s message",
      emoji: hidden ? undefined : { current },
      actions: [
        ...(hidden ? [] : [{ value: "reply", label: "Reply" }]),
        { value: "copy", label: "Copy text" },
        hidden ? { value: "show", label: "Let Zorro see it again" } : { value: "hide", label: "Hide from Zorro" },
        ...(mine ? [{ value: "delete turn", label: "Delete with Zorro’s replies", danger: true }] : []),
        { value: "delete", label: mine ? "Delete only this message" : "Delete message", danger: true },
      ],
    });
    if (!taken || from !== thread) return;
    if (taken.startsWith("react ")) {
      const emoji = taken.slice(6);
      await change("/messages/react", { thread, id, emoji: emoji === current ? undefined : emoji });
    } else if (taken === "reply") setReply(id);
    else if (taken === "copy") {
      const copied = await navigator.clipboard?.writeText(item.text).then(() => true, () => false);
      say(copied ? "Copied." : "This browser doesn’t allow copying here.", !copied);
    } else if (taken === "hide" || taken === "show") await changeContext(id, taken, false);
    else {
      const turn = taken === "delete turn";
      const sure = await ask({
        title: turn ? "Delete this message and its replies?" : "Delete this message?",
        about: "Zorro no longer sees it in this chat. What long-term memory already learned from it stays until you ask Zorro to forget it.",
        actions: [{ value: "yes", label: "Delete", danger: true }],
      });
      if (sure) await changeContext(id, "delete", turn);
    }
  });
  byId("replying").querySelector("button").onclick = () => {
    setReply(undefined);
    text.focus();
  };
  byId("latest").onclick = () => latest();
  byId("older").onclick = () => older();

  // ---- Messages on their way: shown from the moment they are sent until the server's copy is in the chat ----

  let outbox = []; // { id, thread, text, after, label, row }
  /** Puts them after everything the server sent. An older part of the chat is no place for them. */
  function showOutbox() {
    for (const { row } of outbox) row.remove();
    if (atLatest) live.before(...outbox.filter((sent) => sent.thread === thread).map(({ row }) => row));
  }
  function forget(sent) {
    sent?.row.remove();
    outbox = outbox.filter((other) => other !== sent);
  }
  const sentWith = (id) => outbox.find((sent) => sent.id === id);
  const isCopy = (message, sent) => message.role === "owner" && message.text === sent.text && Number(message.id) > sent.after;
  let attempt = {}; // the message sent last, and the newest one in the chat when it was first tried
  window.addEventListener("zorro-sending", ({ detail: { id, thread, text, attachments } }) => {
    forget(sentWith(id));
    if (attempt.id !== id) attempt = { id, after: Number([...items.keys()].at(-1) ?? 0) };
    const label = make("span", { textContent: "Sending…" });
    const row = make("div", { className: "owner sending" },
      make("div", { className: "bubble", textContent: text || `${attachments} ${attachments === 1 ? "file" : "files"}` }),
      make("div", { className: "tools" }, label));
    // The log is read out as it grows, and the server's copy follows.
    row.setAttribute("aria-hidden", "true");
    // Only something newer can be this message. The owner may have written the same words before.
    outbox.push({ id, thread, text, after: attempt.after, label, row });
    showOutbox();
    if (atLatest) log.scrollTop = log.scrollHeight;
  });
  window.addEventListener("zorro-accepted", ({ detail: { id } }) => {
    const sent = sentWith(id);
    if (!sent) return;
    sent.label.textContent = "Sent";
    // Sent again after only the answer got lost: the server's copy is in the chat already and will not come again.
    if (sent.thread === thread && [...items.values()].some((item) => isCopy(item, sent))) forget(sent);
  });
  window.addEventListener("zorro-unsent", ({ detail: { id } }) => forget(sentWith(id)));
  window.addEventListener("zorro-event", ({ detail: event }) => {
    // The page announces a made-up history, without marks, when it opens another chat.
    const arrived = event.type === "message" ? [event.message] : event.type === "history" && event.marks ? event.messages : [];
    if (!outbox.length || !arrived.length) return;
    for (const message of arrived) forget(outbox.find((sent) => sent.thread === thread && isCopy(message, sent)));
    // The page draws what arrived right after this.
    queueMicrotask(showOutbox);
  });
  window.addEventListener("zorro-thread", showOutbox);

  // ---- Search ----

  const words = byId("words"), results = byId("results"), here = byId("here");
  let searches = 0, typing;
  /** The text with each word marked. */
  function marked(content, query) {
    const parts = query.toLowerCase().split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const found = make("span");
    for (const [i, part] of content.split(new RegExp(`(${parts.join("|")})`, "gi")).entries())
      found.append(i % 2 ? make("mark", { textContent: part }) : part);
    return found;
  }
  async function search(before) {
    const query = words.value.trim(), mine = ++searches;
    byId("scope").hidden = results.hidden = !query;
    byId("threads").hidden = !!query;
    byId("archive").hidden = !!query || !chats.some((chat) => chat.archived);
    if (!query) return;
    let page;
    try {
      page = await get("/search", { q: query, thread: here.checked ? thread : undefined, before });
    } catch {
      if (mine === searches) results.replaceChildren(make("p", { textContent: "Search didn’t work. Try again." }));
      return;
    }
    if (mine !== searches) return;
    const list = make("ul", {}, ...page.results.map((hit) =>
      make("li", {}, make("a", { href: `#thread/${hit.thread}/message/${hit.id}` },
        make("span", { className: "name" }, make("b", { textContent: `${hit.role === "owner" ? "You" : "Zorro"} in ${hit.title || "New chat"}` }), make("small", { textContent: ago(hit.at) })),
        make("small", {}, marked(hit.text, query))))));
    // A hit that is already the address does not change it, so the page would not hear about the tap.
    list.onclick = (event) => {
      const link = event.target.closest("a");
      if (!link) return;
      event.preventDefault();
      const [, id, , message] = link.hash.split("/");
      browse(false);
      visit(id, message);
    };
    if (!before) results.replaceChildren();
    results.querySelector("button")?.remove();
    results.append(page.results.length || before ? list : make("p", { textContent: "No messages found." }));
    if (page.more) {
      const more = make("button", { type: "button", className: "plain", textContent: "More results" });
      more.onclick = () => search(page.results.at(-1).id);
      results.append(more);
    }
  }
  words.oninput = () => {
    clearTimeout(typing);
    typing = setTimeout(search, 250);
  };
  here.onchange = () => search();
  byId("find").onsubmit = (event) => {
    event.preventDefault();
    clearTimeout(typing);
    search();
  };

  // ---- The chat list on a narrow screen ----

  function browse(open) {
    const was = document.body.classList.contains("browsing");
    document.body.classList.toggle("browsing", open);
    byId("menu").setAttribute("aria-expanded", String(open));
    if (open) byId("new").focus();
    else if (was) byId("menu").focus();
  }
  byId("menu").onclick = () => browse(!document.body.classList.contains("browsing"));
  byId("scrim").onclick = () => browse(false);
  byId("threads").addEventListener("click", (event) => { if (event.target.closest("a")) browse(false); });
  // Before voice.js, for which Escape ends dictation.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (document.body.classList.contains("browsing")) browse(false);
    else if (reply && document.activeElement === text) setReply(undefined);
    else return;
    event.preventDefault();
  }, true);
})();
