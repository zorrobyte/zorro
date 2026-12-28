// Feed and Ideas for the desk: `await window.zorroStream(root, "feed" | "ideas")` fills `root`, or throws when the
// entries cannot be loaded. Only "Start in chat" and the buttons that repeat it send anything. The other buttons that
// lead to the chat prepare a message, which the owner sends or discards.
(() => {
  const CSS = `
.zstream{--zs-card:#1b1b1d;--zs-raised:#262629;--zs-line:#343438;--zs-fg:#ececee;--zs-dim:#a3a3ab;--zs-blue:#2563eb;--zs-link:#7fb0ff;color:var(--zs-fg)}
.zstream [hidden]{display:none!important}
.zstream article,.zstream .zs-brief{background:var(--zs-card);color:var(--zs-fg);border:1px solid var(--zs-line);border-radius:18px;padding:20px;margin:0;overflow-wrap:anywhere}
.zstream .zs-brief{margin:0 0 16px;padding:12px 20px}
.zstream .zs-brief form{background:none;border:0;padding:0;margin:8px 0}
.zstream .zs-list{display:grid;gap:14px}
.zstream small,.zstream summary,.zstream label{color:var(--zs-dim)}
.zstream a{color:var(--zs-link)}
.zstream blockquote{border-left-color:var(--zs-line)}
.zstream button{background:var(--zs-raised);color:var(--zs-fg);border:1px solid var(--zs-line);border-radius:999px;min-height:42px;padding:8px 16px}
.zstream button:hover{border-color:var(--zs-dim)}
.zstream button.main,.zstream button[type=submit]{background:var(--zs-blue);border-color:var(--zs-blue);color:#fff}
.zstream button[aria-pressed=true]{border-color:var(--zs-link);color:var(--zs-link)}
.zstream :focus-visible{outline:2px solid var(--zs-link);outline-offset:2px}
.zstream textarea{background:#111113;color:var(--zs-fg);border:1px solid var(--zs-line);border-radius:12px}
.zstream .zs-actions,.zstream .zs-filters{display:flex;flex-wrap:wrap;gap:8px}
.zstream .zs-actions{margin-top:14px}
.zstream .zs-filters{margin:0 0 16px}
.zstream .zs-actions button,.zstream .zs-filters button{margin:0}
.zstream .zs-source{margin:12px 0}
.zstream .zs-run{margin-top:14px;padding-top:12px;border-top:1px solid var(--zs-line)}
.zstream .zs-search{display:flex;flex-wrap:wrap;align-items:end;gap:8px;background:none;border:0;padding:0;margin:0 0 16px}
.zstream .zs-search label{flex:1 1 200px}
.zstream input{background:#111113;color:var(--zs-fg);border:1px solid var(--zs-line);border-radius:12px}
.zstream .zs-notice:not(:empty){margin:0 0 14px;color:var(--zs-dim)}
.zstream dialog{background:var(--zs-card);color:var(--zs-fg);border:1px solid var(--zs-line);border-radius:22px;padding:26px;width:min(620px,calc(100vw - 24px));max-height:calc(100dvh - 48px);overflow:auto;overflow-wrap:anywhere}
.zstream dialog::backdrop{background:rgb(0 0 0/.65)}
.zstream dialog h3{margin:20px 0 6px}
.zstream dialog ul{margin:0;padding-left:20px}
@media(min-width:1000px){.zstream .zs-ideas{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:720px){.zstream article{padding:16px}.zstream dialog{padding:18px}}`;

  const kinds = { feed: "Update", briefing: "Goal briefing" };
  const categories = {
    productivity: "Productivity",
    learning: "Learning",
    creative: "Creative",
    wellbeing: "Wellbeing",
    home: "Home",
    money: "Money",
    people: "People",
    other: "Other",
  };
  const categoryName = (key) => (Object.hasOwn(categories, key) ? categories[key] : categories.other);

  function node(parent, tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    parent.append(el);
    return el;
  }

  async function api(path, body) {
    const response = await fetch(
      path,
      body === undefined
        ? { cache: "no-store" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    if (response.ok) return response.json();
    const text = await response.text();
    let message = response.status === 404 ? "This plugin is disabled." : text;
    try {
      message = JSON.parse(text).error;
    } catch {}
    throw Error(String(message || "Request failed.").slice(0, 250));
  }

  const midnight = (at) => new Date(at).setHours(0, 0, 0, 0);
  /** "5 minutes ago", "yesterday". From a month on, the date itself says more. */
  function relative(at, now = Date.now()) {
    const words = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    const minutes = Math.floor((now - at) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return words.format(-minutes, "minute");
    // Rounded because a day can have 23 or 25 hours.
    const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
    if (days < 1) return words.format(-Math.floor(minutes / 60), "hour");
    if (days < 7) return words.format(-days, "day");
    if (days < 30) return words.format(-Math.floor(days / 7), "week");
    return new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }
  function time(parent, at) {
    const el = node(parent, "time", relative(at));
    el.dateTime = new Date(at).toISOString();
    el.title = new Date(at).toLocaleString();
  }

  /** Hands a message to the chat box. The owner reads it there and decides whether to send it. */
  function draft(text) {
    if (typeof window.zorroDraft === "function") return window.zorroDraft(text);
    sessionStorage.setItem("zorro:draft", text);
    location.assign("/");
  }
  const discussText = ({ title, text }) => `Let's talk about "${title}":\n\n${text}\n\n`;
  const ideaText = ({ title, text, includes }) =>
    [
      `I'd like to try this idea: ${title}`,
      text,
      ...(includes.length ? [includes.map((entry) => `- ${entry}`).join("\n")] : []),
      "Tell me what you would do first, and ask before you change or send anything.",
    ].join("\n\n");

  /** An answer in the chat is Zorro's word. Only the owner can tell whether the work was really done. */
  const progress = {
    prepared: "Not sent to the chat yet.",
    queued: "Sent. It waits in the chat until Zorro gets to it.",
    working: "Zorro is working on it in the chat.",
    answered: "Zorro has answered. That does not prove that anything was carried out, so check it in the chat.",
    stopped: "Stopped before Zorro finished.",
    failed: "Zorro could not finish this.",
  };
  const isActive = (run) => run?.state === "queued" || run?.state === "working";
  const canStart = ({ run, expiresAt }) =>
    !(expiresAt <= Date.now()) && (!run || ["prepared", "stopped", "failed"].includes(run.state));

  async function check(item) {
    const { run } = await api(`/intelligence/idea/run?id=${item.id}`);
    if (run) item.run = run;
  }
  /** Sends an idea to the main chat. The server names the request, so doing this twice still makes one message. */
  async function start(item) {
    const { run } = await api("/intelligence/idea/start", { id: item.id });
    item.run = run;
    if (run.state !== "prepared") return;
    let failure;
    try {
      await api("/send", { id: run.request, text: run.text });
      item.run = { ...run, state: "queued" };
    } catch (error) {
      failure = error;
    }
    // Only the answer may have been lost, with the message safely in the chat.
    await check(item).catch(() => {});
    if (failure && item.run.state === "prepared") throw failure;
  }

  function styles() {
    if (document.getElementById("zorro-stream-style")) return;
    node(document.head, "style", CSS).id = "zorro-stream-style";
  }

  /** One rendering of a tab. It keeps its own container, since the desk may pass a fragment that it empties later. */
  function view(root, tab) {
    const box = node(root, "div", undefined, "zstream");
    const notice = node(box, "p", undefined, "zs-notice");
    notice.setAttribute("role", "status");
    const tell = (text) => {
      notice.textContent = text;
    };

    function button(parent, label, act, className) {
      const el = node(parent, "button", label, className);
      el.type = "button";
      el.onclick = async () => {
        const focused = document.activeElement === el;
        el.disabled = true;
        tell("");
        try {
          await act();
        } catch (error) {
          tell(error.message);
        } finally {
          el.disabled = false;
          // A disabled button loses the focus. Give it back unless the action moved it elsewhere.
          if (focused && document.activeElement === document.body) el.focus();
        }
      };
      return el;
    }

    function sources(parent, item) {
      for (const { label, href, at, quote } of item.sources) {
        const block = node(parent, "div", undefined, "zs-source");
        const line = node(block, "small");
        // Only this site and secure pages. "//host" would be another site.
        const web = href?.startsWith("https://");
        if (web || (href?.startsWith("/") && !href.startsWith("//"))) {
          const link = node(line, "a", label);
          link.href = href;
          if (web) {
            link.target = "_blank";
            link.rel = "noreferrer";
          }
        } else node(line, "span", label);
        if (at) {
          node(line, "span", " · ");
          time(line, at);
        }
        node(block, "blockquote", quote);
      }
    }

    function heart(parent, item) {
      const el = button(parent, "", async () => {
        const { hearted } = await api("/intelligence/heart", { id: item.id, hearted: !item.hearted });
        item.hearted = hearted;
        show();
      });
      const show = () => {
        el.textContent = item.hearted ? "♥ Liked" : "♡ Like";
        el.setAttribute("aria-pressed", String(item.hearted));
      };
      show();
    }

    function provenance(parent, item, remove) {
      const block = node(parent, "details");
      const from = [...new Set(item.sources.map(({ label }) => label))].join(", ");
      const summary = node(block, "summary", `Based on: ${from || "no recorded source"}`);
      const newest = Math.max(0, ...item.sources.map(({ at }) => at ?? 0));
      if (newest) {
        node(summary, "span", " · ");
        time(summary, newest);
      }
      sources(block, item);
      if (item.previous.length) {
        const old = node(block, "details");
        node(old, "summary", "Earlier versions");
        for (const version of item.previous) {
          time(node(old, "small"), version.at);
          node(old, "p", version.text);
        }
      }
      button(block, "Remove", async () => {
        if (!confirm("Remove this entry and related insights based on the same evidence?")) return;
        const { removed } = await api("/intelligence/remove", { id: item.id });
        remove(removed);
      });
    }

    function brief(saved, nextReviewAt, enabled) {
      const block = node(box, "details", undefined, "zs-brief");
      const summary = node(block, "summary");
      let isSet = Boolean(saved);
      const label = () => {
        summary.textContent = `Feed brief${isSet ? "" : " · not set"}${enabled ? "" : " · feed is off"}`;
      };
      label();
      const form = node(block, "form");
      const field = node(form, "label", "What should your feed cover?");
      const input = node(field, "textarea");
      input.maxLength = 2000;
      input.value = saved?.text ?? "";
      input.placeholder = "For example: progress on my projects, in two sentences each. No small talk.";
      const next = nextReviewAt ? ` The next one is planned for ${new Date(nextReviewAt).toLocaleString()}.` : "";
      node(form, "small", `Used from the next nightly review on. Entries you already have do not change.${next}`);
      const save = node(form, "button", "Save brief");
      save.type = "submit";
      form.onsubmit = async (event) => {
        event.preventDefault();
        save.disabled = true;
        try {
          const result = await api("/intelligence/brief", { text: input.value });
          input.value = result.brief?.text ?? "";
          isSet = Boolean(result.brief);
          label();
          tell(result.brief ? "Brief saved for future reviews." : "Brief cleared.");
        } catch (error) {
          tell(error.message);
        } finally {
          save.disabled = false;
        }
      };
      const toggle = button(block, "", async () => {
        ({ enabled } = await api("/intelligence/feed", { enabled: !enabled }));
        show();
        tell(enabled ? "The feed is on again." : "The feed is off. What is here stays, and nothing new is added.");
      });
      const show = () => {
        toggle.textContent = enabled ? "Turn feed off" : "Turn feed on";
        label();
      };
      show();
    }

    /** Searches everything in the feed, also earlier versions of an entry. Without words, the whole feed is back. */
    function search(show) {
      const form = node(box, "form", undefined, "zs-search");
      const input = node(node(form, "label", "Search earlier updates"), "input");
      input.type = "search";
      input.maxLength = 200;
      node(form, "button", "Search").type = "submit";
      let latest = 0;
      form.onsubmit = async (event) => {
        event.preventDefault();
        const turn = ++latest;
        tell("");
        try {
          const words = input.value.trim();
          const query = words ? `&q=${encodeURIComponent(words)}` : "";
          const { items } = await api(`/intelligence/stream?tab=feed${query}`);
          if (turn === latest) show(items, words !== "");
        } catch (error) {
          if (turn === latest) tell(error.message);
        }
      };
    }

    /** How far a started idea is, and what the owner can do about it. */
    function follow(parent, item, act, retire) {
      const { run } = item;
      if (!run) return;
      const block = node(parent, "div", undefined, "zs-run");
      node(block, "p", progress[run.state] ?? "");
      const actions = node(block, "div", undefined, "zs-actions");
      if (canStart(item))
        button(actions, run.state === "prepared" ? "Send to chat" : "Try again", () => act(() => start(item)));
      if (isActive(run))
        button(actions, "Stop", async () => {
          if (!confirm("This stops everything Zorro is doing in the main chat. Stop it?")) return;
          await act(async () => {
            await api("/stop", { thread: "main" });
            await check(item);
          });
        });
      if (run.state === "answered") button(actions, "It worked, retire this idea", retire);
      if (run.state !== "prepared")
        node(actions, "a", "Open chat").href = run.message ? `/#thread/main/message/${run.message}` : "/";
    }

    function openIdea(item, act) {
      const dialog = node(box, "dialog");
      dialog.setAttribute("aria-label", item.title);
      node(dialog, "small", categoryName(item.category));
      node(dialog, "h2", item.title);
      node(dialog, "p", item.text);
      if (item.includes.length) {
        node(dialog, "h3", "What's included");
        const list = node(dialog, "ul");
        for (const entry of item.includes) node(list, "li", entry);
      }
      node(dialog, "h3", "How it works");
      if (item.how) node(dialog, "p", item.how);
      node(
        dialog,
        "p",
        "Looking at an idea starts nothing. “Start in chat” sends it to Zorro right away. “Use this idea” puts a message in your chat box, and you decide whether to send it.",
      );
      if (item.reason) {
        node(dialog, "h3", "Why you see this");
        node(dialog, "p", item.reason);
      }
      node(dialog, "h3", "Where it comes from");
      sources(dialog, item);
      const actions = node(dialog, "div", undefined, "zs-actions");
      if (canStart(item))
        button(
          actions,
          "Start in chat",
          () => {
            // Closed first, since a problem is told on the page behind it.
            dialog.close();
            return act(() => start(item));
          },
          "main",
        );
      button(actions, "Use this idea", () => {
        dialog.close();
        return draft(ideaText(item));
      });
      button(actions, "Close", () => dialog.close());
      dialog.onclick = (event) => {
        if (event.target === dialog) dialog.close();
      };
      dialog.onclose = () => dialog.remove();
      dialog.showModal();
    }

    function empty(parent, found) {
      const block = node(parent, "article");
      node(block, "h2", found ? "Nothing found" : "Nothing here yet");
      node(
        block,
        "p",
        found
          ? "No update has all of these words."
          : "New entries appear after Zorro has enough information to complete a review.",
      );
    }

    let body;
    /** Lists these entries in place of the ones before. `found` says that they are search results. */
    function entries(items, found = false) {
      body?.remove();
      body = node(box, "div");
      const slots = new Map();
      const watched = new Set();
      let selected;
      let filters;
      let chips = [];
      const mark = () => {
        for (const { key, chip } of chips) chip.setAttribute("aria-pressed", String(key === selected));
      };
      const list = node(body, "div", undefined, tab === "ideas" ? "zs-list zs-ideas" : "zs-list");
      const refresh = () => {
        if (!slots.size) {
          filters?.remove();
          list.replaceChildren();
          empty(list, found);
          return;
        }
        // The last entry of the chosen category may just have been removed.
        if (![...slots.values()].some(({ item }) => item.category === selected)) selected = undefined;
        for (const { el, item } of slots.values())
          el.hidden = selected !== undefined && item.category !== selected;
        mark();
      };
      const remove = (ids) => {
        for (const id of ids) {
          slots.get(id)?.el.remove();
          slots.delete(id);
        }
        refresh();
        // The control that was used is gone, so keyboard and screen reader users continue from the heading.
        document.querySelector("h1")?.focus();
      };

      /** Puts a line with an undo button in the place of an entry. */
      function fold(el, item, text, undo) {
        item.folded = true;
        el.replaceChildren();
        const gone = node(el, "article");
        node(gone, "small", text);
        button(gone, "Undo", async () => {
          await undo();
          fill(el, item).focus();
        }).focus();
      }

      /** Looks again every few seconds while Zorro has a started idea, for as long as this list is on the page. */
      function watch(el, item) {
        if (!isActive(item.run) || watched.has(item.id)) return;
        watched.add(item.id);
        setTimeout(async () => {
          watched.delete(item.id);
          if (!list.isConnected || !slots.has(item.id)) return;
          const { state } = item.run;
          await check(item).catch(() => {});
          if (item.run.state !== state && !item.folded) fill(el, item);
          else watch(el, item);
        }, 3000);
      }

      /** Shows an entry in its place in the list and returns its main button. */
      function fill(el, item) {
        item.folded = false;
        el.replaceChildren();
        const card = node(el, "article");
        const kind = tab === "ideas" ? categoryName(item.category) : kinds[item.kind];
        const meta = node(card, "small", `${item.unread ? "New · " : ""}${kind} · `);
        time(meta, item.at);
        node(card, "h2", item.title);
        node(card, "p", item.text);
        if (item.reason) node(card, "p", `Why you see this: ${item.reason}`);
        if (item.expiresAt)
          node(card, "small", `Offered until ${new Date(item.expiresAt).toLocaleDateString()}`);
        const actions = node(card, "div", undefined, "zs-actions");
        /** Does something about a started idea and shows how far it is then, also when that failed. */
        const act = async (work) => {
          try {
            await work();
          } finally {
            fill(el, item).focus();
          }
        };
        const main =
          tab === "ideas"
            ? button(actions, "View idea", () => openIdea(item, act), "main")
            : button(actions, "Discuss in chat", () => draft(discussText(item)), "main");
        heart(actions, item);
        const setDismissed = (dismissed) => api("/intelligence/dismiss", { id: item.id, dismissed });
        button(actions, "Dismiss", async () => {
          await setDismissed(true);
          fold(el, item, `Dismissed “${item.title}”`, () => setDismissed(false));
        });
        const setCompleted = (completed) => api("/intelligence/idea/complete", { id: item.id, completed });
        follow(card, item, act, async () => {
          await setCompleted(true);
          fold(el, item, `Retired “${item.title}”`, () => setCompleted(false));
        });
        provenance(card, item, remove);
        watch(el, item);
        return main;
      }

      for (const item of items) {
        const el = node(list, "div");
        slots.set(item.id, { el, item });
        fill(el, item);
      }

      const used = Object.keys(categories).filter((key) => items.some((item) => item.category === key));
      if (tab === "ideas" && used.length > 1) {
        filters = node(body, "div", undefined, "zs-filters");
        filters.setAttribute("role", "group");
        filters.setAttribute("aria-label", "Categories");
        list.before(filters);
        const choices = [[undefined, "All"], ...used.map((key) => [key, categories[key]])];
        chips = choices.map(([key, label]) => {
          const chip = button(filters, label, () => {
            selected = key;
            refresh();
          });
          return { key, chip };
        });
      }
      refresh();
    }

    return { brief, search, entries };
  }

  /** Tells the server how far the owner has seen a tab, so that nothing counts as new again on another device. */
  function markSeen(tab, items) {
    const fresh = items.filter(({ unread }) => unread).map(({ at }) => at);
    if (fresh.length) api("/intelligence/seen", { tab, through: Math.max(...fresh) }).catch(() => {});
  }

  window.zorroStream = async (root, tab) => {
    if (tab !== "feed" && tab !== "ideas") throw Error("Unknown tab.");
    const { items, brief, nextReviewAt, enabled = true } = await api(`/intelligence/stream?tab=${tab}`);
    styles();
    const page = view(root, tab);
    if (tab === "feed") {
      page.brief(brief, nextReviewAt, enabled);
      page.search(page.entries);
    }
    page.entries(items);
    markSeen(tab, items);
  };
})();
