/**
 * A chat of a messaging channel in the installed Chrome: it can be read, searched, copied and continued in a side chat,
 * and nothing in it writes. The pages come from the real app with a temporary home. The chats, their messages and the
 * event stream are made up here, so nothing reaches a channel. Skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { bubble, composer, fixture, heading, options, status } from "./browser-fixture.ts";
import { DESKTOP, PHONE, usable, watch } from "./fixtures/ui-smoke.ts";

interface Chat {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  busy: boolean;
  unread: number;
  channel?: "telegram";
}
interface Message {
  id: string;
  role: "owner" | "zorro";
  text: string;
  at: number;
}
/** What page.evaluate finds on the window. */
type Faked = { testSources: { tell(event: object): void }[] };

const chat = (id: string, title: string, more: Partial<Chat> = {}): Chat => ({
  id,
  title,
  pinned: false,
  archived: false,
  busy: false,
  unread: 0,
  ...more,
});
const MAIN = chat("main", "Main chat");
const TRIPS = chat("3", "Trips");
const TELEGRAM = chat("7", "Ferry questions", { channel: "telegram" });

const ANSWER = "Take the early ferry.\n\n- [ ] Pack the tent\n\n[[Nine]] [[Noon]]";
const HISTORY: Record<string, Message[]> = {
  "3": [{ id: "5", role: "zorro", text: "Bring a map.", at: 1 }],
  "7": [
    { id: "11", role: "owner", text: "Which ferry?", at: 1 },
    { id: "12", role: "zorro", text: ANSWER, at: 2 },
  ],
};
const MARKS = { deleted: [], hidden: [], reactions: {}, checks: {} };

/** Runs in the page before its own scripts. Every stream begins with the history, and then says what the test says. */
function fakeStreams({ history, marks }: { history: Record<string, object[]>; marks: object }) {
  const testSources: object[] = [];
  class Source {
    readyState = 1;
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor(address: string) {
      const thread = new URL(address, location.href).searchParams.get("thread") ?? "main";
      testSources.push(this);
      setTimeout(() => {
        if (this.readyState !== 1) return;
        this.tell({ type: "history", messages: history[thread] ?? [], older: false, marks });
        this.tell({ type: "live", busy: false, text: "", tools: [], waiting: false });
      });
    }
    /** Also when it is closed, as an event that was already on its way. */
    tell(event: object) {
      this.onmessage?.({ data: JSON.stringify(event) });
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.assign(window, { EventSource: Source, testSources });
}

async function start(t: TestContext, threads: Chat[] = [MAIN, TRIPS, TELEGRAM]) {
  const browser = await fixture(t);
  const { openChat, page } = browser;
  const { writes } = watch(browser);
  const server = {
    threads,
    /** Holds back the answer to the request for the list. */
    held: undefined as Promise<void> | undefined,
    channelsPage: 200,
    /** The bodies of the requests for a message and for a new chat. */
    sent: [] as Record<string, unknown>[],
    made: [] as Record<string, unknown>[],
  };
  const mock = (path: string, answer: (url: URL, method: string, body: string) => unknown) =>
    page.route(
      (url) => url.pathname === path,
      async (route) => {
        const request = route.request();
        const found = await answer(new URL(request.url()), request.method(), request.postData() ?? "{}");
        await route.fulfill(typeof found === "number" ? { status: found, body: "" } : { json: found });
      },
    );
  await mock("/threads", async (_url, method, body) => {
    if (method === "POST") {
      server.made.push(JSON.parse(body) as Record<string, unknown>);
      return { ok: true, id: String(20 + server.made.length) };
    }
    await server.held;
    return { threads: server.threads };
  });
  await mock("/threads/read", () => ({ ok: true }));
  await mock("/history", (url) => ({
    messages: HISTORY[url.searchParams.get("thread") ?? "main"] ?? [],
    older: false,
    newer: false,
    marks: MARKS,
  }));
  await mock("/send", (_url, _method, body) => {
    server.sent.push(JSON.parse(body) as Record<string, unknown>);
    return { status: "accepted" };
  });
  await mock("/search", () => ({
    results: [
      { thread: "7", title: TELEGRAM.title, id: "12", role: "zorro", at: 2, text: "Take the early ferry." },
    ],
    more: false,
  }));
  await mock("/channels", () => server.channelsPage);
  await page.addInitScript(fakeStreams, { history: HISTORY, marks: MARKS });
  await page.setViewportSize(DESKTOP);
  await openChat();

  /** An event on the newest stream, or on the one that many before it. */
  const tell = (event: object, before = 0) =>
    page.evaluate(
      ({ event, before }) => (window as unknown as Faked).testSources.at(-1 - before)!.tell(event),
      { event, before },
    );
  return {
    ...browser,
    server,
    writes,
    tell,
    list: (threads: Chat[], before?: number) => tell({ type: "threads", threads }, before),
    hint: page.locator("#channel"),
    link: page.getByRole("link", { name: "Manage channels", exact: true }),
    sheet: page.locator("#sheet"),
    address: () => new URL(page.url()).hash,
    async visit({ id, title }: Chat) {
      await page.locator(`#threads a[href="#thread/${id}"]`).click();
      await heading(page, title);
    },
  };
}

/** Everything in the chat that leads to a message. */
const CONTROLS = ["#text", "#voice-mic", "#voice-live", "#media-add", "#call", "#log [data-act=reply]"];

test(
  "a Telegram chat has no control that writes, and other chats keep theirs with drafts and files",
  options,
  async (t) => {
    const { clean, hint, link, page, server, tell, visit, writes } = await start(t);
    const visible = () => Promise.all(CONTROLS.map((selector) => page.locator(selector).first().isVisible()));
    await composer(page).fill("Half a thought");
    const files = page.locator("#media-list li");
    await page
      .getByLabel("Files to attach")
      .setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Noon.") }]);
    await files.getByText("5 B", { exact: true }).waitFor();
    const before = writes.length;

    await visit(TELEGRAM);
    const answer = bubble(page, "zorro", "Take the early ferry.");
    await answer.waitFor();
    await hint.getByText("This chat is in Telegram, so write there.").waitFor();
    assert.equal(await link.getAttribute("href"), "/channels");
    assert.deepEqual(
      await visible(),
      CONTROLS.map(() => false),
    );
    assert.equal(await files.first().isVisible(), false, "the file belongs to the main chat");
    for (const name of ["Nine", "Noon"])
      assert.equal(await answer.getByRole("button", { name, exact: true }).isDisabled(), true, name);
    assert.equal(await answer.getByRole("checkbox").isDisabled(), true);

    // What does not need a control either: keys, a submit by another script, a dropped file, and the list of shortcuts.
    await tell({ type: "live", busy: true, text: "Let me see", tools: [], waiting: false });
    await status(page, "Working");
    assert.equal(await page.locator("#go").isVisible(), false);
    for (const key of ["ControlOrMeta+j", "Enter", "Escape", "Shift+Escape"]) await page.keyboard.press(key);
    await page.evaluate("document.getElementById('form').requestSubmit()");
    const dropped = await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["x"], "x.txt", { type: "text/plain" }));
      const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer });
      document.getElementById("log")!.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(dropped, true, "the browser does not open the file");
    assert.equal(await page.evaluate("zorroHasFiles('7')"), false);
    assert.equal(await page.evaluate("typeof zorroCall"), "undefined");
    // What arrives later is shown, and brings no control back.
    await tell({
      type: "message",
      message: { id: "13", role: "zorro", text: "Or the late one. [[Late]]", at: 3 },
    });
    await tell({ type: "live", busy: false, text: "", tools: [], waiting: false });
    await bubble(page, "zorro", "Or the late one.").waitFor();
    await status(page, "Idle");
    assert.deepEqual(
      await visible(),
      CONTROLS.map(() => false),
    );
    const allowed = new Set(["/threads/read"]);
    assert.deepEqual(
      writes.slice(before).filter((path) => /^\/(send|stop|messages|context|media)/.test(path)),
      [],
    );
    assert.deepEqual(
      writes.slice(before).filter((path) => path.startsWith("/threads") && !allowed.has(path)),
      [],
    );

    await visit(TRIPS);
    await bubble(page, "zorro", "Bring a map.").waitFor();
    assert.equal(await hint.isVisible(), false);
    // The reply button only shows while its message is pointed at, which counts as visible.
    assert.deepEqual(
      await visible(),
      CONTROLS.map(() => true),
    );
    assert.equal(await page.evaluate("typeof zorroCall"), "function");
    assert.equal(await composer(page).inputValue(), "");
    await composer(page).fill("Which one?");
    await composer(page).press("Enter");
    await page.locator("#log .sending", { hasText: "Sent" }).waitFor();
    assert.deepEqual(
      server.sent.map(({ text, thread }) => [text, thread]),
      [["Which one?", "3"]],
    );

    await visit(MAIN);
    assert.equal(await composer(page).inputValue(), "Half a thought");
    await files.getByText("notes.txt", { exact: true }).waitFor();
    clean();
  },
);

test("a late list, a reload and an old stream do not bring the message box back", options, async (t) => {
  const plain = chat(TELEGRAM.id, TELEGRAM.title);
  const { address, clean, hint, link, list, page, server, visit } = await start(t, [MAIN, TRIPS, plain]);
  await visit(plain);
  await bubble(page, "zorro", "Take the early ferry.").waitFor();
  await composer(page).fill("Begun too early");
  await list([MAIN, TRIPS, TELEGRAM]);
  await hint.waitFor();
  assert.equal(await composer(page).isVisible(), false);
  assert.equal(await page.locator("#text").inputValue(), "", "no other script finds words to send");

  // The page knows it before the server has listed the chats again.
  const listed = Promise.withResolvers<void>();
  Object.assign(server, { threads: [MAIN, TRIPS, TELEGRAM], held: listed.promise, channelsPage: 404 });
  await page.reload();
  await bubble(page, "zorro", "Take the early ferry.").waitFor();
  assert.deepEqual([await hint.isVisible(), await composer(page).isVisible()], [true, false]);
  assert.equal(await page.locator("#side-list li").count(), 0);
  listed.resolve();
  await heading(page, TELEGRAM.title);
  await link.waitFor({ state: "hidden" });
  assert.equal(await hint.isVisible(), true, "without a page to manage channels, only the link is gone");

  // An event of the stream that was closed says nothing about the chats any more.
  await visit(TRIPS);
  await composer(page).waitFor();
  await list([MAIN, TRIPS, plain], 1);
  await visit(TELEGRAM);
  await hint.waitFor();
  assert.equal(await composer(page).isVisible(), false);

  // What was written before is still there if the chat turns out to be an ordinary one.
  await list([MAIN, TRIPS, plain]);
  await composer(page).waitFor();
  assert.equal(await hint.isVisible(), false);
  assert.equal(await composer(page).inputValue(), "Begun too early");
  await list([MAIN, TRIPS, TELEGRAM]);
  await hint.waitFor();

  // Deleted on another device.
  await list([MAIN, TRIPS]);
  await heading(page, "Main chat");
  assert.equal(address(), "#thread/main");
  await composer(page).waitFor();
  assert.deepEqual([await hint.isVisible(), await composer(page).inputValue()], [false, ""]);
  assert.deepEqual(server.sent, []);
  clean();
});

test("a Telegram chat is found, copied and continued in a side chat of the owner", options, async (t) => {
  const { address, clean, context, hint, list, origin, page, server, sheet, visit } = await start(t);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.locator("#words").fill("ferry");
  await page.locator("#results a").click();
  const answer = page.locator('#log [data-message="12"]');
  await answer.waitFor();
  await hint.waitFor();
  assert.equal(address(), "#thread/7/message/12");
  await page.locator("#words").fill("");
  await page.locator("#threads").waitFor();

  const menu = async () => {
    await answer.getByRole("button", { name: "Message options" }).click();
    await sheet.getByRole("button", { name: "Copy text", exact: true }).waitFor();
  };
  await menu();
  assert.equal(await sheet.getByRole("button", { name: "Reply", exact: true }).count(), 0);
  assert.equal(await sheet.locator(".emoji").count(), 0, "Zorro would be told about a reaction");
  await sheet.getByRole("button", { name: "Copy text", exact: true }).click();
  await page.locator("#state", { hasText: "Copied." }).waitFor();
  assert.equal(await page.evaluate("navigator.clipboard.readText()"), ANSWER);

  await menu();
  await sheet.getByRole("button", { name: "Continue in side chat", exact: true }).click();
  await heading(page, "Side chat");
  await page.locator("#text:focus").waitFor();
  assert.deepEqual([address(), await hint.isVisible()], ["#thread/21", false]);
  assert.deepEqual(server.made[0]!.source, { thread: "7", message: "12" });

  // One without a name or a message is not an empty chat to write in.
  await list([MAIN, TRIPS, { ...TELEGRAM, title: "" }]);
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL(/#thread\/22$/);
  await composer(page).waitFor();
  assert.deepEqual(server.made[1], {});

  // Another part of the app offers words to send. They wait in the main chat, unsent.
  await list([MAIN, TRIPS, TELEGRAM]);
  await visit(TELEGRAM);
  await hint.waitFor();
  await page.evaluate("zorroDraft('How do I ')");
  await heading(page, "Main chat");
  await page.locator("#text:focus").waitFor();
  assert.equal(await composer(page).inputValue(), "How do I ");
  await visit(TELEGRAM);
  assert.equal(await page.locator("#text").inputValue(), "");
  assert.deepEqual(server.sent, []);
  clean();
});

test("the line fits a phone and follows the language", options, async (t) => {
  const { clean, hint, page, visit } = await start(t);
  await visit(TELEGRAM);
  await hint.waitFor();
  await page.setViewportSize(PHONE);
  for (const [code, words, manage] of [
    ["es", "Este chat está en Telegram", "Gestionar canales"],
    ["fr", "Cette discussion est dans Telegram", "Gérer les canaux"],
    ["en", "This chat is in Telegram", "Manage channels"],
  ] as const) {
    await page.evaluate(`zorroLanguage.set(${JSON.stringify(code)})`);
    await hint.getByText(words).waitFor();
    await hint.getByRole("link", { name: manage, exact: true }).waitFor();
    await usable(page, "#channel");
  }
  clean();
});
