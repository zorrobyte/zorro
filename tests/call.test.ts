/** The call page script against a made-up browser: no microphone, no sound, no network. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../app/public/call.js", import.meta.url), "utf8");

class FakeElement {
  id = "";
  tag: string;
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: unknown[] = [];
  onclick?: () => void;
  onchange?: () => void;
  onkeydown?: (event: object) => void;
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...nodes: unknown[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: unknown[]) {
    this.children = nodes;
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  contains(other: unknown): boolean {
    return (
      other === this || this.children.some((child) => child instanceof FakeElement && child.contains(other))
    );
  }
  focus() {}
}

type Words = [text: string, isFinal: boolean];
class FakeRecognition {
  onstart?: () => void;
  onresult?: (event: { results: object[] }) => void;
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  open = false;
  track: unknown;
  /** A browser without support ignores the argument. */
  static takesTracks = true;
  start(...args: unknown[]) {
    if (args.length && FakeRecognition.takesTracks) {
      if (!(args[0] instanceof FakeTrack)) throw new TypeError("not a track");
      this.track = args[0];
    }
    this.open = true;
    this.onstart?.();
  }
  stop() {
    this.finish();
  }
  abort() {
    this.finish();
  }
  finish(error?: string) {
    if (!this.open) return;
    this.open = false;
    if (error) this.onerror?.({ error });
    this.onend?.();
  }
  hear(...words: Words[]) {
    this.onresult?.({
      results: words.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })),
    });
  }
}
class FakeTrack {
  live = true;
  onended: (() => void) | null = null;
  stop() {
    this.live = false;
  }
}
class FakeUtterance {
  volume = 1;
  text: string;
  onstart?: () => void;
  onend?: () => void;
  constructor(text: string) {
    this.text = text;
  }
}
class FakeSource {
  readyState = 1;
  closed = false;
  url: string;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  constructor(url: string) {
    this.url = url;
  }
  close() {
    this.closed = true;
  }
}

type Request = { path: string; body: { text?: string; id?: string; thread?: string } };
type Options = {
  recognition?: boolean;
  speech?: boolean;
  secure?: boolean;
  takesTracks?: boolean;
  storage?: Record<string, string>;
  answer?: (request: Request) => Response | Promise<Response>;
  getUserMedia?: () => Promise<unknown>;
  /** What GET /speech/status answers. By default the server has no speech service. */
  speechStatus?: () => Response;
  /** The chat page's own `thread`, and its heading. Without it this is another page, such as the desk. */
  chat?: { id: string; title: string };
  /** What GET /history answers. By default every chat exists. */
  history?: () => Response;
};
const accepted = () => Response.json({ ok: true });

function browser(t: TestContext, options: Options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  FakeRecognition.takesTracks = options.takesTracks ?? true;
  const elements: FakeElement[] = [];
  const recognitions: FakeRecognition[] = [];
  const sources: FakeSource[] = [];
  const requests: Request[] = [];
  /** Reads, which carry nothing the owner said. */
  const checks: string[] = [];
  const spoken: FakeUtterance[] = [];
  const tracks: FakeTrack[] = [];
  const channels: { onmessage?: () => void; closed: boolean }[] = [];
  const listeners: Record<string, () => void> = {};
  const stored = new Map(Object.entries(options.storage ?? {}));
  const listen = (name: string, action: () => void) => {
    listeners[name] = action;
  };
  const heading = { textContent: options.chat?.title ?? "" };
  const document = {
    getElementById: (id: string) => (id === "title" && options.chat ? heading : null),
    hidden: false,
    activeElement: undefined,
    head: new FakeElement("head"),
    body: new FakeElement("body"),
    createElement(tag: string) {
      const element = new FakeElement(tag);
      elements.push(element);
      return element;
    },
    addEventListener: listen,
  };
  const context: Record<string, unknown> = {
    document,
    navigator: {
      language: "en-US",
      userAgent: "test",
      mediaDevices: {
        getUserMedia:
          options.getUserMedia ??
          (async () => {
            const track = new FakeTrack();
            tracks.push(track);
            return { getTracks: () => [track], getAudioTracks: () => [track] };
          }),
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "desk-mic", label: "Desk microphone" },
          { kind: "audiooutput", deviceId: "speaker", label: "Speaker" },
        ],
      },
    },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
    isSecureContext: options.secure ?? true,
    addEventListener: listen,
    EventSource: class extends FakeSource {
      constructor(url: string) {
        super(url);
        sources.push(this);
      }
    },
    BroadcastChannel: class {
      closed = false;
      onmessage?: () => void;
      constructor() {
        channels.push(this);
      }
      postMessage() {}
      close() {
        this.closed = true;
      }
    },
    fetch: async (path: string, init: RequestInit) => {
      if (path === "/speech/status") {
        checks.push(path);
        return (options.speechStatus ?? (() => Response.json({ enabled: false, ready: false })))();
      }
      if (path.startsWith("/history?")) {
        checks.push(path);
        return (options.history ?? (() => Response.json({ messages: [] })))();
      }
      const request = { path, body: JSON.parse(String(init.body)) };
      requests.push(request);
      return (options.answer ?? accepted)(request);
    },
    crypto,
    AbortSignal,
    TypeError,
    setTimeout: (action: () => void, wait: number) => setTimeout(action, wait),
    clearTimeout: (timer?: NodeJS.Timeout) => {
      if (timer) clearTimeout(timer);
    },
  };
  if (options.recognition ?? true)
    context.webkitSpeechRecognition = class extends FakeRecognition {
      constructor() {
        super();
        recognitions.push(this);
      }
    };
  if (options.speech ?? true) {
    context.SpeechSynthesisUtterance = FakeUtterance;
    context.speechSynthesis = {
      getVoices: () => [],
      speak(utterance: FakeUtterance) {
        if (utterance.volume) spoken.push(utterance);
      },
      cancel() {},
    };
  }
  if (options.chat) context.thread = options.chat.id;
  context.window = context;
  runInNewContext(script, context);

  /** Lets promises run, as real time does not pass here. */
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((done) => setImmediate(done));
  };
  const find = (id: string) => {
    const element = elements.find((candidate) => candidate.id === id);
    assert.ok(element, `no #${id}`);
    return element;
  };
  const page = {
    document,
    listeners,
    recognitions,
    sources,
    requests,
    checks,
    spoken,
    tracks,
    channels,
    stored,
    settle,
    find,
    open: () => (context.zorroCall as () => void)(),
    phase: () => find("zorro-call").dataset.phase,
    note: () => find("call-note").textContent,
    label: () => find("call-chat").textContent,
    /** The owner opens another chat in the same window. */
    show(id: string, title: string) {
      context.thread = id;
      heading.textContent = title;
      listeners["zorro-thread"]!();
    },
    /** The connection is refused, which the browser does not retry by itself. */
    refuse() {
      const source = sources.at(-1)!;
      source.readyState = 2;
      source.onerror!();
    },
    mic: () => recognitions.at(-1)!,
    listening: () => recognitions.filter((recognition) => recognition.open).length,
    sends: () => requests.filter(({ path }) => path === "/send"),
    async press(id: string) {
      const button = find(id);
      assert.equal(button.disabled, false, `#${id} is disabled`);
      button.onclick!();
      await settle();
    },
    async wait(ms: number) {
      t.mock.timers.tick(ms);
      await settle();
    },
    async event(event: object) {
      sources.at(-1)!.onmessage!({ data: JSON.stringify(event) });
      await settle();
    },
    async message(id: number, role: string, text: string) {
      await page.event({ type: "message", message: { id: String(id), role, text } });
    },
    async live(busy: boolean, extra: object = {}) {
      await page.event({ type: "live", busy, text: "", tools: [], ...extra });
    },
    /** A call that is on and listening. Message 5 is the newest one in the chat. */
    async begin() {
      page.open();
      await settle();
      await page.press("call-start");
      await page.event({ type: "history", messages: [{ id: "5", role: "zorro", text: "Old news" }] });
      await page.live(false);
      assert.equal(page.phase(), "listening");
    },
    async say(text: string) {
      page.mic().hear([text, true]);
      await page.wait(1200);
    },
    /** Plays everything queued to the end. */
    async playOut() {
      for (let done = 0; done < spoken.length; done++) {
        spoken[done]!.onstart?.();
        spoken[done]!.onend?.();
      }
      await page.wait(400);
    },
  };
  return page;
}

test("opening a call uses nothing until it is started", async (t) => {
  const page = browser(t);
  page.open();
  await page.settle();
  assert.equal(page.phase(), "ready");
  assert.equal(page.find("zorro-call").hidden, false);
  assert.deepEqual([page.recognitions.length, page.sources.length, page.requests.length], [0, 0, 0]);
  assert.deepEqual([page.checks, page.tracks.length], [["/speech/status"], 0]);
  await page.press("call-start");
  assert.equal(page.phase(), "connecting");
  assert.equal(page.listening(), 0);
  assert.equal(page.sources[0]!.url, "/events");
});

test("a turn goes to the main chat and only its saved reply is spoken", async (t) => {
  const page = browser(t);
  await page.begin();
  await page.say("What is next?");
  assert.equal(page.sends().length, 1);
  const { body } = page.sends()[0]!;
  assert.equal(body.text, "What is next?");
  assert.ok(body.id);
  assert.equal(body.thread, undefined);
  assert.equal(page.phase(), "thinking");
  assert.equal(page.listening(), 0);

  await page.message(6, "zorro", "About something else");
  await page.message(7, "owner", "What is next?");
  await page.live(true, { text: "Your next" });
  assert.equal(page.spoken.length, 0);
  await page.message(8, "zorro", "**Lunch** at [noon](https://example.com).");
  await page.live(false);
  assert.equal(page.phase(), "speaking");
  assert.deepEqual(
    page.spoken.map(({ text }) => text),
    ["Lunch at noon."],
  );
  assert.equal(page.listening(), 0);
  await page.playOut();
  assert.equal(page.phase(), "listening");
  assert.equal(page.listening(), 1);
});

test("provisional words are never sent", async (t) => {
  const page = browser(t);
  await page.begin();
  page.mic().hear(["Book the", true], ["fly", false]);
  await page.wait(1200);
  assert.equal(page.sends().length, 0);
  page.mic().hear(["Book the", true], ["flight", true]);
  await page.wait(1200);
  assert.equal(page.sends()[0]!.body.text, "Book the flight");
});

test("a sentence cut off before it is final is dropped, visibly", async (t) => {
  const page = browser(t);
  await page.begin();
  page.mic().hear(["Delete", true], ["every", false]);
  page.mic().finish();
  assert.match(page.note(), /nothing was sent/);
  await page.wait(1000);
  assert.equal(page.phase(), "listening");
  assert.equal(page.sends().length, 0);
});

test("an unconfirmed message is kept and retried with the same id", async (t) => {
  let answers = 0;
  const page = browser(t, {
    answer: () => (++answers === 1 ? new Response("down", { status: 502 }) : accepted()),
  });
  await page.begin();
  await page.say("Remember this");
  assert.equal(page.phase(), "unsent");
  assert.equal(page.find("call-note").attributes.role, "alert");
  assert.equal(page.listening(), 0);
  await page.press("call-retry");
  assert.equal(page.phase(), "thinking");
  assert.deepEqual(page.sends()[0], page.sends()[1]);
});

test("a page that is not the server's answer does not confirm a message, but the chat does", async (t) => {
  const page = browser(t, { answer: () => new Response("<p>Sign in</p>") });
  await page.begin();
  await page.say("Hello");
  assert.equal(page.phase(), "unsent");
  await page.message(6, "owner", "Hello");
  assert.equal(page.phase(), "thinking");
});

test("mute closes the microphone and drops what was being said", async (t) => {
  const page = browser(t);
  await page.begin();
  page.mic().hear(["Private", true]);
  await page.press("call-mute");
  assert.equal(page.phase(), "muted");
  assert.equal(page.listening(), 0);
  await page.wait(5000);
  assert.equal(page.sends().length, 0);
  await page.press("call-mute");
  assert.equal(page.phase(), "listening");
  assert.equal(page.listening(), 1);
});

test("with the speaker off, replies are shown and not spoken", async (t) => {
  const page = browser(t);
  await page.begin();
  await page.press("call-speaker");
  await page.say("Status?");
  await page.message(6, "owner", "Status?");
  await page.message(7, "zorro", "All good.");
  await page.live(false);
  assert.equal(page.spoken.length, 0);
  assert.equal(page.find("call-reply").textContent, "All good.");
  assert.equal(page.phase(), "listening");
});

test("cancel discards words, stops a turn, and skips a reply", async (t) => {
  const page = browser(t);
  await page.begin();
  assert.equal(page.find("call-cancel").disabled, true);
  page.mic().hear(["Never mind", true]);
  await page.press("call-cancel");
  await page.wait(5000);
  assert.equal(page.requests.length, 0);
  assert.equal(page.phase(), "listening");

  await page.say("Start");
  await page.press("call-cancel");
  assert.deepEqual(page.requests.at(-1), { path: "/stop", body: { thread: "main" } });
  assert.equal(page.phase(), "listening");

  await page.say("Again");
  await page.message(6, "owner", "Again");
  await page.message(7, "zorro", "A long story.");
  await page.live(false);
  assert.equal(page.phase(), "speaking");
  await page.press("call-cancel");
  await page.wait(400);
  assert.equal(page.phase(), "listening");
});

test("a message cancelled while it is being sent is stopped once it has arrived", async (t) => {
  const sending = Promise.withResolvers<Response>();
  const page = browser(t, {
    answer: ({ path }) => (path === "/send" ? sending.promise : accepted()),
  });
  await page.begin();
  await page.say("Wait");
  assert.equal(page.phase(), "sending");
  await page.press("call-cancel");
  assert.equal(page.requests.length, 1);
  sending.resolve(accepted());
  await page.settle();
  assert.equal(page.requests.at(-1)!.path, "/stop");
  assert.equal(page.phase(), "listening");
});

test("a failed run is reported and the call goes on", async (t) => {
  const page = browser(t);
  await page.begin();
  await page.say("Try it");
  await page.message(6, "owner", "Try it");
  await page.live(true);
  await page.live(false, { error: "model unavailable" });
  assert.match(page.note(), /model unavailable/);
  assert.equal(page.phase(), "listening");
});

test("every way out releases the microphone and the connection", async (t) => {
  const exits: Record<string, (page: ReturnType<typeof browser>) => unknown> = {
    end: (page) => page.press("call-end"),
    close: (page) => page.press("call-close"),
    leaving: (page) => page.listeners.pagehide!(),
    "another tab": (page) => page.channels[0]!.onmessage!(),
    "blocked microphone": (page) => page.mic().finish("not-allowed"),
    "lost microphone": (page) => page.tracks[0]!.onended!(),
  };
  for (const [name, exit] of Object.entries(exits))
    await t.test(name, async (t) => {
      const page = browser(t, { storage: { "zorro.call.microphone": "desk-mic" } });
      await page.begin();
      assert.equal(page.tracks[0]!.live, true);
      assert.equal(page.mic().track, page.tracks[0]);
      page.mic().hear(["Half a", true], ["sentence", false]);
      await exit(page);
      await page.wait(60_000);
      assert.equal(page.listening(), 0);
      assert.ok(page.tracks.every((track) => !track.live));
      assert.ok(page.sources.every((source) => source.closed));
      assert.ok(page.channels.every((channel) => channel.closed));
      assert.equal(page.sends().length, 0);
      assert.equal(page.phase(), "ready");
    });
});

test("a microphone granted after the call ended is released at once", async (t) => {
  const granted = Promise.withResolvers<unknown>();
  const page = browser(t, {
    storage: { "zorro.call.microphone": "desk-mic" },
    getUserMedia: () => granted.promise,
  });
  await page.begin();
  await page.press("call-end");
  const track = new FakeTrack();
  granted.resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
  await page.settle();
  assert.equal(track.live, false);
  assert.equal(page.recognitions.length, 0);
});

test("a browser that cannot choose a microphone says so and uses its default", async (t) => {
  const page = browser(t, { takesTracks: false });
  await page.begin();
  const picker = page.find("call-microphone");
  picker.value = "desk-mic";
  picker.onchange!();
  await page.settle();
  assert.match(page.note(), /default microphone/);
  assert.equal(picker.disabled, true);
  assert.equal(page.tracks[0]!.live, false);
  assert.equal(page.listening(), 1);
});

test("hiding the tab pauses listening", async (t) => {
  const page = browser(t);
  await page.begin();
  page.document.hidden = true;
  page.listeners.visibilitychange!();
  assert.equal(page.phase(), "paused");
  assert.equal(page.listening(), 0);
  page.document.hidden = false;
  page.listeners.visibilitychange!();
  await page.settle();
  assert.equal(page.phase(), "listening");
  assert.equal(page.listening(), 1);
});

test("a reconnect speaks a reply that was missed, once", async (t) => {
  const page = browser(t);
  await page.begin();
  await page.say("Any mail?");
  const source = page.sources[0]!;
  source.readyState = 2;
  source.onerror!();
  await page.wait(3000);
  assert.equal(page.sources.length, 2);
  const messages = [
    { id: "5", role: "zorro", text: "Old news" },
    { id: "6", role: "owner", text: "Any mail?" },
    { id: "7", role: "zorro", text: "Two letters." },
  ];
  await page.event({ type: "history", messages });
  await page.event({ type: "history", messages });
  await page.live(false);
  assert.deepEqual(
    page.spoken.map(({ text }) => text),
    ["Two letters."],
  );
});

const trip = { id: "42", title: "Trip" };
const missing = () => new Response("No such thread", { status: 404 });

test("a call from a side chat stays in it when another chat is opened", async (t) => {
  const page = browser(t, { chat: trip });
  await page.begin();
  assert.equal(page.label(), "Side chat: Trip");
  assert.equal(page.sources[0]!.url, "/events?thread=42");
  await page.say("Any trains?");
  await page.press("call-avatar");
  assert.equal(page.find("call-panel").hidden, true);

  page.show("main", "Main chat");
  assert.equal(page.label(), "Side chat: Trip (not the chat that is open)");
  assert.equal(page.find("call-panel").hidden, false, "the panel comes back to say so");
  await page.message(6, "owner", "Any trains?");
  await page.message(7, "zorro", "Two.");
  await page.live(false);
  assert.deepEqual(
    page.spoken.map(({ text }) => text),
    ["Two."],
  );
  await page.playOut();
  await page.say("Book one");
  await page.press("call-cancel");
  assert.deepEqual(
    page.requests.map(({ path, body }) => [path, body.thread]),
    [
      ["/send", "42"],
      ["/send", "42"],
      ["/stop", "42"],
    ],
  );
  assert.equal(page.phase(), "listening");
  assert.equal(page.sources.length, 1);

  await page.press("call-end");
  assert.equal(page.label(), "Main chat", "the next call would be in the open chat");
  await page.press("call-start");
  assert.equal(page.sources[1]!.url, "/events");
});

test("a chat opened before the start is the one that is called", async (t) => {
  const page = browser(t, { chat: trip });
  page.open();
  await page.settle();
  page.show("43", "Garden");
  assert.equal(page.label(), "Side chat: Garden");
  await page.press("call-start");
  assert.equal(page.sources[0]!.url, "/events?thread=43");
});

test("trying again after a switch repeats the same message in the same side chat", async (t) => {
  let answers = 0;
  const page = browser(t, {
    chat: trip,
    answer: () => (++answers === 1 ? new Response("down", { status: 502 }) : accepted()),
  });
  await page.begin();
  await page.say("Remember this");
  assert.equal(page.phase(), "unsent");
  page.show("main", "Main chat");
  await page.press("call-retry");
  assert.equal(page.phase(), "thinking");
  assert.equal(page.sends()[1]!.body.thread, "42");
  assert.deepEqual(page.sends()[0], page.sends()[1]);
});

test("a stop that comes after the call ended still goes to its side chat", async (t) => {
  const sending = Promise.withResolvers<Response>();
  const page = browser(t, {
    chat: trip,
    answer: ({ path }) => (path === "/send" ? sending.promise : accepted()),
  });
  await page.begin();
  await page.say("Wait");
  await page.press("call-cancel");
  await page.press("call-end");
  page.show("main", "Main chat");
  sending.resolve(accepted());
  await page.settle();
  assert.deepEqual(page.requests.at(-1), { path: "/stop", body: { thread: "42" } });
});

test("a restarting server is waited for in the side chat, and a deleted chat ends the call", async (t) => {
  let history = () => new Response("restarting", { status: 502 });
  const page = browser(t, { chat: trip, history: () => history() });
  await page.begin();
  page.refuse();
  await page.wait(3000);
  assert.deepEqual(
    page.sources.map(({ url }) => url),
    ["/events?thread=42", "/events?thread=42"],
  );
  assert.equal(page.checks.at(-1), "/history?thread=42&limit=1");

  history = missing;
  page.refuse();
  await page.wait(3000);
  assert.equal(page.phase(), "ready");
  assert.match(page.note(), /no longer exists/);
  await page.wait(60_000);
  assert.equal(page.sources.length, 2, "it does not go on in the main chat");
  assert.equal(page.sources[1]!.closed, true);
  assert.equal(page.listening(), 0);
  assert.equal(page.requests.length, 0);
});

test("a deleted side chat ends the call and nothing goes to the main chat", async (t) => {
  type Page = ReturnType<typeof browser>;
  const cases: Record<string, { refused?: string; act: (page: Page) => Promise<void>; paths: string[] }> = {
    "seen in the list": {
      act: (page) => page.event({ type: "threads", threads: [{ id: "main", title: "Main chat" }] }),
      paths: [],
    },
    "seen on sending": { refused: "/send", act: (page) => page.say("Hello"), paths: ["/send"] },
    "seen on stopping": {
      refused: "/stop",
      act: async (page) => {
        await page.say("Hello");
        await page.press("call-cancel");
      },
      paths: ["/send", "/stop"],
    },
  };
  for (const [name, { refused, act, paths }] of Object.entries(cases))
    await t.test(name, async (t) => {
      const page = browser(t, {
        chat: trip,
        history: missing,
        answer: ({ path }) => (path === refused ? missing() : accepted()),
      });
      await page.begin();
      await act(page);
      assert.equal(page.phase(), "ready");
      assert.match(page.note(), /no longer exists/);
      assert.equal(page.find("call-note").attributes.role, "alert");
      await page.wait(60_000);
      assert.equal(page.listening(), 0);
      assert.equal(page.sources.length, 1);
      assert.deepEqual(
        page.requests.map(({ path, body }) => [path, body.thread]),
        paths.map((path) => [path, "42"]),
      );
    });
});

test("a call follows a new name, and an old list does not end it", async (t) => {
  const page = browser(t, { chat: trip });
  await page.begin();
  await page.event({ type: "threads", threads: [{ id: "42", title: "Lisbon" }] });
  assert.equal(page.label(), "Side chat: Lisbon");
  await page.event({ type: "threads", threads: [{ id: "main", title: "Main chat" }] });
  assert.equal(page.phase(), "listening");
});

test("only the main chat or a proper chat id can be called", async (t) => {
  await t.test("the desk has no chat open", async (t) => {
    const page = browser(t);
    page.open();
    await page.settle();
    assert.equal(page.label(), "Main chat");
    await page.press("call-start");
    assert.equal(page.sources[0]!.url, "/events");
  });
  for (const id of ["", "main&x=1", "42/../7", "1234567890123456"])
    await t.test(JSON.stringify(id), async (t) => {
      const page = browser(t, { chat: { id, title: "Odd" } });
      page.open();
      await page.settle();
      await page.press("call-start");
      assert.equal(page.phase(), "ready");
      assert.match(page.note(), /can’t start in this chat/);
      assert.deepEqual([page.sources.length, page.requests.length, page.recognitions.length], [0, 0, 0]);
    });
});

test("without a speech service of your own, a call says that the browser listens", async (t) => {
  for (const [name, speechStatus] of Object.entries({
    "not set up": () => Response.json({ enabled: false, ready: false, detail: "Speech is not set up." }),
    "no such plugin": () => new Response("Not found", { status: 404 }),
  }))
    await t.test(name, async (t) => {
      const page = browser(t, { speechStatus });
      page.open();
      await page.settle();
      assert.match(page.find("call-about").textContent, /Your browser turns speech into text/);
      await page.begin();
      assert.equal(page.listening(), 1);
    });
});

test("the browser listens only when that was chosen or there is nothing else", async (t) => {
  const failing: Record<string, () => Response> = {
    "no answer": () => {
      throw new TypeError("offline");
    },
    "signed out": () => new Response("Sign in again", { status: 401 }),
    "not ready": () =>
      Response.json({ enabled: true, ready: false, detail: "The voice service could not be reached." }),
    "no way to record": () => Response.json({ enabled: true, ready: true, detail: "Ready." }),
  };
  for (const [name, speechStatus] of Object.entries(failing))
    await t.test(name, async (t) => {
      const page = browser(t, { speechStatus });
      page.open();
      await page.settle();
      await page.press("call-start");
      assert.equal(page.phase(), "ready");
      assert.equal(page.find("call-note").attributes.role, "alert");
      assert.notEqual(page.note(), "");
      assert.deepEqual([page.recognitions.length, page.requests.length], [0, 0]);
      assert.ok(page.sources.every((source) => source.closed));

      // The same trouble does not matter to someone who chose the browser.
      page.stored.set("zorro.voice.engine", "browser");
      await page.begin();
      assert.equal(page.listening(), 1);
    });
});

test("what the browser lacks is said out in the open", async (t) => {
  await t.test("no speech recognition", async (t) => {
    const page = browser(t, { recognition: false });
    page.open();
    await page.settle();
    assert.match(page.note(), /no speech recognition/);
    assert.equal(page.find("call-note").attributes.role, "alert");
    assert.equal(page.find("call-start").disabled, true);
  });
  await t.test("no secure address", async (t) => {
    const page = browser(t, { secure: false });
    page.open();
    await page.settle();
    assert.match(page.note(), /https/);
    assert.equal(page.find("call-start").disabled, true);
  });
  await t.test("no speech output", async (t) => {
    const page = browser(t, { speech: false });
    await page.begin();
    assert.match(page.note(), /can’t speak/);
    assert.equal(page.find("call-speaker").disabled, true);
  });
});
