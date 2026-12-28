/** What the gallery knows without a page: kinds of file, addresses, filters and the text of drafts. */

export const VIEWS = {
  all: "Library",
  spaces: "Spaces",
  documents: "Documents",
  images: "Images",
  videos: "Videos",
  podcasts: "Podcasts",
  system: "System files",
};
/** How many files the Recent tab shows. */
export const RECENT = 12;
export const MAX_TOPIC = 200;

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]);
const MEDIA_TYPES = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};
const TYPE_NAMES = {
  text: "Text",
  markdown: "Markdown",
  html: "Web page",
  pdf: "PDF",
  docx: "Word",
  xlsx: "Spreadsheet",
  pptx: "Slides",
  image: "Image",
  file: "File",
};
const SKIPPED_FOLDERS = new Set(["node_modules", "__pycache__"]);

const q = encodeURIComponent;
const wordsOf = (text) => text.toLowerCase().split(/\s+/).filter(Boolean);

export const extensionOf = (name) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toLowerCase() ?? "";
/** The type a player needs; undefined for anything that is neither video nor audio. */
export const mediaType = (ext) => (Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : undefined);

/** The view a file belongs to, by its extension. */
export function kindOf(ext) {
  if (IMAGES.has(ext)) return "images";
  const type = mediaType(ext);
  if (!type) return "documents";
  return type.startsWith("video/") ? "videos" : "podcasts";
}

// ---- One shape for everything shown ----

/** An item of GET /library. Video and audio are uploads there, which only their extension tells apart. */
export function libraryItem(item) {
  const kind = item.type === "image" ? "images" : item.type === "file" ? kindOf(item.ext ?? "") : "documents";
  const address = (route) => `/library/${route}?id=${q(item.id)}&version=${item.version}`;
  return {
    key: `library:${item.id}`,
    source: "library",
    id: item.id,
    title: item.title,
    kind,
    type: item.type,
    ext: item.ext ?? "",
    label: item.type === "file" && item.ext ? item.ext.toUpperCase() : TYPE_NAMES[item.type],
    at: item.at,
    size: item.size,
    by: item.by,
    stamp: String(item.version),
    view: address("view"),
    download: address("file"),
    sourceText: address("source"),
    preview:
      item.type === "image" ? address("view") : item.type === "pdf" ? `${address("page")}&page=1` : undefined,
    selectable: true,
  };
}

/** An entry of GET /workspace/list. */
export function workspaceItem(entry) {
  const ext = entry.kind === "file" ? extensionOf(entry.name) : "";
  const kind = entry.kind === "file" ? kindOf(ext) : "documents";
  const view = `/workspace/open?path=${q(entry.path)}&at=${q(entry.tag)}`;
  return {
    key: `workspace:${entry.path}`,
    source: "workspace",
    path: entry.path,
    title: entry.name,
    kind,
    type: entry.kind,
    ext,
    label: entry.kind === "folder" ? "Folder" : entry.kind === "file" ? ext.toUpperCase() || "File" : "Not supported",
    at: entry.at,
    size: entry.size,
    stamp: entry.tag,
    view,
    download: `/workspace/file?path=${q(entry.path)}`,
    preview: kind === "images" ? view : undefined,
    selectable: entry.kind === "file",
  };
}

/** A space of GET /spaces/list. */
export function spaceItem(space) {
  return {
    key: `space:${space.id}`,
    source: "spaces",
    id: space.id,
    title: space.title || "Untitled space",
    kind: "spaces",
    type: "space",
    ext: "",
    label: "Space",
    icon: typeof space.icon === "string" ? space.icon : "",
    at: new Date(space.updatedAt).getTime() || 0,
    stamp: String(space.updatedAt),
    href: `/spaces?id=${q(space.id)}`,
    selectable: false,
  };
}

// ---- Addresses ----

/** What an address of this page asks for. Anything unknown falls back to the whole library. */
export function readAddress(search) {
  const query = new URLSearchParams(search);
  const view = query.get("view") ?? "";
  const known = Object.hasOwn(VIEWS, view) ? view : "all";
  return {
    view: known,
    folder: known === "system" ? (query.get("folder") ?? "") : "",
    id: query.get("id") ?? "",
    path: query.get("path") ?? "",
  };
}

export function addressOf({ view = "all", folder = "", id = "", path = "" }) {
  const query = new URLSearchParams();
  if (view !== "all") query.set("view", view);
  if (folder) query.set("folder", folder);
  if (id) query.set("id", id);
  else if (path) query.set("path", path);
  const text = query.toString();
  return text ? `/gallery?${text}` : "/gallery";
}

/** Where a click on an item leads; undefined when it cannot be opened. */
export function hrefOf(item, { view, folder }) {
  if (item.href) return item.href;
  if (item.type === "folder") return addressOf({ view: "system", folder: item.path });
  if (item.type === "other") return undefined;
  return addressOf({ view, folder, ...(item.source === "library" ? { id: item.id } : { path: item.path }) });
}

export const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

// ---- What is shown ----

/**
 * The items of a view. Words are looked for in titles; `hits` names files the server found them in.
 * System files keep the order of their folder, everything else is newest first.
 */
export function choose(items, { view, tab = "all", query = "", hits = new Set() }) {
  const words = wordsOf(query);
  const found = items.filter(
    (item) =>
      (view === "all" || view === "system" || item.kind === view) &&
      (words.every((word) => item.title.toLowerCase().includes(word)) || hits.has(item.key)),
  );
  if (view === "system") return found;
  found.sort((a, b) => b.at - a.at);
  return tab === "recent" && !words.length ? found.slice(0, RECENT) : found;
}

/** The file before or after one, going round at the ends. */
export function neighbour(items, key, step) {
  const at = items.findIndex((item) => item.key === key);
  if (at < 0 || items.length < 2) return undefined;
  return items[(at + step + items.length) % items.length];
}

/**
 * Pictures, video and audio anywhere in the workspace. `list` reads one folder. A large workspace is read in part,
 * nearest folders first, and `partial` says so.
 */
export async function findMedia(list, limit = 40) {
  const items = [];
  const waiting = [""];
  let read = 0;
  let partial = false;
  while (waiting.length && read < limit) {
    const batch = waiting.splice(0, Math.min(8, limit - read));
    read += batch.length;
    // A folder can go away while the others are read, but the top one says whether there is a workspace at all.
    const pages = await Promise.all(
      batch.map((path) =>
        list(path).catch((error) => {
          if (!path) throw error;
          partial = true;
          return { entries: [], truncated: false };
        }),
      ),
    );
    for (const { entries, truncated } of pages) {
      partial ||= truncated;
      for (const entry of entries) {
        if (entry.kind === "folder") {
          if (!entry.name.startsWith(".") && !SKIPPED_FOLDERS.has(entry.name)) waiting.push(entry.path);
        } else if (entry.kind === "file" && kindOf(extensionOf(entry.name)) !== "documents")
          items.push(workspaceItem(entry));
      }
    }
  }
  return { items, partial: partial || waiting.length > 0 };
}

export function sizeOf(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

// ---- Drafts: messages for the chat, which only the owner sends ----

const SHAPES = ["square", "landscape", "portrait"];
const SECONDS = ["5", "10", "30", "60"];
export const CADENCES = {
  once: "Make one episode.",
  daily: "Make a new episode every day.",
  weekdays: "Make a new episode every weekday.",
  weekly: "Make a new episode every week.",
};
const HONEST = "If you can’t do this with the tools you have, tell me what is missing.";

/** How Zorro's tools name a file. */
const placeOf = (item) => (item.source === "library" ? `library id ${item.id}` : `workspace file ${item.path}`);

/** A request to make an image or video, or to edit `target`. Empty until there is a description. */
export function creationDraft({ medium, description = "", shape = "", seconds = "", target }) {
  const wanted = description.trim();
  if (!wanted || (medium !== "image" && medium !== "video")) return "";
  if (target)
    return [
      `Edit the ${medium} “${target.title}” (${placeOf(target)}).`,
      wanted,
      `Keep the original. ${HONEST}`,
    ].join("\n\n");
  const details = [
    SHAPES.includes(shape) ? `Shape: ${shape}.` : "",
    medium === "video" && SECONDS.includes(seconds) ? `Length: about ${seconds} seconds.` : "",
  ].filter(Boolean);
  return [
    `Create ${medium === "image" ? "an image" : "a video"}.`,
    wanted,
    ...(details.length ? [details.join(" ")] : []),
    `Save the result so I can find it in the gallery. ${HONEST}`,
  ].join("\n\n");
}

const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const topicOf = (topic) => {
  const about = oneLine(topic);
  return about.length < 3 || about.length > MAX_TOPIC ? "" : about;
};

/** A request for a podcast. Empty until there is a topic and a known cadence. */
export function podcastDraft({ topic = "", cadence = "" }) {
  const about = topicOf(topic);
  if (!about || !Object.hasOwn(CADENCES, cadence)) return "";
  return [
    `Make a podcast about: ${about}`,
    `${CADENCES[cadence]} Save the audio so I can find it in the gallery. Don’t publish it anywhere.`,
    `Write the script as plain text of at most 8,000 characters, then record it with speech_narrate.`,
    // speech_narrate refuses a run that the owner's own message did not start.
    ...(cadence === "once"
      ? []
      : [
          "Make the first episode now and set up the later ones with schedule_add. A scheduled run can’t record, so each time it should write the next script, save it with library_save and ask me. Record it when I answer.",
        ]),
    HONEST,
  ].join("\n\n");
}

/**
 * What to know before asking for a podcast. `speech` is the answer of GET /speech/status, null when no plugin gives one
 * and undefined while it is not known. `schedule` is false when nothing can repeat.
 */
export function podcastNotes({ speech, schedule, cadence = "" }) {
  const SETUP =
    "To set it up, run your voice service, name it in config.yaml with plugins.speech.url and plugins.speech.tokenEnv, put the token in secrets.env and restart Zorro.";
  const voice =
    speech === undefined
      ? "Checking whether the voice service is ready…"
      : speech === null
        ? `Recording is not available: the speech plugin is switched off. ${SETUP}`
        : !speech.enabled
          ? `Recording is not set up: ${speech.detail} ${SETUP}`
          : speech.ready
            ? "The voice service is ready to record."
            : `The voice service is not ready: ${speech.detail}`;
  if (cadence === "" || cadence === "once") return voice;
  const repeat =
    schedule === false
      ? "Repeating is not available: the schedule plugin is switched off."
      : "Later episodes are written on schedule, but each is recorded only after you answer in the chat.";
  return `${voice} ${repeat}`;
}

/** The Tasks page reviews these. Without that page, or for any other cadence, the chat takes the request. */
const reviewedInTasks = (cadence, schedule) =>
  (cadence === "daily" || cadence === "weekly") && schedule !== false;

/** What the button of the podcast dialog is called, and what pressing it does and does not do. */
export const podcastStep = ({ cadence = "", schedule }) =>
  reviewedInTasks(cadence, schedule)
    ? {
        button: "Review schedule",
        text: "This opens Tasks with your topic filled in. Nothing is scheduled until you create it there, and nothing is published.",
      }
    : {
        button: "Prepare episode",
        text: "This opens the chat with a message that you can still change. Nothing is recorded until you send it, and nothing is published.",
      };

/**
 * Takes a podcast request to where the owner confirms it. The topic travels in this tab's storage and never in the
 * address, under a key of its own, so that a message waiting for the chat stays as it is.
 */
export function handOffPodcast({ topic = "", cadence = "", schedule }, page) {
  const text = podcastDraft({ topic, cadence });
  if (!text) return;
  if (!reviewedInTasks(cadence, schedule)) return handOff(text, page);
  try {
    page.sessionStorage.setItem("zorro:podcast-draft", topicOf(topic));
  } catch {
    throw new Error("This browser couldn’t keep the topic. Enter it in Tasks instead.");
  }
  page.location.assign(`/tasks?draft=podcast&frequency=${cadence}`);
}

// ---- The owner's own script, recorded word for word ----

export const MAX_SCRIPT = 8_000;
const MAX_RECORDING_TITLE = 150;
const TITLE_FROM_SCRIPT = 60;
const MAX_SAMPLE = 200;

/** The start of a text, ending with a whole word where there is one. */
function startOf(text, most) {
  if (text.length <= most) return text;
  const cut = text.slice(0, most + 1);
  const space = cut.search(/\s\S*$/);
  // Without a space the cut can go through an emoji, whose first half is then left out too.
  return space > 0 ? cut.slice(0, space).trimEnd() : text.slice(0, most).replace(/[\uD800-\uDBFF]$/, "");
}
const spokenAs = ({ voice = "", speed = "" }) => ({
  ...(voice ? { voice } : {}),
  ...(speed ? { speed: Number(speed) } : {}),
});

/** The body of POST /podcasts/record without its request id. The words go as they are. Undefined until there are any. */
export function scriptBody({ title = "", text = "", ...sound }) {
  if (!text.trim() || text.length > MAX_SCRIPT) return undefined;
  const name = oneLine(title) || startOf(oneLine(text), TITLE_FROM_SCRIPT);
  return name.length > MAX_RECORDING_TITLE ? undefined : { title: name, text, ...spokenAs(sound) };
}
/** The body of POST /speech/tts for hearing how the start of a script is pronounced. */
export function sampleBody({ text = "", ...sound }) {
  const start = startOf(text.trim(), MAX_SAMPLE);
  return start ? { text: start, ...spokenAs(sound) } : undefined;
}

/** Whether a script can be recorded. `script` is the answer of GET /podcasts/status, undefined while it is not known. */
export function scriptNote({ script, speech }) {
  if (!script) return "Checking whether a script can be recorded…";
  if (script.ready) return "The voice service is ready to record.";
  if (speech === null || speech?.enabled === false) return podcastNotes({ speech });
  return `A script can’t be recorded now. ${script.reason || "No reason was given."}`;
}

/** A question about some files, for the owner to finish. */
export const filesDraft = (items) =>
  `About ${items.length === 1 ? "this file" : "these files"}:\n${items
    .map((item) => `- “${item.title}” (${placeOf(item)})`)
    .join("\n")}\n\n`;

/** Puts text in the chat's message field without sending it. The chat page picks a stored draft up when it opens. */
export function handOff(text, page) {
  if (!text) return;
  if (typeof page.zorroDraft === "function") {
    page.zorroDraft(text);
    return;
  }
  try {
    page.sessionStorage.setItem("zorro:draft", text);
  } catch {
    throw new Error("This browser couldn’t keep the draft. Copy it into the chat instead.");
  }
  page.location.assign("/");
}
