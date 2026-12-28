/**
 * Images that the owner asks for here directly, through the /renders routes of the render plugin. That plugin keeps the
 * requests; this only sends them, follows them and says what is known about them. Nothing here touches the page.
 */

const SIZES = {
  square: { width: 1024, height: 1024 },
  landscape: { width: 1344, height: 768 },
  portrait: { width: 768, height: 1344 },
};
const ENDED = new Set(["done", "failed", "cancelled"]);
/** How many requests that have ended are listed before the owner asks for all. */
export const RECENT_ENDED = 3;

/** Names one press of the button, so that sending it again finds the same request. Works without HTTPS too. */
export const newRequestId = () =>
  `gallery:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/** The body of POST /renders. Undefined for what cannot be asked for directly. */
export function renderBody({ medium, description = "", shape = "", target }) {
  const prompt = description.trim();
  if (medium !== "image" || !prompt) return undefined;
  if (target)
    return target.source === "library" && target.kind === "images"
      ? { prompt, image: target.id, title: `${target.title} (edited)` }
      : undefined;
  return { prompt, ...(Object.hasOwn(SIZES, shape) ? SIZES[shape] : {}) };
}

export const isOpen = ({ status }) => !ENDED.has(status);

/** Everything that is still going on, and the last few that ended. Keeps the order. */
export function recentRenders(renders) {
  let ended = 0;
  return renders.filter((render) => isOpen(render) || ended++ < RECENT_ENDED);
}

const STAGES = {
  waiting: "Not made yet. Waiting to be sent to the image service.",
  queued: "Not made yet. In the queue of the image service.",
  running: "Not made yet. The image service is working on it.",
  paused: "Not made yet. The image service is paused.",
  uncertain: "Not made as far as is known. Wait, or cancel it and ask again.",
  cancelling: "Being cancelled. If the image is already being saved, it can still arrive.",
  cancelled: "Cancelled.",
};
const KEPT = {
  yes: "Made, and in the library.",
  checking: "Reported as made. Checking the library…",
  no: "Reported as made, but it is not in the library now. It may be in the trash.",
  unknown: "Reported as made, but the library could not be checked.",
};
/**
 * How a request stands. `kept` is what the library itself says about the image: "yes", "no", "checking" or "unknown".
 * Only "yes" counts as made.
 */
export function describeRender({ status, trouble, error, result }, kept = "unknown") {
  if (status === "done") {
    if (!result) return { text: "Reported as made, but without an image.", bad: true };
    return { text: KEPT[kept] ?? KEPT.unknown, bad: kept === "no" || kept === "unknown" };
  }
  if (status === "failed") return { text: `Not made. ${error || "No reason was given."}`, bad: true };
  const stage = Object.hasOwn(STAGES, status) ? STAGES[status] : `Not made yet. Its status is “${status}”.`;
  return { text: trouble ? `${stage} ${trouble}` : stage, bad: status === "uncertain" };
}

/** The facts that are known about a request, on one line. `when` writes a time. */
export const evidenceOf = (render, when) =>
  [
    `${render.width} × ${render.height}`,
    `seed ${render.seed}`,
    `${render.by === "owner" ? "asked for by you" : "asked for by Zorro"} ${when(render.at)}`,
    render.endedAt === undefined ? "" : `ended ${when(render.endedAt)}`,
    render.result ? `library id ${render.result.id}` : "",
    `request ${render.id.slice(0, 8)}`,
  ]
    .filter(Boolean)
    .join(" · ");

const IN_CHAT = "“Continue in chat” only writes a message, which waits there until you send it.";
/** Whether the open draft can be made directly, and what to tell the owner about that. */
export function directWay({ medium, target }, { status, enabled, problem, error, friday }) {
  const no = (text) => ({ possible: false, text: `${text} ${IN_CHAT}`.trim() });
  if (medium !== "image") return no("");
  if (status === "loading") return no("Checking whether images can be made from here…");
  if (status === "off") return no("Images can’t be made from here, because the render plugin is switched off.");
  if (!enabled) return no(`Images can’t be made from here. ${problem || error}`);
  if (target && target.source !== "library")
    return no("Only images in the library can be edited from here, and this one is in the workspace.");
  const name = target ? "Make edited copy now" : "Make image now";
  const service =
    friday?.reachable === false
      ? "It does not answer right now, so the request will wait for it."
      : friday?.comfy === false
        ? "Its image engine does not answer right now."
        : friday?.paused
          ? "It is paused right now, so the request will wait."
          : "";
  const start = `“${name}” asks your image service right away${target ? " and keeps the original" : ""}.`;
  return { possible: true, text: [start, service, IN_CHAT].filter(Boolean).join(" ") };
}

/** How to switch direct image making on. Undefined while it is on, or not known to be off. */
export function setupOf({ status, enabled }, libraryOff = false) {
  if (enabled || (status !== "off" && status !== "ready")) return undefined;
  if (libraryOff)
    return { steps: ["Switch the library plugin on in config.yaml. It keeps the images.", "Restart Zorro."], config: "" };
  return {
    steps: [
      "Run friday-media on the computer that runs Zorro, as the same user, with FRIDAY_CORE_URL left unset.",
      "Put its token in secrets.env in Zorro’s home, as FRIDAY_INTERNAL_TOKEN.",
      "Add the lines below to config.yaml. Add url under render if friday-media is not at http://127.0.0.1:7720.",
      "Restart Zorro.",
    ],
    config: "plugins:\n  render:\n    enabled: true\n    tokenEnv: FRIDAY_INTERNAL_TOKEN",
  };
}

/**
 * Follows the requests for as long as one of them is open and the page can be seen. `read` and `post` talk to the
 * server, and `changed` is called when something is different. After a failure the last known requests stay.
 */
export function watchRenders({
  read,
  post,
  changed,
  delay = 2_000,
  visible = () => document.visibilityState !== "hidden",
}) {
  let state = { status: "loading", enabled: false, problem: "", error: "", friday: undefined, renders: [] };
  let turn = 0;
  let timer;

  const show = (next) => {
    const before = JSON.stringify(state);
    state = { ...state, ...next };
    if (JSON.stringify(state) !== before) changed();
  };
  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let next;
    try {
      const { enabled, problem = "", friday, renders } = await read("/renders");
      next = { status: "ready", error: "", enabled, problem, friday, renders };
    } catch (error) {
      next = error.absent
        ? { status: "off", error: "", enabled: false, renders: [] }
        : { status: "failed", error: error.message };
    }
    // A later question, or an answer about one request, knows better.
    if (mine !== turn) return;
    show(next);
    clearTimeout(timer);
    if (state.renders.some(isOpen))
      timer = setTimeout(() => visible() && refresh(), state.status === "failed" ? 5 * delay : delay);
  }
  /** Sends something about one request and takes over what the server says about it. */
  const tell = async (response) => {
    const { render } = await (await response).json();
    turn++;
    const known = state.renders.some(({ id }) => id === render.id);
    show({
      renders: known
        ? state.renders.map((other) => (other.id === render.id ? render : other))
        : [render, ...state.renders],
    });
    refresh();
    return render;
  };

  return {
    state: () => state,
    refresh,
    /** Asks for an image. With the same requestId it is the same request, however often it is sent. */
    start: (body) => tell(post("/renders", body)),
    cancel: (id) => tell(post("/renders/cancel", { id })),
    stop() {
      turn++;
      clearTimeout(timer);
    },
  };
}
