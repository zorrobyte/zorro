/**
 * The gallery page. It reads the library, workspace and spaces. A request goes to the chat as an unsent draft, or for an
 * image or the owner's own script straight to the service that makes it, when the owner presses the button that says so.
 */
import {
  addressOf,
  choose,
  creationDraft,
  filesDraft,
  findMedia,
  handOff,
  handOffPodcast,
  hrefOf,
  libraryItem,
  mediaType,
  neighbour,
  parentOf,
  podcastDraft,
  podcastNotes,
  podcastStep,
  readAddress,
  sampleBody,
  scriptBody,
  scriptNote,
  sizeOf,
  spaceItem,
  VIEWS,
  workspaceItem,
} from "./model.js";
import {
  describeRender,
  directWay,
  evidenceOf,
  isOpen,
  newRequestId,
  recentRenders,
  renderBody,
  setupOf,
  watchRenders,
} from "./renders.js";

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
  drawRenders();
  drawClips();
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
    $("copy").hidden = item.kind !== "images";
    followWithDraft(item);
    $("manageOne").textContent = item.source === "library" ? "Open in Files" : "Open in Workspace";
    $("manageOne").href =
      item.source === "library" ? `/files#${q(item.id)}` : `/workspace#${q(parentOf(item.path))}`;
    $("download").href = item.download;
    $("stage").className = item.kind === "images" ? "picture" : "";
    drawClips();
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
    drawClips();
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
/** The picture as PNG, the one format that every clipboard takes. */
async function pngOf({ view }) {
  const image = new Image();
  image.src = view;
  await image.decode();
  const canvas = el("canvas", { width: image.naturalWidth, height: image.naturalHeight });
  canvas.getContext("2d").drawImage(image, 0, 0);
  const png = await new Promise((done) => canvas.toBlob(done, "image/png"));
  if (!png) throw new Error("There is nothing to copy.");
  return png;
}
$("copy").onclick = run(async () => {
  const item = current;
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
    throw new Error("This browser can’t copy pictures from here. Download it instead.");
  try {
    // The clipboard is asked at once, because some browsers forget the click while the picture loads.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngOf(item) })]);
  } catch {
    throw new Error("The picture could not be copied. Download it instead.");
  }
  note(`Copied “${item.title}”.`);
});
$("trash").onclick = async () => {
  const item = current;
  if ((await moveToTrash([item])) && current === item) go({ view: state.view, folder: state.folder });
};

// ---- Drafts for images and videos ----

const DRAFTS = "zorro:gallery-drafts";
/**
 * The draft on show: a new image or video, or an edit of `target`. `attempt` names a direct request that may have
 * arrived although its answer did not, so that pressing again cannot make a second image.
 */
let drafting;
/** A direct request is on its way to the server. */
let making = false;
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
  $("continue").disabled = !text || making;
  $("description").readOnly = making;
  $("shape").disabled = making;

  const rendering = renders.state();
  const direct = directWay(drafting, rendering);
  $("direct").textContent = direct.text;
  $("makeNow").hidden = !direct.possible;
  $("makeNow").disabled = making || !renderBody({ ...drafting, ...fields() });
  $("makeNow").textContent = drafting.target ? "Make edited copy now" : "Make image now";
  $("makeNow").setAttribute("aria-busy", String(making));
  const setup = drafting.medium === "image" ? setupOf(rendering, sources.library.status === "off") : undefined;
  $("setup").hidden = !setup;
  $("setupSteps").replaceChildren(...(setup?.steps ?? []).map((step) => el("li", { textContent: step })));
  $("setupConfig").textContent = setup?.config ?? "";
  $("setupConfig").hidden = !setup?.config;
}
/** Keeps a draft for this tab, or forgets it when there is nothing in it. */
function storeDraft(draft, content) {
  const drafts = storedDrafts();
  if (content?.description) drafts[slotOf(draft)] = { ...content, attempt: draft.attempt };
  else delete drafts[slotOf(draft)];
  remember("sessionStorage", DRAFTS, JSON.stringify(drafts));
}
function keepDraft() {
  // Other words are another request.
  delete drafting.attempt;
  storeDraft(drafting, fields());
  $("makeProblem").hidden = true;
  drawDraft();
}
/** Opens a draft. `carried` is what stood in the composer, when it only follows the owner to another picture. */
function compose(medium, target, carried) {
  drafting = { medium, target };
  const kept = storedDrafts()[slotOf(drafting)];
  drafting.attempt = kept?.attempt;
  const { description = "", shape = "", seconds = "" } = kept ?? carried ?? {};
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
  $("makeProblem").hidden = true;
  if (!carried) {
    startedId = "";
    if (medium === "image") renders.refresh();
  }
  drawDraft();
  drawRenders();
  if (!carried) $("description").focus();
}
/** An open edit goes along to the next picture. Its words stay, and also remain with the picture they were for. */
function followWithDraft(item) {
  if ($("composer").hidden || drafting?.medium !== "image" || !drafting.target) return;
  if (item.kind === "images" && item.key !== drafting.target.key) compose("image", item, fields());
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

// ---- Images made directly ----

const RENDER_VIEWS = ["all", "images"];
const renders = watchRenders({
  read,
  post,
  changed() {
    drawRenders();
    if (drafting) drawDraft();
    verify();
  },
});
/** The request made in the open composer. */
let startedId = "";
let showAll = false;
let openBefore = 0;
/** Requests whose image was looked for in the library after they were reported as made. */
const checked = new Set();

const inLibrary = (id) => sources.library.items.find((item) => item.id === id && item.kind === "images");
/** What the library says about the image of a request. */
function keptOf({ id, result }) {
  if (!result) return undefined;
  if (inLibrary(result.id)) return "yes";
  if (!checked.has(id)) return "checking";
  return sources.library.status === "ready" ? "no" : "unknown";
}
/** A request that is reported as made counts only once its image is in the library, which is read again for that. */
async function verify() {
  const due = renders.state().renders.filter((render) => render.status === "done" && keptOf(render) === "checking");
  if (!due.length) return;
  await load("library");
  for (const { id } of due) checked.add(id);
  drawRenders();
}

/** Failures while the composer is open are shown in it, because on a phone it covers the rest. */
function complain(error, more = "") {
  const text = `${error.message}${more}`;
  if ($("composer").hidden) return note(text, true);
  $("makeProblem").textContent = text;
  $("makeProblem").hidden = false;
}

const openLink = (item, text) =>
  el("a", {
    href: hrefOf(item, { view: "images", folder: "" }),
    textContent: text,
    onclick: () => {
      $("composer").hidden = true;
    },
  });
function sourceOf({ id }) {
  const item = inLibrary(id);
  const gone = !item && sources.library.status === "ready" ? ", which is no longer in the library" : "";
  const link = item && openLink(item, `“${item.title}”`);
  return el("small", {}, "Edited from ", ...(link ? [link, ` (library id ${id})`] : [`library id ${id}${gone}`]));
}
function jobRow(render) {
  const kept = keptOf(render);
  const made = kept === "yes" ? inLibrary(render.result.id) : undefined;
  const { text, bad } = describeRender(render, kept);
  const about = el(
    "div",
    { className: "about" },
    el("strong", { textContent: render.title }),
    el("p", { textContent: text, className: bad ? "bad" : "" }),
    el("small", { textContent: evidenceOf(render, when) }),
  );
  if (render.image) about.append(sourceOf(render.image));
  const row = el("li", {}, ...(made ? [el("img", { alt: "", src: made.preview })] : []), about);
  let action;
  if (made) {
    action = openLink(made, "Open image");
    action.className = "button";
  } else if (isOpen(render) && render.status !== "cancelling") {
    action = el("button", { type: "button", textContent: "Cancel" });
    action.setAttribute("aria-label", `Cancel ${render.title}`);
    action.onclick = async () => {
      action.disabled = true;
      try {
        await renders.cancel(render.id);
      } catch (error) {
        action.disabled = false;
        complain(error);
      }
    };
  }
  if (action) {
    action.dataset.job = render.id;
    row.append(action);
  }
  return row;
}
function fillJobs(list, shown) {
  const { job } = list.contains(document.activeElement) ? document.activeElement.dataset : {};
  list.replaceChildren(...shown.map(jobRow));
  if (job) [...list.querySelectorAll("[data-job]")].find((node) => node.dataset.job === job)?.focus();
}
function drawRenders() {
  const { renders: all, status, error } = renders.state();
  const open = all.filter(isOpen).length;
  $("jobs").hidden = !all.length || !RENDER_VIEWS.includes(state.view);
  // It opens by itself for something new. After that the owner decides.
  if (open > openBefore) $("jobs").open = true;
  openBefore = open;
  $("jobsTitle").textContent = open ? `Image requests: ${open} not finished` : "Image requests";
  $("jobsProblem").hidden = status !== "failed";
  $("jobsProblem").textContent = `This may be out of date. ${error}`;
  const recent = recentRenders(all);
  fillJobs($("jobList"), showAll ? all : recent);
  $("jobsMore").hidden = recent.length === all.length;
  $("jobsMore").textContent = showAll ? "Show fewer" : `Show all ${all.length}`;

  const started = all.filter(({ id }) => id === startedId);
  $("started").hidden = !started.length;
  fillJobs($("startedList"), started);
}
$("jobsMore").onclick = () => {
  showAll = !showAll;
  drawRenders();
};
$("makeNow").onclick = async () => {
  const mine = drafting;
  const content = fields();
  const body = renderBody({ ...mine, ...content });
  if (making || !body) return;
  making = true;
  $("makeProblem").hidden = true;
  mine.attempt ??= newRequestId();
  storeDraft(mine, content);
  drawDraft();
  try {
    const { id } = await renders.start({ ...body, requestId: mine.attempt });
    startedId = id;
    storeDraft(mine);
    // The owner may have gone to another picture meanwhile, whose draft stays.
    if (slotOf(drafting) === slotOf(mine)) {
      delete drafting.attempt;
      $("composerForm").reset();
    }
    drawRenders();
  } catch (error) {
    complain(error, " Your words are kept, and pressing again won’t make a second image.");
  }
  making = false;
  drawDraft();
  // A disabled button loses the focus: on to the request, or back to the button after a failure.
  if (!$("composer").hidden) ($("makeProblem").hidden ? $("started") : $("makeNow")).focus();
};

// ---- Clips: videos put together from library images, on the page of the clips plugin ----

/** What that plugin said last. `made` has the clips that it kept in the library. */
let clips = { status: "loading", enabled: false, problem: "", made: [] };
let clipsTurn = 0;
async function loadClips() {
  const turn = ++clipsTurn;
  let next;
  try {
    const { enabled, problem = "", clips: all } = await read("/clips/jobs");
    next = { status: "ready", enabled, problem, made: all.filter(({ result }) => result) };
  } catch (error) {
    next = error.absent
      ? { status: "off", enabled: false, problem: "", made: [] }
      : { ...clips, status: "failed", enabled: false, problem: error.message };
  }
  if (turn !== clipsTurn || JSON.stringify(next) === JSON.stringify(clips)) return;
  clips = next;
  drawClips();
}
/** Why no clip can be made. Empty when one can, or while that is not known. */
function clipProblem() {
  const { status, enabled, problem } = clips;
  if (status === "off") return "Clips can’t be made here, because the clips plugin is switched off.";
  if (status === "failed") return `Couldn’t check whether clips can be made. ${problem}`;
  return status === "ready" && !enabled ? `Clips can’t be made right now. ${problem}`.trim() : "";
}
const fileLink = (item) =>
  el("a", { href: hrefOf(item, { view: item.kind, folder: "" }), textContent: item.title });
const listed = (nodes) => nodes.flatMap((node, index) => (index ? [", ", node] : [node]));
/** From a clip to the files it was made from, and from an image to the clips that show it. */
function clipLinks({ source, id, kind }) {
  if (source !== "library") return [];
  const { items, status } = sources.library;
  const find = (wanted) => items.find((item) => item.id === wanted);
  if (kind === "images") {
    const uses = clips.made
      .filter(({ images }) => images.includes(id))
      .flatMap(({ result }) => find(result.id) ?? []);
    return uses.length ? ["Used in ", ...listed(uses.map(fileLink))] : [];
  }
  const clip = kind === "videos" && clips.made.find(({ result }) => result.id === id);
  if (!clip) return [];
  const inputs = [...new Set([...clip.images, ...(clip.narration ? [clip.narration] : [])])];
  const missing = status === "ready" ? "a file that is no longer in the library" : "a file in the library";
  return [
    "Made from ",
    ...listed(inputs.map((input) => (find(input) ? fileLink(find(input)) : missing))),
    " · ",
    el("a", { href: "/clips", textContent: "Open Clips" }),
  ];
}
function drawClips() {
  const here = state.view === "videos";
  const problem = here ? clipProblem() : "";
  $("newClip").hidden = !here || !clips.enabled;
  $("clipNote").hidden = !problem;
  $("clipNote").textContent = problem;
  const links = current ? clipLinks(current) : [];
  $("clipLinks").hidden = !links.length;
  $("clipLinks").replaceChildren(...links);
}

// ---- Podcasts ----

/** What the last look at the voice service and the schedule found. `asked` resolves to whether there is a schedule. */
let recording = {};
const podcastFields = () => ({ topic: $("topic").value, cadence: $("cadence").value });
/** Shows what is known about the voice service, and makes it stand out when something has to be done about it. */
function tellVoice(id, text, wrong) {
  $(id).textContent = text;
  $(id).className = wrong ? "notice" : "dim";
}
function checkPodcast() {
  const wanted = { ...recording, ...podcastFields() };
  const { speech } = recording;
  const step = podcastStep(wanted);
  $("podcastGo").disabled = !podcastDraft(wanted);
  $("podcastGo").textContent = step.button;
  $("podcastStep").textContent = step.text;
  tellVoice("voice", podcastNotes(wanted), speech !== undefined && !speech?.ready);
  drawScript();
}
/** Recording waits for the voices too, so that a kept choice is there again before it is used. */
async function scriptStatus() {
  try {
    const status = await read("/podcasts/status");
    // Without the list there is still the usual voice.
    if (status.ready) fillVoices((await read("/speech/voices").catch(() => ({ voices: [] }))).voices);
    return status;
  } catch (error) {
    return {
      ready: false,
      reason: error.absent ? "This backend can’t record from the library." : error.message,
    };
  }
}
async function checkRecording() {
  const mine = {
    asked: fetch("/tasks", { method: "HEAD" }).then(
      ({ status }) => status !== 404,
      () => undefined,
    ),
  };
  recording = mine;
  checkPodcast();
  const speech = read("/speech/status").catch((error) =>
    error.absent ? null : { enabled: true, ready: false, detail: error.message },
  );
  const status = scriptStatus();
  Object.assign(mine, { speech: await speech, schedule: await mine.asked, script: await status });
  if (recording === mine) checkPodcast();
}
function showWay(way) {
  press("podcastWay", "way", way);
  $("podcastForm").hidden = way !== "write";
  $("scriptForm").hidden = way !== "script";
}
for (const button of $("podcastWay").children) button.onclick = () => showWay(button.dataset.way);
$("newPodcast").onclick = () => {
  $("podcastForm").reset();
  $("recorded").hidden = true;
  showWay("write");
  checkRecording();
  $("podcast").showModal();
};
$("podcast").onclose = () => {
  clearSample();
  drawScript();
};
$("podcastForm").oninput = checkPodcast;
$("cancelPodcast").onclick = $("closeScript").onclick = () => $("podcast").close();
$("podcastForm").onsubmit = run(async () => {
  const wanted = podcastFields();
  if (!podcastDraft(wanted)) return;
  const mine = recording;
  const schedule = wanted.cadence === "once" ? undefined : await mine.asked;
  // The owner may have closed the dialog meanwhile.
  if (recording !== mine || !$("podcast").open) return;
  $("podcast").close();
  handOffPodcast({ ...wanted, schedule }, window);
});

// ---- The owner's own script ----

/** Kept like the drafts for images, with the name of a request whose answer may have been lost. */
const script = { medium: "script", attempt: storedDrafts().script?.attempt };
/** A recording is being made. */
let taping = false;
/** The sample that was asked for last, until it is there or no longer wanted. */
let sampling;
let releaseSample = () => {};

const scriptFields = () => ({
  title: $("scriptTitle").value,
  text: $("scriptText").value,
  voice: $("scriptVoice").value,
  speed: $("scriptSpeed").value,
});
const keepScript = ({ text, ...rest }) => storeDraft(script, { ...rest, description: text });
function restoreScript() {
  const { title = "", description = "", speed = "" } = storedDrafts().script ?? {};
  $("scriptTitle").value = title;
  $("scriptText").value = description;
  $("scriptSpeed").value = speed;
}
function fillVoices(voices) {
  const chosen = $("scriptVoice").value || storedDrafts().script?.voice;
  const options = voices.map(({ id, name, lang }) =>
    el("option", { value: id, textContent: lang ? `${name} (${lang})` : name, selected: id === chosen }),
  );
  $("scriptVoice").replaceChildren(el("option", { value: "", textContent: "Usual voice" }), ...options);
}
function scriptProblem(text = "") {
  $("scriptProblem").textContent = text;
  $("scriptProblem").hidden = !text;
}
function clearSample() {
  sampling = undefined;
  releaseSample();
  releaseSample = () => {};
  $("sampleSound").replaceChildren();
  $("sampleSound").hidden = true;
}
function drawScript() {
  const ready = recording.script?.ready === true;
  const usable = ready && !taping && Boolean(scriptBody(scriptFields()));
  if (taping) tellVoice("scriptState", "Recording… This can take a few minutes.");
  else tellVoice("scriptState", scriptNote(recording), recording.script && !ready);
  $("record").disabled = !usable;
  $("record").setAttribute("aria-busy", String(taping));
  $("sample").disabled = !usable || Boolean(sampling);
  $("sample").textContent = sampling ? "Preparing…" : "Hear the start";
  for (const id of ["scriptTitle", "scriptText"]) $(id).readOnly = taping;
  for (const id of ["scriptVoice", "scriptSpeed"]) $(id).disabled = taping;
}
$("scriptForm").oninput = () => {
  // Other words, or another voice, are another recording.
  delete script.attempt;
  keepScript(scriptFields());
  clearSample();
  scriptProblem();
  $("recorded").hidden = true;
  drawScript();
};
$("sample").onclick = async () => {
  const body = sampleBody(scriptFields());
  if (!body) return;
  clearSample();
  scriptProblem();
  const mine = {};
  sampling = mine;
  drawScript();
  try {
    const sound = await (await post("/speech/tts", body)).blob();
    if (sampling !== mine) return;
    const url = URL.createObjectURL(sound);
    releaseSample = () => URL.revokeObjectURL(url);
    const audio = el("audio", { controls: true, src: url });
    audio.setAttribute("aria-label", "The start of your script");
    $("sampleSound").replaceChildren(audio);
    $("sampleSound").hidden = false;
  } catch (error) {
    if (sampling !== mine) return;
    scriptProblem(error.message);
  }
  sampling = undefined;
  drawScript();
};
/** Says that a recording is there, with a link to it, which plays the file from the library. */
function showRecorded(item) {
  const link = el("a", {
    href: hrefOf(item, { view: "podcasts", folder: "" }),
    textContent: `Play “${item.title}”`,
    onclick: () => $("podcast").close(),
  });
  $("recorded").replaceChildren("Recorded, and in your library. ", link);
  $("recorded").hidden = false;
}
$("scriptForm").onsubmit = async (event) => {
  event.preventDefault();
  const content = scriptFields();
  const body = scriptBody(content);
  if (taping || !body || !recording.script?.ready) return;
  taping = true;
  clearSample();
  scriptProblem();
  $("recorded").hidden = true;
  script.attempt ??= newRequestId();
  keepScript(content);
  drawScript();
  let told;
  try {
    const answer = await post("/podcasts/record", { ...body, requestId: script.attempt });
    const { recording: made } = await answer.json();
    // It counts only once the library itself has it.
    const item = await libraryFile(made.id);
    delete script.attempt;
    storeDraft(script);
    $("scriptForm").reset();
    showRecorded(item);
    told = [`Recorded “${item.title}”.`];
    refresh();
  } catch (error) {
    const text = `${error.message} Your words are kept, and pressing again won’t make a second recording.`;
    scriptProblem(text);
    told = [text, true];
  }
  taping = false;
  drawScript();
  if (!$("podcast").open) note(...told);
  // A disabled button loses the focus.
  else if (!$("scriptForm").hidden) (told[1] ? $("record") : $("recorded")).focus();
};
restoreScript();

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
  if (!place.id && !place.path && RENDER_VIEWS.includes(state.view)) renders.refresh();
  if (place.id || state.view === "videos") loadClips();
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
  renders.refresh();
  if (current || state.view === "videos") loadClips();
});
// Requests are not followed while the page is hidden.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") renders.refresh();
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
