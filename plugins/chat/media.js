/**
 * Attachments on the chat page: choosing, uploading and showing them.
 *
 * With the page this shares:
 *   window.zorroAttachments   ids of the uploaded files that go with the next message. The page sends them; only a
 *                             `zorro-sent` event takes them off, so a failed send keeps them for the retry.
 *   zorro-sent                a message was accepted. `detail.attachments` may list its ids.
 *   zorro-event               messages from the server, whose `attachments` are shown once the page has drawn them.
 *
 * Load this right before the script that opens the event stream, so it sees the first history.
 */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const form = $("form"), text = $("text"), go = $("go"), log = $("log");
  if (!form || !text || !go || !log || $("media")) return;

  const el = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const size = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  const link = (kind, id) => `/media/${kind}?id=${encodeURIComponent(id)}`;
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const SHOWN_IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"];

  async function call(path, body) {
    const response = await fetch(path, body && {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  }
  async function describe(ids) {
    return (await call(`/media/info?ids=${ids.join(",")}`)).items;
  }

  // ---- Interface ----

  document.head.append(el("style", { textContent: `
    #media { max-width: 732px; width: 100%; margin: 0 auto; padding: 0 16px; font-size: 14px; }
    #media ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 8px; max-height: 30dvh; overflow-y: auto; }
    #media li { display: flex; align-items: center; gap: 8px; max-width: 100%; margin-top: 8px; padding: 4px 4px 4px 8px;
      border: 1px solid var(--line); border-radius: 12px; }
    #media li.bad { border-color: var(--go); }
    #media li img { width: 40px; height: 40px; object-fit: cover; border-radius: 8px; flex: none; }
    #media li div { min-width: 0; }
    #media li strong { display: block; font-weight: 600; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #media li span { display: block; color: var(--dim); max-width: 260px; overflow-wrap: anywhere; }
    #media li.bad span { color: var(--go); }
    #media button, #media-add { color: var(--fg); background: transparent; }
    #media button { min-width: 44px; min-height: 44px; padding: 0 8px; font-size: 14px; align-self: center; }
    #media-status { margin: 0; color: var(--go); } #media-status:not(:empty) { padding: 6px 0; }
    #media-add { width: 44px; padding: 0; flex: none; border: 1px solid var(--line);
      display: inline-flex; align-items: center; justify-content: center; }
    body.media-drop form { outline: 3px dashed var(--go); outline-offset: -4px; border-radius: 16px; }
    .media-shown { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; white-space: normal; }
    .media-shown figure { margin: 0; max-width: 100%; }
    .media-shown img { display: block; width: 180px; height: 180px; object-fit: cover; border-radius: 12px; background: var(--line); }
    .media-shown video { display: block; width: min(320px, 100%); aspect-ratio: 16 / 9; border-radius: 12px; background: #000; }
    .media-shown audio { display: block; width: min(300px, 100%); }
    .media-shown figcaption { font-size: 13px; color: var(--dim); max-width: 320px; overflow-wrap: anywhere; }
    .media-shown a { display: inline-block; padding: 4px 0; }` }));

  const list = el("ul", { id: "media-list" });
  const status = el("p", { id: "media-status" });
  status.setAttribute("role", "status");
  const tray = el("section", { id: "media" }, list, status);
  tray.setAttribute("aria-label", "Attachments");
  form.before(tray);

  // No `accept`: phones then offer the camera, the photo library and files alike.
  const picker = el("input", { id: "media-files", type: "file", multiple: true, hidden: true });
  picker.setAttribute("aria-label", "Files to attach");
  const addButton = el("button", { id: "media-add", type: "button", title: "Attach files" });
  addButton.setAttribute("aria-label", "Attach files");
  addButton.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5l-8.2 8.2a5.3 5.3 0 0 1-7.5-7.5l8.6-8.6a3.5 3.5 0 0 1 5 5l-8.5 8.5a1.8 1.8 0 0 1-2.5-2.5l7.7-7.7"/></svg>';
  form.prepend(addButton, picker);
  addButton.onclick = () => picker.click();
  picker.onchange = () => {
    const files = [...picker.files];
    picker.value = ""; // so the same file can be chosen again
    add(files);
  };

  const say = (message) => { status.textContent = message; };

  // ---- The next message's attachments ----

  /** { file, name, size, id, state: waiting | uploading | preparing | ready | failed, problem, node, ... } */
  let items = [];
  /** The ids that went with the message now being sent. */
  let sending = [];
  let busy = false;

  /** Everything else follows from `items`: what the page sends, and what survives a reload. */
  function publish() {
    window.zorroAttachments = items.filter((item) => item.state === "ready").map((item) => item.id);
    try {
      sessionStorage.setItem("zorro.media", JSON.stringify(items.flatMap((item) => item.id ? [item.id] : [])));
    } catch {
      // Storage is blocked: the attachments last until the page closes.
    }
  }
  function set(item, state, changes = {}) {
    const moved = item.state !== state;
    Object.assign(item, { state }, changes);
    const recording = item.kind === "audio" || item.kind === "video";
    item.node.classList.toggle("bad", state === "failed");
    item.detail.textContent = {
      waiting: "Waiting…",
      uploading: `Uploading ${item.progress ?? 0}%`,
      preparing: recording ? "Transcribing…" : "Reading…",
      ready: item.problem || size(item.size),
      failed: item.problem,
    }[state];
    item.retry.hidden = state !== "failed" || !item.file;
    if (moved) publish(); // not for every step of the progress
  }
  /** Shows an item. It keeps its elements for life, so an update never moves the focus. */
  function show(item) {
    item.detail = el("span");
    item.retry = el("button", { type: "button", textContent: "Retry", onclick: () => { set(item, "waiting"); pump(); } });
    item.retry.setAttribute("aria-label", `Retry ${item.name}`);
    const remove = el("button", { type: "button", textContent: "✕", onclick: () => cancel(item) });
    remove.setAttribute("aria-label", `Remove ${item.name}`);
    item.node = el("li", {});
    if (item.preview) item.node.append(el("img", { src: item.preview, alt: "", onerror() { this.remove(); } }));
    item.node.append(el("div", {}, el("strong", { textContent: item.name, title: item.name }), item.detail), item.retry, remove);
    items.push(item);
    list.append(item.node);
  }
  function drop(item) {
    items = items.filter((other) => other !== item);
    item.node.remove();
    if (item.file && item.preview) URL.revokeObjectURL(item.preview);
  }
  function cancel(item) {
    if (go.disabled && sending.includes(item.id)) return say("That file is being sent.");
    drop(item);
    publish();
    say("");
    item.request?.abort();
    // The server keeps it when a message did use it after all.
    if (item.id) call("/media/delete", { id: item.id }).catch(() => {});
    addButton.focus();
  }

  let known; // the server's limits, asked for once
  const limits = () => (known ??= call("/media/limits").catch((error) => {
    known = undefined;
    throw error;
  }));

  function add(files) {
    say("");
    for (const file of files) {
      const item = { file, name: file.name || "file", size: file.size };
      if (SHOWN_IMAGES.includes(file.type)) item.preview = URL.createObjectURL(file);
      show(item);
      set(item, "waiting");
    }
    pump();
  }

  // One upload at a time: several at once only slow each other down on a phone.
  let current;
  function pump() {
    if (current) return;
    current = items.find((item) => item.state === "waiting");
    if (!current) return;
    upload(current).finally(() => {
      current = undefined;
      pump();
    });
  }
  async function upload(item) {
    const here = () => items.includes(item);
    set(item, "uploading", { progress: 0, problem: "" });
    try {
      const { maxFile, maxAttachments } = await limits().catch(() => { throw new Error("Can’t reach Zorro."); });
      if (!here()) return;
      if (items.indexOf(item) >= maxAttachments) throw new Error(`A message can have ${maxAttachments} files.`);
      if (!item.file.size) throw new Error("This file is empty.");
      const file = await asJpeg(item.file);
      if (!here()) return;
      if (file.size > maxFile) throw new Error(`Too large. Files can be at most ${size(maxFile)}.`);
      const stored = await transfer(item, file);
      // Removed in the moment between the last byte and the answer.
      if (!here()) return void call("/media/delete", { id: stored.id }).catch(() => {});
      settle(item, stored);
    } catch (error) {
      if (here()) set(item, "failed", { problem: error.message });
    } finally {
      item.request = undefined;
    }
  }
  /** XMLHttpRequest, because fetch cannot report how far an upload is. */
  const transfer = (item, file) => new Promise((resolve, reject) => {
    const request = item.request = new XMLHttpRequest();
    const about = new URLSearchParams({ name: file.name || item.name, size: file.size, type: file.type });
    request.open("POST", `/media/upload?${about}`);
    request.setRequestHeader("content-type", "application/octet-stream");
    request.responseType = "json";
    request.upload.onprogress = ({ loaded, total }) => {
      if (total && items.includes(item)) set(item, "uploading", { progress: Math.floor((loaded / total) * 100) });
    };
    request.onload = () => {
      const stored = request.response?.item;
      if (request.status === 200 && stored) return resolve(stored);
      reject(new Error(request.response?.error ?? (request.status === 401 ? "Sign in again, then retry."
        : request.status === 413 ? "Too large for the server." : "The upload failed.")));
    };
    request.onerror = () => reject(new Error("The connection was lost."));
    request.onabort = () => reject(new Error("Cancelled."));
    request.send(file);
  });
  /** Follows a stored attachment until the server has read it. */
  function settle(item, stored) {
    const { id, name, kind, problem, status: state } = stored;
    set(item, state, { id, name, kind, problem, size: stored.size });
    if (state === "preparing") void follow(item);
  }
  async function follow(item) {
    while (items.includes(item)) {
      await pause(1500);
      let found;
      try {
        found = await describe([item.id]);
      } catch {
        continue; // offline for a moment
      }
      if (!items.includes(item)) return;
      if (!found.length) return set(item, "failed", { id: undefined, problem: "No longer available." });
      if (found[0].status === "ready") return settle(item, found[0]);
    }
  }
  /** iPhone photos: Safari can open HEIC, most models and other browsers cannot. */
  async function asJpeg(file) {
    if (!/^image\/hei[cf]/.test(file.type) && !/\.hei[cf]$/i.test(file.name)) return file;
    try {
      const picture = await createImageBitmap(file);
      const scale = Math.min(1, 4096 / Math.max(picture.width, picture.height));
      const canvas = el("canvas", { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) });
      canvas.getContext("2d").drawImage(picture, 0, 0, canvas.width, canvas.height);
      picture.close();
      const jpeg = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.9));
      return jpeg ? new File([jpeg], `${file.name.replace(/\.\w+$/, "")}.jpg`, { type: "image/jpeg" }) : file;
    } catch {
      return file; // this browser cannot open it either: send the original
    }
  }

  // ---- Sending ----

  // Runs before the page's own handler, which would send the message without the files that are not there yet.
  document.addEventListener("submit", (event) => {
    if (event.target !== form || go.disabled) return; // the page ignores a submit while one is under way
    if (busy && !text.value.trim()) return; // that is the Stop button
    const failed = items.find((item) => item.state === "failed");
    if (failed || items.some((item) => item.state !== "ready")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return say(failed ? `Retry or remove ${failed.name} first.` : "Wait until your files are ready, then send.");
    }
    say("");
    sending = [...window.zorroAttachments];
  }, true);

  // Only what went with that message: files added while it was on its way belong to the next one.
  window.addEventListener("zorro-sent", ({ detail }) => {
    const sent = Array.isArray(detail?.attachments) ? detail.attachments : sending;
    for (const item of items.filter((item) => item.id && sent.includes(item.id))) drop(item);
    sending = [];
    publish();
  });

  window.addEventListener("beforeunload", (event) => {
    if (items.some((item) => item.state === "waiting" || item.state === "uploading")) event.preventDefault();
  });

  text.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    // Office programs put a picture of the text next to it.
    if (!files.length || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    add(files);
  });
  const dragging = (event) => event.dataTransfer?.types.includes("Files");
  document.addEventListener("dragover", (event) => {
    if (!dragging(event)) return;
    event.preventDefault();
    document.body.classList.add("media-drop");
  });
  document.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) document.body.classList.remove("media-drop");
  });
  document.addEventListener("drop", (event) => {
    if (!dragging(event)) return;
    event.preventDefault();
    document.body.classList.remove("media-drop");
    add([...event.dataTransfer.files]);
  });

  /** Brings back what was attached before a reload, unless it was sent after all. */
  async function restore() {
    let ids = [];
    try {
      ids = JSON.parse(sessionStorage.getItem("zorro.media") ?? "[]");
    } catch {
      // Nothing to bring back.
    }
    if (!Array.isArray(ids) || !ids.length) return;
    const found = await describe(ids).catch(() => []);
    for (const stored of found) {
      if (stored.sent) continue;
      const item = { name: stored.name, size: stored.size };
      if (SHOWN_IMAGES.includes(stored.type)) item.preview = link("view", stored.id);
      show(item);
      settle(item, stored);
    }
  }

  // ---- Attachments of messages ----

  const attached = new Map(); // message id -> attachment ids
  const details = new Map(); // attachment id -> promise of what the server says about it

  /** Asks for all unknown attachments together, in the order they appear. */
  function learn(ids) {
    const fresh = [...new Set(ids)].filter((id) => !details.has(id));
    for (let start = 0; start < fresh.length; start += 50) {
      const batch = fresh.slice(start, start + 50);
      const answer = describe(batch);
      for (const id of batch)
        details.set(id, answer.then((found) => found.find((info) => info.id === id)).catch(() => {
          details.delete(id); // ask again next time
          return { id, name: "Attachment", kind: "file" };
        }));
    }
  }
  function draw(info) {
    if (!info) return el("figure", {}, el("figcaption", { textContent: "This attachment is no longer available." }));
    const { id, name, kind, type } = info;
    const view = link("view", id);
    const caption = (label) =>
      el("figcaption", {}, el("a", { href: link("file", id), textContent: label, download: name }), info.size ? ` · ${size(info.size)}` : "");
    if (SHOWN_IMAGES.includes(type)) {
      const image = el("img", { loading: "lazy", alt: name, src: view });
      return el("figure", {}, el("a", { href: view, target: "_blank", rel: "noopener" }, image), caption("Download"));
    }
    if (kind === "audio" || kind === "video") {
      const player = el(kind, { controls: true, preload: "metadata", playsInline: true, src: view });
      player.setAttribute("aria-label", name);
      return el("figure", {}, player, caption(name));
    }
    const figure = el("figure", {}, caption(name));
    if (kind === "text" || type === "application/pdf")
      figure.prepend(el("a", { href: view, target: "_blank", rel: "noopener", textContent: "Open" }));
    return figure;
  }
  /** Adds attachments to the messages on the page that lack them. Safe to call at any time. */
  function decorate() {
    const rows = [...log.querySelectorAll("[data-message]")].filter((row) => attached.has(row.dataset.message) && !row.mediaShown);
    if (!rows.length) return;
    learn(rows.flatMap((row) => attached.get(row.dataset.message)));
    for (const row of rows) {
      row.mediaShown = true;
      const box = el("div", { className: "media-shown" });
      (row.classList.contains("owner") ? row.firstElementChild ?? row : row).append(box);
      void Promise.all(attached.get(row.dataset.message).map((id) => details.get(id))).then((found) => {
        const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        box.append(...found.map(draw));
        if (atEnd) log.scrollTop = log.scrollHeight;
      });
    }
  }
  function note(message) {
    const ids = (Array.isArray(message?.attachments) ? message.attachments : [])
      .map((attachment) => typeof attachment === "string" ? attachment : attachment?.id)
      .filter((id) => typeof id === "string");
    if (ids.length) attached.set(String(message.id), ids);
  }
  window.addEventListener("zorro-event", ({ detail: event }) => {
    if (event?.type === "live") busy = !!event.busy;
    else if (event?.type === "history") event.messages.forEach(note);
    else if (event?.type === "message") note(event.message);
  });
  // The page draws a message after announcing it, and draws all of them again when it reconnects.
  // Watching the rows works whenever that happens.
  new MutationObserver(decorate).observe(log, { childList: true });

  // Not `publish()`: that would forget what `restore` is about to read.
  window.zorroAttachments = [];
  void restore();
})();
