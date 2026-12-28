/** The gallery page. It reads the library, workspace and spaces, and hands requests to the chat as unsent drafts. */
import {
  addressOf,
  choose,
  creationDraft,
  filesDraft,
  findMedia,
  handOff,
  hrefOf,
  libraryItem,
  mediaType,
  neighbour,
  parentOf,
  podcastDraft,
  readAddress,
  sizeOf,
  spaceItem,
  VIEWS,
  workspaceItem,
} from "./model.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const q = encodeURIComponent;
const when = (at) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const note = (text, bad) => {
  $("note").textContent = text;
  $("note").className = bad ? "bad" : "";
};
const MAX_EXCERPT = 64 * 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_PAGES = 200;

/** Browser storage that may be switched off or full; the page works without it. */
const remember = (storage, key, value) => {
  try {
    window[storage].setItem(key, value);
  } catch {}
};
const recall = (storage, key) => {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
};

// ---- Server ----

async function send(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error("Couldn’t reach Zorro. Try again.");
  }
  if (response.ok) return response;
  const problem = await response.json().catch(() => ({}));
  throw Object.assign(new Error(problem.error || "Something went wrong."), {
    // No plugin serves the address, as opposed to a plugin saying that something is missing.
    absent: response.status === 404 && !problem.error,
  });
}
const read = async (path) => (await send(path)).json();
const post = (path, body) =>
  send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const listFolder = (path) => read(`/workspace/list?path=${q(path)}`);

/** One action at a time per button, with failures shown at the bottom of the page. */
const run = (task) => async (event) => {
  event?.preventDefault?.();
  const target = event?.submitter ?? event?.currentTarget;
  const lock = target instanceof HTMLButtonElement ? target : undefined;
  if (lock) lock.disabled = true;
  try {
    await task(event);
  } catch (error) {
    note(error.message, true);
  }
  if (lock) lock.disabled = false;
};

// ---- State ----

const state = {
  view: "all",
  folder: "",
  tab: "recent",
  layout: recall("localStorage", "zorro:gallery-layout") === "list" ? "list" : "grid",
  selecting: false,
};
const picked = new Map();
/** The library item or workspace file in the reader. */
let current;
let hits = new Map();

const source = (name) => ({ name, items: [], partial: false, status: "loading", error: "", turn: 0 });
const sources = {
  library: source("The library"),
  spaces: source("Spaces"),
  media: source("The workspace"),
  system: source("The workspace"),
};
const READ = {
  library: async () => ({ items: (await read("/library")).items.map(libraryItem) }),
  spaces: async () => ({ items: (await read("/spaces/list")).spaces.map(spaceItem) }),
  media: () => findMedia(listFolder),
  system: async () => {
    const { entries, truncated } = await listFolder(state.folder);
    return { items: entries.map(workspaceItem), partial: truncated };
  },
};
const NEEDS = {
  all: ["library", "spaces", "media"],
  spaces: ["spaces"],
  documents: ["library"],
  images: ["library", "media"],
  videos: ["library", "media"],
  podcasts: ["library", "media"],
  system: ["system"],
};

async function load(name) {
  const from = sources[name];
  const turn = ++from.turn;
  const before = JSON.stringify([from.status, from.error, from.partial, from.items]);
  let next;
  try {
    next = { partial: false, status: "ready", error: "", ...(await READ[name]()) };
  } catch (error) {
    next = { items: [], partial: false, status: error.absent ? "off" : "failed", error: error.message };
  }
  if (turn !== from.turn) return;
  Object.assign(from, next);
  // Redrawing an unchanged list could swallow the click that brought the window back.
  if (JSON.stringify([from.status, from.error, from.partial, from.items]) !== before) draw();
}
const refresh = (names = NEEDS[state.view]) => Promise.all(names.map(load));

const query = () => $("find").value.trim();
const itemsOf = (view) => NEEDS[view].flatMap((name) => sources[name].items);
const shownItems = () =>
  choose(itemsOf(state.view), { ...state, query: query(), hits: new Set(hits.keys()) });
const allImages = () => choose(itemsOf("images"), { view: "images" });

// ---- Previews ----

// Kept while the page is open: files are sent uncached, so a new picture on every redraw would load them again.
const previews = new Map();
const glyph = (text) => el("span", { className: "glyph", textContent: text });
const excerpts = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    excerpts.unobserve(target);
    send(target.dataset.source)
      .then((response) => response.text())
      .then((text) => target.replaceChildren(el("div", { className: "excerpt", textContent: text.slice(0, 600) })))
      // The glyph stays.
      .catch(() => {});
  }
});
function previewOf(item) {
  const key = `${item.key}@${item.stamp}`;
  const known = previews.get(key);
  if (known) return known;
  const mark = glyph(item.icon || (item.type === "folder" ? "📁" : item.label));
  const box = el("span", { className: `preview ${item.kind}` }, mark);
  box.setAttribute("aria-hidden", "true");
  if (item.preview) {
    const image = el("img", { alt: "", loading: "lazy", src: item.preview });
    image.onerror = () => image.replaceWith(mark);
    box.replaceChildren(image);
  } else if (["text", "markdown"].includes(item.type) && item.size <= MAX_EXCERPT) {
    box.dataset.source = item.sourceText;
    excerpts.observe(box);
  }
  previews.set(key, box);
  return box;
}

// ---- Browsing ----

const aboutItem = (item) =>
  [item.label, item.source === "spaces" || item.type === "folder" ? "" : sizeOf(item.size), when(item.at)]
    .filter(Boolean)
    .join(" · ");

function toggle(item) {
  if (!item.selectable) return;
  if (!picked.delete(item.key)) picked.set(item.key, item);
  draw();
}
function card(item) {
  const about = el(
    "span",
    { className: "about" },
    el("strong", { textContent: item.title, title: item.title }),
    el("small", { textContent: aboutItem(item) }),
  );
  if (hits.get(item.key)) about.append(el("small", { textContent: hits.get(item.key) }));
  const href = hrefOf(item, state);
  const open = el(href ? "a" : "span", { className: "open", ...(href ? { href } : {}) }, previewOf(item), about);
  open.dataset.key = item.key;
  open.onclick = (event) => {
    if (!state.selecting || item.type === "folder") return;
    event.preventDefault();
    toggle(item);
  };
  const row = el("li", { className: picked.has(item.key) ? "card chosen" : "card" });
  if (state.selecting && item.selectable) {
    const box = el("input", { type: "checkbox", checked: picked.has(item.key), onchange: () => toggle(item) });
    box.setAttribute("aria-label", `Select ${item.title}`);
    box.dataset.pick = item.key;
    row.append(el("label", { className: "pick" }, box));
  }
  row.append(open);
  return row;
}

function crumbs() {
  const parts = state.folder ? state.folder.split("/") : [];
  const step = (name, folder) =>
    el("button", { type: "button", textContent: name, onclick: () => go({ view: "system", folder }) });
  $("crumbs").replaceChildren(
    step("System files", ""),
    ...parts.flatMap((part, i) => ["/", step(part, parts.slice(0, i + 1).join("/"))]),
  );
}

/** What to say when nothing is listed, or when only part of it could be. */
function describe(count) {
  const from = NEEDS[state.view].map((name) => sources[name]);
  const problems = from.flatMap(({ name, status, error, partial }) => {
    if (status === "failed") return [`${name}: ${error}`];
    if (status === "off" && state.view !== "all") return [`${name} ${name === "Spaces" ? "are" : "is"} not available.`];
    return partial ? [`${name} is large, so not everything in it is listed here.`] : [];
  });
  $("problem").hidden = !problems.length;
  $("problem").textContent = problems.join(" ");
  $("empty").hidden = count > 0 || problems.length > 0;
  $("empty").textContent = from.some(({ status }) => status === "loading")
    ? "Loading…"
    : query()
      ? "Nothing matches."
      : "Nothing here yet.";
}

function press(group, key, value) {
  for (const button of $(group).children) button.setAttribute("aria-pressed", String(button.dataset[key] === value));
}

function draw() {
  for (const link of $("library").querySelectorAll("a")) {
    if (link.dataset.view === state.view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const { view } = state;
  const outside = (...views) => !views.includes(view);
  $("heading").textContent = VIEWS[view];
  $("newImage").hidden = outside("all", "images");
  $("newVideo").hidden = outside("all", "videos");
  $("newPodcast").hidden = outside("all", "podcasts");
  $("manage").hidden = outside("documents");
  $("workspace").hidden = $("crumbs").hidden = outside("system");
  $("tabs").hidden = view === "system";
  $("select").hidden = view === "spaces";
  if (view === "system") crumbs();
  press("tabs", "tab", state.tab);
  press("layout", "layout", state.layout);
  $("select").setAttribute("aria-pressed", String(state.selecting));

  // A file that is gone can no longer be acted on.
  const present = new Map(itemsOf(view).map((item) => [item.key, item]));
  for (const key of picked.keys()) {
    if (present.has(key)) picked.set(key, present.get(key));
    else picked.delete(key);
  }
  $("picked").hidden = !state.selecting;
  $("count").textContent = `${picked.size} selected`;
  for (const id of ["downloadPicked", "askPicked", "trashPicked"]) $(id).disabled = !picked.size;

  const items = shownItems();
  const { key, pick } = $("cards").contains(document.activeElement) ? document.activeElement.dataset : {};
  $("cards").className = state.layout;
  $("cards").replaceChildren(...items.map(card));
  focusCard(key, pick);
  describe(items.length);
  if (current) drawFilm();
}
function focusCard(key, pick) {
  if (!key && !pick) return;
  for (const node of $("cards").querySelectorAll("a, input"))
    if ((key && node.dataset.key === key) || (pick && node.dataset.pick === pick)) node.focus();
}

function stopSelecting() {
  state.selecting = false;
  picked.clear();
}
for (const button of $("tabs").children)
  button.onclick = () => {
    state.tab = button.dataset.tab;
    draw();
  };
for (const button of $("layout").children)
  button.onclick = () => {
    state.layout = button.dataset.layout;
    remember("localStorage", "zorro:gallery-layout", state.layout);
    draw();
  };
$("select").onclick = () => {
  if (state.selecting) stopSelecting();
  else state.selecting = true;
  draw();
};

// Titles match at once; what is written inside library files follows from the server.
let searching;
$("find").oninput = () => {
  clearTimeout(searching);
  hits = new Map();
  draw();
  const words = query();
  if (words.length < 2 || !NEEDS[state.view].includes("library")) return;
  searching = setTimeout(async () => {
    try {
      const { items } = await read(`/library/search?q=${q(words)}`);
      if (query() !== words) return;
      hits = new Map(items.map((item) => [`library:${item.id}`, item.snippet ?? ""]));
      draw();
    } catch (error) {
      note(error.message, true);
    }
  }, 250);
};

// ---- Acting on files ----

function confirmTrash(question) {
  const box = $("confirm");
  $("question").textContent = question;
  box.returnValue = "";
  return new Promise((done) => {
    box.onclose = () => done(box.returnValue === "ok");
    box.showModal();
  });
}
$("confirmForm").onsubmit = (event) => {
  event.preventDefault();
  $("confirm").close("ok");
};
$("cancelConfirm").onclick = () => $("confirm").close("");

/** Moves files to the trash of the plugin that keeps them. Resolves to whether any went. */
async function moveToTrash(items) {
  const what = items.length === 1 ? `“${items[0].title}”` : `${items.length} files`;
  if (!(await confirmTrash(`Move ${what} to the trash? You can restore them from Files or Workspace.`))) return false;
  const failed = [];
  for (const item of items) {
    try {
      if (item.source === "library") await post("/library/delete", { id: item.id });
      else await post("/workspace/trash", { path: item.path });
      picked.delete(item.key);
    } catch (error) {
      failed.push(`${item.title}: ${error.message}`);
    }
  }
  const moved = items.length - failed.length;
  note(failed.length ? `Not moved. ${failed.join("; ")}` : "Moved to the trash.", failed.length > 0);
  await refresh();
  return moved > 0;
}
function download(items) {
  for (const item of items) {
    const link = el("a", { href: item.download, download: "" });
    document.body.append(link);
    link.click();
    link.remove();
  }
}
$("downloadPicked").onclick = () => download([...picked.values()]);
$("askPicked").onclick = run(() => handOff(filesDraft([...picked.values()]), window));
$("trashPicked").onclick = async () => {
  if (await moveToTrash([...picked.values()])) {
    if (!picked.size) stopSelecting();
    draw();
  }
};

// ---- Reader ----

let reading = 0;
let release = () => {};
const message = (text) => el("p", { className: "dim", textContent: text });
const noPreview = () => message("There is no preview for this kind of file. Download it to open it.");

async function libraryFile(id) {
  const { item, versions } = await read(`/library/history?id=${q(id)}`);
  return { ...libraryItem(item), pages: versions.find(({ version }) => version === item.version)?.pages };
}
async function workspaceFile(path) {
  const { entries } = await listFolder(parentOf(path));
  const entry = entries.find((candidate) => candidate.path === path && candidate.kind === "file");
  if (!entry) throw new Error("That file is no longer in the workspace.");
  return workspaceItem(entry);
}

function frame(item, permissions) {
  const node = el("iframe", { title: `Preview of ${item.title}` });
  if (permissions !== undefined) node.setAttribute("sandbox", permissions);
  node.src = item.view;
  return node;
}
function picture(src, alt, className = "") {
  const image = el("img", { alt, className, loading: className ? "lazy" : "eager", src });
  image.onerror = () => image.replaceWith(message("This picture could not be shown. Download the file instead."));
  return image;
}
function pdfPages(item) {
  if (!item.pages) return [message("This PDF could not be read here. Download it to open it.")];
  const count = Math.min(item.pages, MAX_PAGES);
  const pages = Array.from({ length: count }, (_, i) =>
    picture(item.preview.replace(/page=1$/, `page=${i + 1}`), `Page ${i + 1} of ${item.pages}`, "page"),
  );
  return count < item.pages ? [...pages, message(`Only the first ${count} pages are shown.`)] : pages;
}
async function player(item, signal) {
  const type = mediaType(item.ext);
  const response = await send(item.download, { signal });
  const url = URL.createObjectURL(new Blob([await response.blob()], { type }));
  // The reader may have moved on while the last bytes came in.
  if (signal.aborted) {
    URL.revokeObjectURL(url);
    return undefined;
  }
  const media = el(type.startsWith("video/") ? "video" : "audio", { controls: true, src: url });
  media.setAttribute("aria-label", item.title);
  media.onerror = () => media.replaceWith(message("This browser can’t play this file. Download it instead."));
  signal.addEventListener("abort", () => {
    media.onerror = null;
    media.removeAttribute("src");
    URL.revokeObjectURL(url);
  });
  return media;
}
async function plainText(item, signal) {
  if (item.size > MAX_TEXT) return noPreview();
  const bytes = await (await send(item.download, { signal })).arrayBuffer();
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return el("pre", { textContent: text });
  } catch {
    // Not text.
  }
  return noPreview();
}
async function contentOf(item, signal) {
  if (item.kind === "images") return [picture(item.view, item.title)];
  if (mediaType(item.ext) && item.kind !== "documents") {
    $("stage").replaceChildren(message("Loading…"));
    return [await player(item, signal)].filter(Boolean);
  }
  if (item.source === "library") {
    if (item.type === "pdf") return pdfPages(item);
    if (item.type === "file") return [noPreview()];
    return [frame(item, item.type === "markdown" ? "allow-popups allow-popups-to-escape-sandbox" : "")];
  }
  // Browsers cannot start their PDF viewer in a sandboxed frame.
  if (item.ext === "pdf") return [frame(item)];
  if (item.ext === "html" || item.ext === "htm") return [frame(item, "")];
  return [await plainText(item, signal)];
}

function closeReader() {
  if ($("reader").hidden) return;
  const { key } = current ?? {};
  reading++;
  release();
  current = undefined;
  $("stage").replaceChildren();
  $("reader").hidden = true;
  $("browse").hidden = false;
  document.title = "Gallery · Zorro";
  focusCard(key);
}
async function openReader(place) {
  const mine = ++reading;
  const control = new AbortController();
  release();
  release = () => control.abort();
  if ($("reader").hidden) {
    $("title").textContent = "Opening…";
    $("meta").textContent = "";
    $("actions").hidden = $("film").hidden = true;
    $("reader").hidden = false;
    $("browse").hidden = true;
    $("back").focus();
  }
  let found = false;
  $("back").href = addressOf({ view: place.view, folder: place.folder });
  try {
    const item = await (place.id ? libraryFile(place.id) : workspaceFile(place.path));
    if (mine !== reading) return;
    found = true;
    current = item;
    document.title = `${item.title} · Zorro`;
    $("title").textContent = item.title;
    $("meta").textContent = [aboutItem(item), item.pages ? `${item.pages} pages` : ""].filter(Boolean).join(" · ");
    $("actions").hidden = false;
    $("edit").hidden = item.kind !== "images" && item.kind !== "videos";
    $("manageOne").textContent = item.source === "library" ? "Open in Files" : "Open in Workspace";
    $("manageOne").href =
      item.source === "library" ? `/files#${q(item.id)}` : `/workspace#${q(parentOf(item.path))}`;
    $("download").href = item.download;
    $("stage").className = item.kind === "images" ? "picture" : "";
    drawFilm();
    const content = await contentOf(item, control.signal);
    if (mine === reading) $("stage").replaceChildren(...content);
  } catch (error) {
    if (mine !== reading) return;
    $("stage").className = "";
    $("stage").replaceChildren(message(error.message));
    if (found) return;
    // Without the file itself there is nothing to act on.
    current = undefined;
    $("title").textContent = "Not available";
    $("meta").textContent = "";
    $("actions").hidden = $("film").hidden = true;
  }
}

/** The pictures around the open one. */
const film = () => {
  const images = allImages();
  return images.some(({ key }) => key === current.key) ? images : [current, ...images];
};
const thumbs = new Map();
function drawFilm() {
  const images = current.kind === "images" ? film() : [];
  $("film").hidden = images.length < 2;
  if ($("film").hidden) return;
  const focused = $("strip").contains(document.activeElement);
  $("strip").replaceChildren(
    ...images.map((item) => {
      const key = `${item.key}@${item.stamp}`;
      const link = thumbs.get(key) ?? el("a", {}, el("img", { alt: item.title, loading: "lazy", src: item.preview }));
      thumbs.set(key, link);
      link.href = hrefOf(item, state);
      link.onclick = (event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        turnTo(item);
      };
      if (item.key === current.key) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
      return link;
    }),
  );
  const chosen = $("strip").querySelector("[aria-current]");
  chosen?.scrollIntoView({ block: "nearest", inline: "center" });
  if (focused) chosen?.focus();
}
/** Looking through pictures is one step in the browser's history, so Back returns to the list. */
function turnTo(item) {
  history.replaceState(null, "", hrefOf(item, state));
  route();
}
const step = (by) => {
  const next = current?.kind === "images" && neighbour(film(), current.key, by);
  if (next) turnTo(next);
};
$("previous").onclick = () => step(-1);
$("next").onclick = () => step(1);
addEventListener("keydown", (event) => {
  if (!current || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target.closest?.("input, textarea, select, dialog, video, audio")) return;
  if (event.key === "ArrowLeft") step(-1);
  else if (event.key === "ArrowRight") step(1);
  else if (event.key === "Escape") go({ view: state.view, folder: state.folder });
});
$("ask").onclick = run(() => handOff(filesDraft([current]), window));
$("edit").onclick = () => compose(current.kind === "videos" ? "video" : "image", current);
$("trash").onclick = async () => {
  const item = current;
  if ((await moveToTrash([item])) && current === item) go({ view: state.view, folder: state.folder });
};

// ---- Drafts for images and videos ----

const DRAFTS = "zorro:gallery-drafts";
/** The draft on show: a new image or video, or an edit of `target`. */
let drafting;
const slotOf = ({ medium, target }) => (target ? `edit ${target.key}` : medium);
function storedDrafts() {
  try {
    return { ...JSON.parse(recall("sessionStorage", DRAFTS) ?? "{}") };
  } catch {
    return {};
  }
}
const fields = () => ({
  description: $("description").value,
  shape: $("shape").value,
  seconds: $("seconds").value,
});
const draftText = () => creationDraft({ ...drafting, ...fields() });

function drawDraft() {
  const text = draftText();
  $("bubble").hidden = !text;
  $("draftText").textContent = text;
  $("continue").disabled = !text;
}
function keepDraft() {
  const drafts = storedDrafts();
  if ($("description").value) drafts[slotOf(drafting)] = fields();
  else delete drafts[slotOf(drafting)];
  remember("sessionStorage", DRAFTS, JSON.stringify(drafts));
  drawDraft();
}
function compose(medium, target) {
  drafting = { medium, target };
  const { description = "", shape = "", seconds = "" } = storedDrafts()[slotOf(drafting)] ?? {};
  $("description").value = description;
  $("shape").value = shape;
  $("seconds").value = seconds;
  $("composerTitle").textContent = `${target ? "Edit" : "New"} ${medium}`;
  $("description").placeholder = target ? "What should change?" : `Describe the ${medium}`;
  $("options").hidden = Boolean(target);
  $("lengthField").hidden = medium !== "video";
  $("target").hidden = !target;
  $("target").replaceChildren(
    ...(target?.preview ? [el("img", { alt: "", src: target.preview })] : []),
    el("strong", { textContent: target?.title ?? "" }),
  );
  $("composer").hidden = false;
  drawDraft();
  $("description").focus();
}
function clearDraft() {
  $("composerForm").reset();
  keepDraft();
}
$("newImage").onclick = () => compose("image");
$("newVideo").onclick = () => compose("video");
$("composerForm").oninput = keepDraft;
$("discard").onclick = () => {
  clearDraft();
  $("description").focus();
};
$("closeComposer").onclick = () => {
  $("composer").hidden = true;
};
$("composerForm").onsubmit = (event) => {
  event.preventDefault();
  try {
    handOff(draftText(), window);
    // The chat has it now.
    clearDraft();
  } catch (error) {
    note(error.message, true);
  }
};

// ---- Podcasts ----

const podcastText = () => podcastDraft({ topic: $("topic").value, cadence: $("cadence").value });
const checkPodcast = () => {
  $("podcastGo").disabled = !podcastText();
};
$("newPodcast").onclick = () => {
  $("podcastForm").reset();
  checkPodcast();
  $("podcast").showModal();
};
$("podcastForm").oninput = checkPodcast;
$("cancelPodcast").onclick = () => $("podcast").close();
$("podcastForm").onsubmit = (event) => {
  event.preventDefault();
  const text = podcastText();
  if (!text) return;
  $("podcast").close();
  try {
    handOff(text, window);
  } catch (error) {
    note(error.message, true);
  }
};

// ---- Moving around ----

const plainClick = (event) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

function route() {
  const place = readAddress(location.search);
  if (place.view !== state.view || place.folder !== state.folder) {
    stopSelecting();
    clearTimeout(searching);
    $("find").value = "";
    hits = new Map();
    if (place.folder !== state.folder || place.view === "system")
      Object.assign(sources.system, { items: [], status: "loading" });
  }
  state.view = place.view;
  state.folder = place.folder;
  if (place.id || place.path) openReader(place);
  else closeReader();
  draw();
  // The filmstrip shows every picture, whichever view it was opened from.
  refresh(place.id || place.path ? [...new Set([...NEEDS[state.view], ...NEEDS.images])] : undefined);
}
function go(place) {
  history.pushState(null, "", addressOf(place));
  route();
}
document.addEventListener("click", (event) => {
  const link = event.target.closest?.("a");
  if (!link || event.defaultPrevented || !plainClick(event) || link.target || link.hasAttribute("download")) return;
  const to = new URL(link.href);
  if (to.origin !== location.origin || to.pathname !== "/gallery") return;
  event.preventDefault();
  note("");
  go(readAddress(to.search));
});
addEventListener("popstate", route);
// Everything but the walk through the workspace, which takes many requests.
addEventListener("focus", () => {
  refresh(NEEDS[state.view].filter((name) => name !== "media"));
});

/** Leaves out links to pages that no plugin serves. HEAD asks without loading them. */
for (const link of $("rail").querySelectorAll("a")) {
  const { pathname } = new URL(link.href);
  if (["/", "/desk", "/gallery"].includes(pathname)) continue;
  fetch(pathname, { method: "HEAD" }).then(
    ({ status }) => {
      link.hidden = status === 404;
    },
    () => {},
  );
}
route();
