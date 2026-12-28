/**
 * What waits for the owner's decision: the page at /approvals, and folded cards below the conversation in the chat.
 *
 * GET /approvals/data lists the requests, each with the decisions it allows as ready-made POST requests to the plugin
 * that asked. That an approval was accepted says nothing about the result, so this never claims one. All text from the
 * server is shown as text, never as markup.
 *
 * In the chat it runs before nav.js, which shows the count from `window.zorroApprovals`.
 */
(() => {
  "use strict";
  const inbox = document.getElementById("approval-inbox");
  const root = inbox ?? document.getElementById("approval-cards");
  if (!root) return;

  const EVERY = 10_000; // between two looks, on a page that can be seen
  const MOST = 120_000; // after repeated failures
  const PATIENCE = 15_000;
  const CARDS = 3; // in the chat; the page has them all
  const NOTE_LASTS = 20_000;
  const STATES = { on: "On", off: "Switched off", missing: "Not installed", error: "Could not be checked. Try its own page." };

  const el = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids.filter((kid) => kid !== undefined && kid !== false && kid !== ""));
    return node;
  };
  /** Only addresses on this server become links. */
  const link = (label, href) => /^\/(?![/\\])/.test(href) && el("a", { href, textContent: label });
  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

  const note = el("p", { className: "approval-note", tabIndex: -1 });
  note.setAttribute("role", "status");
  const trouble = el("p", { className: "approval-dim" });
  const list = el("div", { className: "approval-list" });
  const rest = el("div");
  root.append(note, trouble, list, rest);

  let sources = new Map(); // id to source
  let drawn = new Map(); // key to { text, node }
  let shownSources = "", noted = 0;

  function say(message, ...links) {
    noted = Date.now();
    note.replaceChildren(message, ...links.filter(Boolean).flatMap((each) => [" ", each]));
  }
  /** Keyboard users go on from the message when the card they were in is gone. Focus that went elsewhere stays there. */
  const keepFocus = (had) => {
    const now = document.activeElement;
    if (had && (!now || now === document.body)) note.focus();
  };

  // ---- One request ----

  async function decide(item, decision, card) {
    const buttons = [...card.querySelectorAll("button")];
    const places = sources.get(item.source)?.links ?? [];
    const own = places.some(({ href }) => href === item.href) ? [] : [{ label: "This request", href: item.href }];
    const history = [...own, ...places].map(({ label, href }) => link(label, href));
    for (const button of buttons) button.disabled = true;
    say("Sending your decision…");
    let response;
    try {
      response = await fetch(decision.path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(decision.body),
      });
    } catch {
      // It may have arrived all the same. Never send it again by itself.
    }
    if (!response) say("Couldn’t confirm that your decision arrived. Check the history before trying again.", ...history);
    else if (response.status === 401) say("You are signed out. Reload the page to sign in again.");
    else if (!response.ok) {
      const { error } = await response.json().catch(() => ({}));
      say(typeof error === "string" ? error.slice(0, 300) : "That decision was not accepted.", ...history);
    } else if (decision.approves) say("Approved. This is not the result yet: see the history for what came of it.", ...history);
    else say("Declined.", ...history);
    await look();
    for (const button of buttons) button.disabled = false;
    keepFocus(true);
  }

  function cardOf(item) {
    const card = el("details", { className: "approval", open: !!inbox });
    const times = [
      sources.get(item.source)?.name,
      item.createdAt && `asked ${when(item.createdAt)}`,
      item.expiresAt && `expires ${when(item.expiresAt)}`,
    ].filter(Boolean).join(" · ");
    card.append(
      el("summary", {}, el("strong", { textContent: item.title }), el("small", { textContent: times })),
      el("p", { textContent: item.consequence }),
      el("p", { className: "approval-dim", textContent: item.origin }),
      item.quote ? el("blockquote", { textContent: item.quote }) : "",
      item.reason ? el("p", { textContent: `Zorro’s reason: ${item.reason}` }) : "",
      el("dl", {}, ...item.fields.flatMap(([name, value]) => [
        el("dt", { textContent: name }), el("dd", { textContent: typeof value === "number" ? when(value) : value }),
      ])),
      el("div", { className: "approval-row" }, ...item.decisions.map((decision) => {
        const button = el("button", { type: "button", textContent: decision.label, className: decision.approves ? "approval-yes" : "" });
        button.setAttribute("aria-label", `${decision.label}: ${item.title}`);
        button.onclick = () => decide(item, decision, card);
        return button;
      }), link(item.decisions.length ? "More choices" : "Open and decide", item.href)),
    );
    return card;
  }

  // ---- All of them ----

  /** Cards that did not change stay where they are, so reading, focus and a tap about to land are not disturbed. */
  function place(items) {
    const next = new Map();
    for (const item of items) {
      const text = JSON.stringify([item, sources.get(item.source)?.name]);
      const old = drawn.get(item.key);
      if (old?.text === text) next.set(item.key, old);
      else {
        const node = cardOf(item);
        if (old) node.open = old.node.open;
        next.set(item.key, { text, node });
      }
    }
    for (const [key, { node }] of drawn) if (next.get(key)?.node !== node) node.remove();
    drawn = next;
    let at = list.firstElementChild;
    for (const { node } of next.values())
      if (node === at) at = at.nextElementSibling;
      else list.insertBefore(node, at);
  }

  function draw(data) {
    const had = root.contains(document.activeElement);
    sources = new Map(data.sources.map((source) => [source.id, source]));
    const failed = data.sources.filter(({ state }) => state === "error").map(({ name }) => name);
    if (Date.now() - noted > NOTE_LASTS) note.replaceChildren();
    place(inbox ? data.items : data.items.slice(0, CARDS));
    trouble.textContent = [
      failed.length ? `Could not be checked: ${failed.join(", ")}. More may be waiting there.` : "",
      inbox && !data.items.length ? (failed.length ? "Nothing else waits for you." : "Nothing waits for you.") : "",
    ].filter(Boolean).join(" ");
    // In the chat, the line below the cards leads to the rest.
    const text = inbox ? JSON.stringify(data.sources) : "";
    if (text !== shownSources) {
      shownSources = text;
      rest.replaceChildren(...places(data.sources));
    }
    // In the chat, a source that fails is only worth mentioning beside something to decide.
    if (!inbox) root.hidden = !data.items.length && !note.childNodes.length;
    keepFocus(had);
  }
  const places = (all) => [
    el("h2", { textContent: "Where requests come from" }),
    el("ul", {}, ...all.map(({ name, state, links }) => el("li", {},
      el("strong", { textContent: name }), el("span", { className: "approval-dim", textContent: ` · ${STATES[state] ?? state} ` }),
      ...(state === "missing" ? [] : links.flatMap(({ label, href }) => [link(label, href), " "]))))),
  ];
  /** Tells nav.js how many wait. When no source can be read it is not `served`, and nav.js counts what it can itself. */
  function tell({ sources, items }) {
    const { served, count } = window.zorroApprovals;
    const next = { served: sources.some(({ state }) => state !== "error"), count: items.length };
    if (next.served === served && next.count === count) return;
    window.zorroApprovals = next;
    window.dispatchEvent(new CustomEvent("zorro-approvals"));
  }
  if (!inbox) window.zorroApprovals = { served: true, count: 0 }; // until the first answer
  function show(data) {
    if (inbox) return draw(data);
    const change = () => {
      draw(data);
      tell(data);
    };
    // The chat's own script keeps the newest message in view while the space for it changes.
    if (typeof keepEnd === "function") keepEnd(change);
    else change();
  }

  // ---- Looking again: one look at a time, only while the page can be seen ----

  let timer, looking, again = false, wait = EVERY;

  /** Whether it is worth looking again without being asked. */
  async function load() {
    let status, data;
    try {
      const response = await fetch("/approvals/data", { cache: "no-store", signal: AbortSignal.timeout(PATIENCE) });
      status = response.status;
      if (response.ok) data = await response.json();
    } catch {
      // Offline, or too slow. What was shown stays.
    }
    if (data) {
      wait = EVERY;
      show(data);
      return true;
    }
    wait = Math.min(MOST, wait * 2);
    if (status === 404) show({ sources: [], items: [] });
    if (inbox || !root.hidden)
      trouble.textContent = status === 404 ? "Approvals are switched off."
        : status === 401 ? "You are signed out. Reload the page to sign in again."
        : "Couldn’t refresh this list. It may be out of date.";
    return status !== 404 && status !== 401;
  }
  async function repeat() {
    let more;
    do {
      again = false;
      more = await load();
    } while (again);
    looking = undefined;
    if (more && !document.hidden) timer = setTimeout(look, wait);
  }
  /** Settles once the list is newer than this call: a look that had already begun is followed by another. */
  function look() {
    clearTimeout(timer);
    if (looking) again = true;
    else looking = repeat();
    return looking;
  }
  const visible = () => { if (!document.hidden) void look(); };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(timer);
    else visible();
  });
  if (!inbox)
    window.addEventListener("zorro-event", ({ detail }) => {
      if (detail.type === "message" && detail.message.role === "zorro") visible();
    });

  document.head.append(el("style", { textContent: `
    #approval-cards { width: 100%; max-width: 732px; max-height: 45dvh; margin: 0 auto; padding: 4px 16px; overflow-y: auto; flex: none; }
    .approval { margin: 8px 0; padding: 10px 14px; border: 1px solid var(--line); border-radius: 14px; background: var(--paper); overflow-wrap: anywhere; }
    .approval summary { min-height: 32px; cursor: pointer; } .approval small { display: block; font-size: 13px; color: var(--dim); }
    .approval p { margin: 8px 0; } .approval-dim, .approval-note { margin: 8px 0; font-size: 14px; color: var(--dim); }
    .approval-note:empty, .approval-dim:empty { display: none; }
    .approval blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid var(--line); white-space: pre-wrap; }
    .approval dl { margin: 8px 0; } .approval dt { font-size: 14px; color: var(--dim); }
    .approval dd { max-height: 40dvh; margin: 0 0 8px; overflow: auto; white-space: pre-wrap; }
    .approval-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
    .approval button { min-height: 44px; margin: 0; padding: 0 16px; align-self: auto; border: 1px solid var(--line); border-radius: 12px;
      font: 600 15px system-ui, sans-serif; color: var(--fg); background: var(--mine); cursor: pointer; }
    .approval button.approval-yes { color: var(--bg); background: var(--go); } .approval button:disabled { opacity: .5; cursor: default; }
    :is(#approval-cards, #approval-inbox) a { color: var(--go); font-size: 14px; }
    :is(#approval-cards, #approval-inbox) :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
    #approval-inbox h2 { margin: 28px 0 8px; font-size: 16px; } #approval-inbox ul { margin: 0; padding: 0; list-style: none; }
    #approval-inbox li { padding: 8px 0; border-top: 1px solid var(--line); }` }));
  visible();
})();
