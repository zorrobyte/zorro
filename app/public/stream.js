// Feed and Ideas for the desk: `await window.zorroStream(root, "feed" | "ideas")` fills `root`, or throws when the
// entries cannot be loaded. Nothing here starts any work: the buttons that lead to the chat only prepare a message,
// which the owner sends or discards.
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
      node(block, "summary", `Based on: ${from || "no recorded source"}`);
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

    function brief(saved, nextReviewAt) {
      const block = node(box, "details", undefined, "zs-brief");
      const summary = node(block, "summary");
      const label = (value) => {
        summary.textContent = value ? "Feed brief" : "Feed brief · not set";
      };
      label(saved);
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
          label(result.brief);
          tell(result.brief ? "Brief saved for future reviews." : "Brief cleared.");
        } catch (error) {
          tell(error.message);
        } finally {
          save.disabled = false;
        }
      };
    }

    function openIdea(item) {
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
        "Looking at an idea starts nothing. “Use this idea” puts a message in your chat box, and you decide whether to send it.",
      );
      node(dialog, "h3", "Where it comes from");
      sources(dialog, item);
      const actions = node(dialog, "div", undefined, "zs-actions");
      button(
        actions,
        "Use this idea",
        () => {
          dialog.close();
          return draft(ideaText(item));
        },
        "main",
      );
      button(actions, "Close", () => dialog.close());
      dialog.onclick = (event) => {
        if (event.target === dialog) dialog.close();
      };
      dialog.onclose = () => dialog.remove();
      dialog.showModal();
    }

    function empty(parent) {
      const block = node(parent, "article");
      node(block, "h2", "Nothing here yet");
      node(block, "p", "New entries appear after Zorro has enough information to complete a review.");
    }

    function entries(items) {
      const slots = new Map();
      let selected;
      let filters;
      let chips = [];
      const mark = () => {
        for (const { key, chip } of chips) chip.setAttribute("aria-pressed", String(key === selected));
      };
      const list = node(box, "div", undefined, tab === "ideas" ? "zs-list zs-ideas" : "zs-list");
      const refresh = () => {
        if (!slots.size) {
          filters?.remove();
          list.replaceChildren();
          empty(list);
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

      /** Shows an entry in its place in the list and returns its main button. */
      function fill(el, item) {
        el.replaceChildren();
        const card = node(el, "article");
        const meta = node(card, "small", `${tab === "ideas" ? categoryName(item.category) : kinds[item.kind]} · `);
        time(meta, item.at);
        node(card, "h2", item.title);
        node(card, "p", item.text);
        const actions = node(card, "div", undefined, "zs-actions");
        const main =
          tab === "ideas"
            ? button(actions, "View idea", () => openIdea(item), "main")
            : button(actions, "Discuss in chat", () => draft(discussText(item)), "main");
        heart(actions, item);
        button(actions, "Dismiss", async () => {
          await api("/intelligence/dismiss", { id: item.id, dismissed: true });
          el.replaceChildren();
          const gone = node(el, "article");
          node(gone, "small", `Dismissed “${item.title}”`);
          button(gone, "Undo", async () => {
            await api("/intelligence/dismiss", { id: item.id, dismissed: false });
            fill(el, item).focus();
          }).focus();
        });
        provenance(card, item, remove);
        return main;
      }

      for (const item of items) {
        const el = node(list, "div");
        slots.set(item.id, { el, item });
        fill(el, item);
      }

      const used = Object.keys(categories).filter((key) => items.some((item) => item.category === key));
      if (tab === "ideas" && used.length > 1) {
        filters = node(box, "div", undefined, "zs-filters");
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

    return { brief, entries };
  }

  window.zorroStream = async (root, tab) => {
    if (tab !== "feed" && tab !== "ideas") throw Error("Unknown tab.");
    const { items, brief, nextReviewAt } = await api(`/intelligence/stream?tab=${tab}`);
    styles();
    const page = view(root, tab);
    if (tab === "feed") page.brief(brief, nextReviewAt);
    page.entries(items);
  };
})();
