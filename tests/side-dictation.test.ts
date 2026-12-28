/**
 * Dictation, live mode and reading aloud while the owner opens another chat. The script of page.html and voice.js run
 * together on made-up elements, with a made-up microphone, speaker, server and clock. Nothing is recorded or played.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const read = (file: string) => readFileSync(new URL(`../app/public/${file}`, import.meta.url), "utf8");
const pageScript = read("page.html").split("<script>")[1]!.split("</script>")[0]!;
const voiceScript = read("voice.js");

type Handler = (event: object) => unknown;
class Listeners {
  #all: [string, Handler][] = [];
  addEventListener(type: string, handler: Handler) {
    this.#all.push([type, handler]);
  }
  fire(type: string, event: object = {}) {
    for (const [wanted, handler] of this.#all) if (wanted === type) handler(event);
  }
}

/** Just enough of an element for both scripts. */
class FakeElement extends Listeners {
  [property: string]: unknown;
  id = "";
  value = "";
  textContent = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {} };
  append() {}
  before() {}
  remove() {}
  replaceChildren() {}
  setAttribute() {}
  focus() {}
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  dispatchEvent(event: Event) {
    this.fire(event.type, event);
    (this[`on${event.type}`] as Handler | undefined)?.(event);
  }
  requestSubmit() {
    this.fire("submit");
    void (this.onsubmit as Handler)({ preventDefault() {} });
  }
}

/** The browser's speech recognition. `hear` works at any time, as a late result would. */
class Recognition {
  aborted = false;
  onresult?: (event: object) => void;
  onend?: () => void;
  start() {}
  stop() {}
  abort() {
    this.aborted = true;
    this.onend?.();
  }
  hear(words: string) {
    this.onresult?.({ results: [[{ transcript: words }]] });
  }
}
class Utterance {
  text: string;
  onend?: () => void;
  constructor(text: string) {
    this.text = text;
  }
}

type Sent = { text: string; thread?: string; attachments?: string[] };
type Options = {
  /** What was agreed to before, by its key in the storage. */
  consent?: Record<string, string>;
  /** Takes the place of the client in call.js. */
  speech?: object;
};

function open({ consent = { "zorro.voice.consent": "online" }, speech }: Options = {}) {
  const elements = new Map<string, FakeElement>();
  const created: FakeElement[] = [];
  const get = (id: string): FakeElement => {
    const found = created.find((element) => element.id === id) ?? elements.get(id);
    if (found) return found;
    const element = new FakeElement();
    element.id = id;
    element.hidden = id === "voice-ask" || id === "voice-panel";
    elements.set(id, element);
    return element;
  };

  let now = 0;
  let count = 0;
  const timers = new Map<number, { at: number; action: () => void }>();
  /** Lets everything run that waits for a promise and not for the clock. */
  const settle = () => new Promise<void>((done) => setImmediate(done));
  /** Lets this many milliseconds pass on the page. */
  async function tick(milliseconds = 0) {
    const end = now + milliseconds;
    for (;;) {
      await settle();
      const [due] = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at);
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].action();
    }
    now = end;
  }

  const storage = (initial: Record<string, string>) => {
    const values = new Map(Object.entries(initial));
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };
  const stored = storage(consent);
  const window = new Listeners();
  const document = Object.assign(new Listeners(), {
    hidden: false,
    head: new FakeElement(),
    createElement() {
      const element = new FakeElement();
      created.push(element);
      return element;
    },
    getElementById: (id: string) => (id === "media-list" || id === "voice" ? null : get(id)),
  });
  const microphones: Recognition[] = [];
  const spoken: Utterance[] = [];
  const streams: { onmessage?: (event: { data: string }) => void }[] = [];
  const sent: Sent[] = [];
  const server = { answer: async () => new Response("{}") };
  const context: Record<string, unknown> = {
    document,
    addEventListener: (type: string, handler: Handler) => window.addEventListener(type, handler),
    dispatchEvent: (event: Event) => window.fire(event.type, event),
    navigator: { language: "en-US", userAgent: "test" },
    localStorage: stored,
    sessionStorage: storage({ "zorro:drafts": JSON.stringify({ 3: "Side draft" }) }),
    location: { hash: "" },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (action: () => void) => action(),
    setTimeout(action: () => void, wait = 0) {
      timers.set(++count, { at: now + wait, action });
      return count;
    },
    clearTimeout: (timer: number) => void timers.delete(timer),
    fetch: async (path: string, init: { body?: string } = {}) => {
      if (path === "/send") sent.push(JSON.parse(init.body!) as Sent);
      return server.answer();
    },
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() {
        streams.push(this);
      }
      close() {}
    },
    SpeechRecognition: class extends Recognition {
      constructor() {
        super();
        microphones.push(this);
      }
    },
    SpeechSynthesisUtterance: Utterance,
    speechSynthesis: {
      getVoices: () => [],
      speak(utterance: Utterance) {
        // The page also says a silent blank, so that it may speak later.
        if (utterance.text.trim()) spoken.push(utterance);
      },
      cancel() {},
    },
    Notification: { permission: "default" },
    Option: class {},
    CustomEvent,
    Event,
    crypto,
    zorroSpeech: speech,
  };
  context.window = context;
  createContext(context);
  runInContext(pageScript, context);
  runInContext(voiceScript, context);

  const receive = (event: object) => streams.at(-1)!.onmessage!({ data: JSON.stringify(event) });
  return {
    document,
    get,
    microphones,
    receive,
    sent,
    server,
    spoken,
    stored: stored.values,
    tick,
    text: () => get("text").value,
    status: () => get("voice-status").textContent,
    write(words: string) {
      get("text").value = words;
      (get("text").oninput as () => void)();
    },
    async press(id: string) {
      (get(id).onclick as Handler)({ isTrusted: true });
      await tick();
    },
    /** What the page does when the address names another chat. */
    visit: (id: string) => (context.openThread as (id: string) => void)(id),
    history: (id: string, text: string) =>
      receive({
        type: "history",
        messages: [{ id, role: "zorro", text }],
        marks: { deleted: [], hidden: [], reactions: {}, checks: {} },
      }),
    reply: (id: string, text: string) => receive({ type: "message", message: { id, role: "zorro", text } }),
    said: () => spoken.map(({ text }) => text),
  };
}

/** The owner's own speech service. Its answers come when the test says, also after they were given up. */
type Recording = { busy: () => void; words: (words: string) => void; end: (problem: string) => void };
function service() {
  const checked = Promise.withResolvers<object>();
  const listening: Recording[] = [];
  const client = {
    engine: () => checked.promise,
    unlock() {},
    microphone: () => "",
    listen(_limits: object, on: Recording) {
      listening.push(on);
      return { stop() {}, abort() {} };
    },
  };
  const found = (problem = "") => checked.resolve({ kind: "local", offered: true, problem });
  return { client, listening, found };
}

test("dictation stays in the chat it was started in", async () => {
  const page = open();
  page.write("Main draft");
  await page.press("voice-mic");
  const [microphone] = page.microphones;
  assert.ok(microphone);
  microphone.hear("buy milk");
  assert.equal(page.text(), "Main draft buy milk");

  page.visit("3");
  assert.equal(page.text(), "Side draft");
  assert.equal(microphone.aborted, true);
  assert.match(page.status(), /Dictation ended because you opened another chat/);
  microphone.hear("buy milk and eggs");
  page.document.fire("keydown", { key: "Escape" });
  await page.tick(5000);
  assert.equal(page.text(), "Side draft", "neither a late result nor cancelling changes it");

  page.visit("main");
  assert.equal(page.text(), "Main draft buy milk");
  assert.equal(page.microphones.length, 1);
});

test("words that the speech service returns after a switch are dropped", async () => {
  const { client, listening, found } = service();
  found();
  const page = open({ speech: client, consent: { "zorro.voice.localConsent": "yes" } });
  await page.press("voice-mic");
  const [recording] = listening;
  assert.ok(recording);
  recording.busy();
  page.visit("3");
  recording.words("Too late");
  recording.end("");
  assert.equal(page.text(), "Side draft");
  assert.match(page.status(), /opened another chat/);
  page.visit("main");
  assert.equal(page.text(), "");
});

test("a start that was still being checked does not open the microphone in another chat", async (t) => {
  for (const button of ["voice-mic", "voice-live"])
    for (const problem of ["", "The service is off."])
      await t.test(`${button} ${problem}`, async () => {
        const { client, listening, found } = service();
        const page = open({ speech: client, consent: { "zorro.voice.localConsent": "yes" } });
        await page.press(button);
        page.visit("3");
        found(problem);
        await page.tick(5000);
        assert.deepEqual([listening.length, page.status(), page.text()], [0, "", "Side draft"]);
        // The next tap is this chat's own.
        await page.press(button);
        assert.equal(listening.length, problem ? 0 : 1);
        if (problem) assert.equal(page.status(), problem);
      });
});

test("the question about the microphone closes with its chat", async () => {
  const page = open({ consent: {} });
  await page.press("voice-mic");
  assert.equal(page.get("voice-ask").hidden, false);
  page.visit("3");
  assert.equal(page.get("voice-ask").hidden, true);
  await page.press("voice-yes");
  assert.deepEqual([page.microphones.length, page.stored.has("zorro.voice.consent")], [0, false]);

  await page.press("voice-mic");
  assert.equal(page.get("voice-ask").hidden, false, "it is asked again");
  await page.press("voice-no");
  assert.deepEqual([page.microphones.length, page.text()], [0, "Side draft"]);
});

test("live words that were not sent yet go back to their own chat", async () => {
  const page = open();
  page.write("Main draft");
  await page.press("voice-live");
  page.microphones[0]!.hear("When is lunch");
  page.visit("3");
  page.microphones[0]!.hear("When is lunch today");
  await page.tick(20_000);
  assert.deepEqual([page.sent, page.text(), page.microphones.length], [[], "Side draft", 1]);
  assert.match(page.status(), /Live ended because you opened another chat.*other chat’s message box/);
  page.visit("main");
  assert.equal(page.text(), "When is lunch\nMain draft");
});

test("live words that wait for an earlier message go back to their own chat", async (t) => {
  for (const ended of [false, true])
    await t.test(ended ? "after live was ended" : "while live is on", async () => {
      const page = open();
      const accepted = Promise.withResolvers<void>();
      page.server.answer = async () => {
        await accepted.promise;
        return new Response("{}");
      };
      page.write("First");
      page.get("form").requestSubmit();
      await page.press("voice-live");
      page.microphones[0]!.hear("Second");
      await page.tick(1550);
      if (ended) await page.press("voice-live");
      page.visit("3");
      accepted.resolve();
      await page.tick(20_000);
      assert.deepEqual(
        page.sent.map(({ text, thread }) => [text, thread]),
        [["First", undefined]],
      );
      assert.equal(page.text(), "Side draft");
      page.visit("main");
      assert.equal(page.text(), "Second");
    });
});

test("live words that were sent leave the next chat's draft alone, also when sending fails", async () => {
  const page = open();
  const lost = Promise.withResolvers<void>();
  page.server.answer = async () => {
    await lost.promise;
    return new Response(null, { status: 502 });
  };
  await page.press("voice-live");
  page.microphones[0]!.hear("When is lunch");
  await page.tick(1500);
  assert.equal(page.sent.length, 1);
  page.visit("3");
  lost.resolve();
  await page.tick(20_000);
  assert.deepEqual([page.sent.length, page.text(), page.microphones.length], [1, "Side draft", 1]);
  page.visit("main");
  assert.equal(page.text(), "When is lunch");
});

test("a reply stops being read out when another chat opens, and that chat's past is not read", async () => {
  const page = open();
  page.history("5", "Old main words.");
  await page.press("voice-live");
  page.reply("6", "First part.\nSecond part.");
  assert.deepEqual(page.said(), ["First part."]);

  page.visit("3");
  page.spoken[0]!.onend?.();
  page.history("9", "Old side words.");
  await page.tick(20_000);
  assert.deepEqual([page.said(), page.microphones.length], [["First part."], 1]);

  await page.press("voice-live");
  page.reply("10", "Side reply.");
  assert.deepEqual(page.said(), ["First part.", "Side reply."]);
});

test("work in one chat does not keep live mode in another from listening", async () => {
  const page = open();
  page.receive({ type: "live", busy: true, tools: [] });
  page.visit("3");
  await page.press("voice-live");
  assert.deepEqual([page.microphones.length, page.status()], [1, "Listening"]);
});
