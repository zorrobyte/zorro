/**
 * Messages whose sending was cut off, also by loading the page again. These tests use the real app in the installed
 * Chrome, with a temporary home and a scripted model, and only change what passes between the two: a message may reach
 * the server or not, and the page may hear nothing, an error or a lost connection. They are skipped where
 * browser-fixture.ts says so; reconnect.test.ts covers the server's side.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { bubble, composer, fixture, options, type Script } from "./browser-fixture.ts";
import { save } from "./fixtures/ui-smoke.ts";

interface Posted {
  id: string;
  text: string;
  thread?: string;
  replyTo?: string;
  attachments?: string[];
}
interface Kept {
  id: string;
  message: Omit<Posted, "id">;
  draft?: string;
}
interface Item {
  id: string;
  role: string;
  text: string;
  replyTo?: { id: string };
  attachments?: string[];
}

async function open(t: TestContext, script: Script = {}, blockStorage = false) {
  const browser = await fixture(t, script);
  const { app, context, page } = browser;
  if (blockStorage)
    await context.addInitScript(
      "Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } })",
    );
  /** Everything the page posted as a message, whether it got anywhere or not. */
  const posted: Posted[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/send") posted.push(request.postDataJSON() as Posted);
  });
  await browser.openChat();
  const button = page.getByRole("button", { name: "Send", exact: true });
  return {
    ...browser,
    button,
    posted,
    files: page.locator("#media-list li"),
    quote: page.locator("#replying .quote"),
    /**
     * Decides about the next message: whether the server takes it, and what the page hears. With "nothing" the request
     * stays open until the page is gone.
     */
    async intercept(taken: boolean, answer: "nothing" | "cut off" | 502) {
      const passed = Promise.withResolvers<void>();
      await page.route(
        (url) => url.pathname === "/send",
        async (route) => {
          if (taken) await save(app, "/send", route.request().postDataJSON() as Posted);
          if (answer === "cut off") await route.abort();
          else if (answer === 502) await route.fulfill({ status: 502, body: "" });
          passed.resolve();
        },
        { times: 1 },
      );
      return { passed: passed.promise };
    },
    async write(words: string) {
      await composer(page).fill(words);
      await button.click();
    },
    /** Waits until the page has dealt with the end of a request. */
    idle: () => page.waitForFunction("!document.getElementById('go').disabled"),
    box: () => composer(page).inputValue(),
    /** Loads the page again and waits until it has asked the server about a message. */
    async reload() {
      const asked = page.waitForResponse((response) => new URL(response.url()).pathname === "/send/status");
      await page.reload();
      return (await asked).status();
    },
    /** The messages this tab has stored as unconfirmed. */
    kept: () =>
      page.evaluate("JSON.parse(sessionStorage.getItem('zorro:drafts') ?? '{}').unsure ?? []") as Promise<
        Kept[]
      >,
    settled: () =>
      page.waitForFunction("!('unsure' in JSON.parse(sessionStorage.getItem('zorro:drafts') ?? '{}'))"),
    /** What the owner wrote in a chat, as the server has it. */
    async stored(thread = "main") {
      const response = await app.fetch(new Request(`http://localhost/history?thread=${thread}&limit=200`));
      assert.equal(response.status, 200);
      const { messages } = (await response.json()) as { messages: Item[] };
      return messages.filter(({ role }) => role === "owner");
    },
    /** Makes a side chat and opens it. Returns its id. */
    async newChat() {
      const from = page.url();
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await page.waitForURL((url) => url.href !== from);
      const { hash } = new URL(page.url());
      await page.locator(`#side-list a[href="${hash}"][aria-current]`).waitFor();
      return hash.split("/")[1]!;
    },
    /** Opens a chat by its address, since one without messages is not in the list. */
    async visit(thread: string) {
      await page.evaluate(`location.hash = "#thread/${thread}"`);
      await page.locator(`#threads a[href="#thread/${thread}"][aria-current]`).waitFor();
    },
  };
}
const texts = (items: { text: string }[]) => items.map(({ text }) => text);

test("unsent replies stay with their own drafts, across chat switches and reloads", options, async (t) => {
  const { box, button, clean, newChat, page, posted, quote, stored, visit, write } = await open(t);
  await write("Original main");
  await bubble(page, "zorro", "Nothing to add.").waitFor();
  await bubble(page, "owner", "Original main").locator("[data-act=reply]").click();
  await composer(page).fill("Reply in main");
  const side = await newChat();
  await quote.waitFor({ state: "hidden" });
  await write("Original side");
  await bubble(page, "zorro", "Nothing to add.").waitFor();
  await bubble(page, "owner", "Original side").locator("[data-act=reply]").click();
  await composer(page).fill("Reply in side");
  await page.reload();
  await quote.filter({ hasText: "Original side" }).waitFor();
  assert.equal(await box(), "Reply in side");
  assert.doesNotMatch(String(await page.evaluate("sessionStorage.getItem('zorro:drafts')")), /Original/);
  await visit("main");
  await quote.filter({ hasText: "Original main" }).waitFor();
  assert.equal(await box(), "Reply in main");
  assert.equal(posted.length, 2);
  await button.click();
  await bubble(page, "owner", "Reply in main").waitFor();
  const main = await stored();
  assert.equal(main.at(-1)!.replyTo?.id, main[0]!.id);
  await visit(side);
  await quote.filter({ hasText: "Original side" }).waitFor();
  await page.getByRole("button", { name: "Cancel reply" }).click();
  await page.reload();
  await bubble(page, "owner", "Original side").waitFor();
  assert.equal(await quote.isVisible(), false);
  assert.equal(await box(), "Reply in side");
  await visit("main");
  await bubble(page, "owner", "Reply in main").waitFor();
  assert.equal(await quote.isVisible(), false);
  assert.equal(await box(), "");
  assert.equal(posted.length, 3);
  clean();
});

test(
  "a hidden or deleted target is dropped on return without losing the unsent words",
  options,
  async (t) => {
    const { app, box, clean, newChat, page, posted, quote, stored, visit, write } = await open(t);
    for (const action of ["hide", "delete"]) {
      const side = await newChat();
      const words = `Target to ${action}`;
      await write(words);
      await bubble(page, "zorro", "Nothing to add.").waitFor();
      await bubble(page, "owner", words).locator("[data-act=reply]").click();
      await composer(page).fill("Keep me");
      const id = (await stored(side))[0]!.id;
      await visit("main");
      await save(app, "/messages/context", { thread: side, id, action, stop: true });
      await visit(side);
      await page.getByText("The original message is unavailable.", { exact: false }).waitFor();
      assert.equal(await box(), "Keep me");
      assert.equal(await quote.isVisible(), false);
      assert.equal(
        await page.evaluate("JSON.parse(sessionStorage.getItem('zorro:drafts')).replies"),
        undefined,
      );
    }
    assert.equal(posted.length, 2);
    clean();
  },
);

test(
  "an older reply waits for a verified target and ignores a late lookup from a different chat",
  options,
  async (t) => {
    const { app, button, clean, newChat, page, posted, quote, stored, visit, write } = await open(t);
    await write("Past target");
    await bubble(page, "zorro", "Nothing to add.").waitFor();
    await bubble(page, "owner", "Past target").locator("[data-act=reply]").click();
    await composer(page).fill("Still relevant");
    const id = (await stored())[0]!.id;
    const side = await newChat();
    const { main, ctx } = app.zorro;
    for (let i = 1; i <= 101; i++) {
      const task = await main.submit(
        { type: "write", entry: { kind: "zorro.nudge", data: { text: `Update ${i}`, at: i } } },
        ctx,
      );
      await task.wait(ctx);
    }
    const around = (url: URL) => url.pathname === "/history" && url.searchParams.get("around") === id;
    await page.route(around, (route) => route.abort(), { times: 1 });
    await visit("main");
    await quote.filter({ hasText: "Couldn’t load" }).waitFor();
    assert.equal(await button.isDisabled(), true);
    await composer(page).press("Enter");
    assert.equal(posted.length, 1);
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    await page.route(
      around,
      async (route) => {
        started.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    await page.locator("#retry-reply").click();
    await started.promise;
    await visit(side);
    const done = page.waitForResponse((r) => around(new URL(r.url())));
    release.resolve();
    await (await done).finished();
    assert.equal(await quote.isVisible(), false);
    await visit("main");
    await quote.filter({ hasText: "Past target" }).waitFor();
    assert.equal(await bubble(page, "owner", "Past target").count(), 0, "history stays at the latest page");
    await button.click();
    await bubble(page, "owner", "Still relevant").waitFor();
    assert.equal((await stored()).at(-1)!.replyTo?.id, id);
    clean();
  },
);

test("a message that arrived is not offered again after a reload, in any chat", options, async (t) => {
  const { box, clean, intercept, kept, newChat, page, posted, reload, settled, stored, visit, write } =
    await open(t);
  for (const thread of ["main", await newChat()]) {
    await visit(thread);
    const before = posted.length;
    const words = `Buy milk for ${thread}`;
    const { passed } = await intercept(true, "nothing");
    await write(words);
    await passed;
    const [record] = await kept();
    assert.deepEqual([record?.id, record?.message.text], [posted.at(-1)!.id, words], "stored as it leaves");
    // What is written meanwhile is the next message.
    await composer(page).fill("and bread");

    assert.equal(await reload(), 200);
    await settled();
    await bubble(page, "owner", words).waitFor();
    assert.equal(await box(), "and bread");
    assert.equal(posted.length, before + 1, "loading the page sends nothing");
    assert.deepEqual(texts(await stored(thread)), [words]);
    await composer(page).fill("");
  }
  clean();
});

test(
  "a message that never arrived is back after a reload, and goes out once under its id",
  options,
  async (t) => {
    const { box, button, clean, idle, intercept, page, posted, reload, settled, stored, write } =
      await open(t);
    const { passed } = await intercept(false, "nothing");
    await write("Buy milk");
    await passed;
    assert.equal(await box(), "");
    assert.equal(await reload(), 404);
    assert.equal(await box(), "Buy milk");
    // Once more, now that it is a draft again: its words must not double.
    assert.equal(await reload(), 404);
    assert.equal(await box(), "Buy milk");
    assert.equal(posted.length, 1, "loading the page sends nothing");
    assert.deepEqual(await stored(), []);

    await button.click();
    await bubble(page, "owner", "Buy milk").waitFor();
    await settled();
    assert.equal(await box(), "");
    assert.equal(posted.length, 2);
    assert.deepEqual(posted[1], posted[0]);
    assert.deepEqual(texts(await stored()), ["Buy milk"]);

    // Confirmed, so the same words are a new message.
    await idle();
    await write("Buy milk");
    await bubble(page, "owner", "Buy milk").nth(1).waitFor();
    assert.notEqual(posted[2]!.id, posted[0]!.id);
    assert.deepEqual(texts(await stored()), ["Buy milk", "Buy milk"]);
    clean();
  },
);

test(
  "the warning of a lost send survives unrelated activity and stays in its own chat",
  options,
  async (t) => {
    const {
      app,
      box,
      button,
      clean,
      idle,
      intercept,
      newChat,
      page,
      posted,
      reload,
      settled,
      stored,
      visit,
      write,
    } = await open(t, { "Another device": "Seen elsewhere." });
    const warning = page.getByText("Send unconfirmed");
    const { passed } = await intercept(false, "cut off");
    await write("Pick up the tickets");
    await passed;
    await idle();
    await warning.waitFor();
    // A different device sends while the owner is checking. Its live and idle events say nothing about our send.
    await save(app, "/send", { text: "Another device" });
    await bubble(page, "zorro", "Seen elsewhere.").waitFor();
    await page.locator('#status[data-state="idle"]').waitFor();
    assert.ok(await warning.isVisible(), "the other reply cannot confirm this message");
    await newChat();
    assert.equal(await warning.isVisible(), false);
    await visit("main");
    await warning.waitFor();
    await page.setViewportSize({ width: 320, height: 640 });
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await page.getByRole("button", { name: "Dismiss send warning" }).click();
    assert.equal(await warning.isVisible(), false);
    assert.equal(await box(), "Pick up the tickets");
    assert.equal(await reload(), 404);
    assert.equal(await warning.isVisible(), false, "dismissal lasts across a reload");
    await button.click();
    await settled();
    await idle();
    assert.deepEqual(posted[1], posted[0], "dismissing keeps the original id for a safe retry");
    assert.deepEqual(texts(await stored()), ["Another device", "Pick up the tickets"]);
    clean();
  },
);

test("a stalled send and a stalled receipt cannot lock up the composer", options, async (t) => {
  const { box, button, clean, idle, intercept, page, posted, settled, stored, write } = await open(t);
  // Let the test expire the active deadline after the request reaches the network, without a real 20-second wait.
  const timer = await page.evaluateHandle(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let active: AbortController | undefined;
    AbortSignal.timeout = (ms) => {
      if (ms !== 20_000) return timeout(ms);
      active = new AbortController();
      return active.signal;
    };
    return () => {
      if (!active) return false;
      active.abort(new DOMException("Timed out", "TimeoutError"));
      active = undefined;
      return true;
    };
  });
  const { passed } = await intercept(false, "nothing");
  const checked = page.waitForResponse((r) => new URL(r.url()).pathname === "/send/status");
  await write("Reserve two tickets");
  await passed;
  assert.ok(await timer.evaluate((expire) => expire()), "a deadline protects the send");
  await idle();
  await page.getByText("Send unconfirmed").waitFor();
  assert.equal(await box(), "Reserve two tickets");
  assert.equal((await checked).status(), 404);
  assert.equal(posted.length, 1, "no automatic resend");

  const held = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/send/status",
    () => held.resolve(),
    { times: 1 },
  );
  await button.click();
  await held.promise;
  assert.ok(await timer.evaluate((expire) => expire()), "the owner's retry bounds the receipt check");
  await settled();
  await idle();
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1], posted[0]);
  assert.deepEqual(texts(await stored()), ["Reserve two tickets"]);
  clean();
});

test("a refused send shows its reason instead of a delivery warning", options, async (t) => {
  const { box, clean, idle, page, write } = await open(t);
  await page.route("**/send", (route) => route.fulfill({ status: 409, body: "Please reattach this file." }));
  await write("Read the quote");
  await idle();
  await page.locator("#state.bad", { hasText: "Please reattach this file." }).waitFor();
  assert.equal(await page.getByText("Send unconfirmed").isVisible(), false);
  assert.equal(await box(), "Read the quote");
  clean();
});

test("when only the answer is lost, the message leaves the box without a reload", options, async (t) => {
  const { box, clean, idle, intercept, page, posted, settled, stored, write } = await open(t);
  for (const [index, answer] of (["cut off", 502] as const).entries()) {
    const words = `Message ${index}`;
    const { passed } = await intercept(true, answer);
    await write(words);
    await passed;
    await idle();
    await settled();
    await bubble(page, "owner", words).waitFor();
    assert.equal(await box(), "");
    assert.equal(await page.getByText("Send unconfirmed").isVisible(), false);
  }
  assert.equal(posted.length, 2);
  assert.deepEqual(texts(await stored()), ["Message 0", "Message 1"]);
  clean();
});

test("without a receipt the message stays, and sending it again makes no second one", options, async (t) => {
  const { box, button, clean, idle, intercept, page, posted, settled, stored, write } = await open(t);
  await page.route(
    (url) => url.pathname === "/send/status",
    (route) => route.abort(),
  );
  const { passed } = await intercept(true, "nothing");
  await write("Buy milk");
  await passed;
  const failed = page.waitForEvent("requestfailed", (request) => request.url().includes("/send/status"));
  await page.reload();
  await failed;
  await bubble(page, "owner", "Buy milk").waitFor();
  assert.equal(await box(), "Buy milk", "nothing says yet that it is the same message");
  assert.equal(posted.length, 1);

  await button.click();
  await settled();
  await idle();
  assert.equal(await box(), "");
  assert.deepEqual(posted[1], posted[0]);
  assert.deepEqual(texts(await stored()), ["Buy milk"]);
  clean();
});

test("a changed draft is a new message and stays when the first one is confirmed", options, async (t) => {
  const { box, button, clean, intercept, page, posted, settled, stored, write } = await open(t);
  const { passed } = await intercept(true, "nothing");
  await write("Buy milk");
  await passed;
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/send/status",
    async (route) => {
      asked.resolve();
      await answer.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.reload();
  await asked.promise;
  assert.equal(await box(), "Buy milk");
  await composer(page).fill("Buy oat milk");
  answer.resolve();
  await settled();
  assert.equal(await box(), "Buy oat milk");

  await button.click();
  await bubble(page, "owner", "Buy oat milk").waitFor();
  assert.equal(posted.length, 2);
  assert.notEqual(posted[1]!.id, posted[0]!.id);
  assert.deepEqual(texts(await stored()), ["Buy milk", "Buy oat milk"]);
  clean();
});

test("a changed draft of a message that never arrived does not take its id", options, async (t) => {
  const { clean, intercept, page, posted, reload, stored, write } = await open(t);
  const { passed } = await intercept(false, "nothing");
  await write("Buy milk");
  await passed;
  assert.equal(await reload(), 404);
  await write("Buy milk and bread");
  await bubble(page, "owner", "Buy milk and bread").waitFor();
  assert.equal(posted.length, 2);
  assert.notEqual(posted[1]!.id, posted[0]!.id);
  assert.deepEqual(texts(await stored()), ["Buy milk and bread"]);
  clean();
});

test("the reply and the files come back with the words, in their own chat only", options, async (t) => {
  const chat = await open(t);
  const { box, button, clean, files, intercept, newChat, page, posted } = chat;
  const { quote, reload, settled, stored, visit, write } = chat;
  const side = await newChat();
  await visit("main");
  await write("Hello");
  const answer = bubble(page, "zorro", "Nothing to add.");
  await answer.waitFor();
  await answer.locator("[data-act=reply]").click();
  await quote.waitFor();
  await page
    .getByLabel("Files to attach")
    .setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Noon.") }]);
  const ready = files.getByText("5 B", { exact: true });
  await ready.waitFor();

  const { passed } = await intercept(false, "nothing");
  await write("Read this");
  await passed;
  const first = posted.at(-1)!;
  assert.ok(first.replyTo);
  assert.equal(first.attachments?.length, 1);
  assert.equal(await reload(), 404);

  const complete = async () => {
    await ready.waitFor();
    await quote.waitFor();
    assert.match((await quote.textContent())!, /Nothing to add\./);
    assert.equal(await box(), "Read this");
  };
  await complete();
  await visit(side);
  await quote.waitFor({ state: "hidden" });
  assert.deepEqual([await box(), await files.count()], ["", 0]);
  await visit("main");
  await complete();

  await button.click();
  await bubble(page, "owner", "Read this").waitFor();
  await settled();
  await files.waitFor({ state: "detached" });
  await quote.waitFor({ state: "hidden" });
  assert.deepEqual(posted.at(-1), first, "the same id for the same words, chat, reply and file");
  const last = (await stored()).at(-1)!;
  assert.deepEqual(
    [last.text, last.replyTo?.id, last.attachments],
    ["Read this", first.replyTo, first.attachments],
  );
  assert.deepEqual(await stored(side), []);
  clean();
});

test("without its reply it is another message, also after a visit to another chat", options, async (t) => {
  const { box, button, clean, intercept, newChat, page, posted, quote, reload, stored, visit, write } =
    await open(t);
  const side = await newChat();
  await visit("main");
  await write("Hello");
  const answer = bubble(page, "zorro", "Nothing to add.");
  await answer.waitFor();
  await answer.locator("[data-act=reply]").click();
  const { passed } = await intercept(false, "nothing");
  await write("Why not?");
  await passed;
  assert.equal(await reload(), 404);
  await quote.waitFor();
  await page.getByRole("button", { name: "Cancel reply" }).click();
  await quote.waitFor({ state: "hidden" });
  await visit(side);
  await visit("main");
  assert.equal(await box(), "Why not?");
  assert.equal(await quote.isVisible(), false);

  await button.click();
  await bubble(page, "owner", "Why not?").waitFor();
  const [first, second] = posted.slice(-2) as [Posted, Posted];
  assert.ok(first.replyTo);
  assert.equal(second.replyTo, undefined);
  assert.notEqual(second.id, first.id);
  assert.equal((await stored()).at(-1)!.replyTo, undefined);
  clean();
});

test("the same words in two chats keep an id each", options, async (t) => {
  const chat = await open(t);
  const { box, button, clean, idle, intercept, kept, newChat, page } = chat;
  const { posted, reload, settled, stored, visit, write } = chat;
  const lose = async () => {
    const { passed } = await intercept(false, "cut off");
    await write("Same words");
    await passed;
    await idle();
    assert.equal(await box(), "Same words");
  };
  await lose();
  const side = await newChat();
  assert.equal(await box(), "");
  await lose();
  assert.notEqual(posted[0]!.id, posted[1]!.id);
  assert.equal(await reload(), 404);
  assert.deepEqual(
    (await kept()).map(({ id, message }) => [id, message.thread]),
    [
      [posted[1]!.id, side],
      [posted[0]!.id, undefined],
    ],
  );

  for (const [thread, first] of [
    ["main", posted[0]!],
    [side, posted[1]!],
  ] as const) {
    await visit(thread);
    assert.equal(await box(), "Same words");
    await button.click();
    await bubble(page, "owner", "Same words").waitFor();
    await idle();
    assert.deepEqual(posted.at(-1), first);
  }
  await settled();
  assert.equal(posted.length, 4);
  for (const thread of ["main", side]) assert.deepEqual(texts(await stored(thread)), ["Same words"]);
  clean();
});

test("a tapped option keeps its id over a reload and does not land in the box", options, async (t) => {
  const { box, clean, intercept, page, posted, reload, settled, stored, write } = await open(t, {
    "What is there to drink": "Which one?\n\n[[Tea]] [[Coffee]]",
  });
  await write("What is there to drink?");
  const tea = page.locator("#log [data-choice]", { hasText: "Tea" });
  await tea.waitFor();
  const { passed } = await intercept(false, "nothing");
  await tea.click();
  await passed;
  assert.equal(await reload(), 404);
  assert.equal(await box(), "");
  await tea.click();
  await bubble(page, "owner", "Tea").waitFor();
  await settled();
  assert.equal(posted.length, 3);
  assert.deepEqual(posted[2], posted[1]);
  assert.deepEqual(texts(await stored()), ["What is there to drink?", "Tea"]);
  clean();
});

test("a message that was stopped before it got into the chat can be sent anew", options, async (t) => {
  const { box, button, clean, intercept, page, posted, reload, settled, write } = await open(t);
  const { passed } = await intercept(false, "nothing");
  await write("Buy milk");
  await passed;
  await page.route(
    (url) => url.pathname === "/send/status",
    (route) => route.fulfill({ json: { ok: true, state: "stopped", finished: true } }),
    { times: 1 },
  );
  assert.equal(await reload(), 200);
  await settled();
  assert.equal(await box(), "Buy milk");
  await button.click();
  await bubble(page, "owner", "Buy milk").waitFor();
  assert.equal(posted.length, 2);
  assert.notEqual(posted[1]!.id, posted[0]!.id, "the old id would start nothing");
  clean();
});

test("without storage a message still keeps its id while the page is open", options, async (t) => {
  const { box, button, clean, idle, intercept, page, posted, stored, write } = await open(t, {}, true);
  assert.equal(
    await page.evaluate("(() => { try { return !!sessionStorage; } catch { return 'blocked'; } })()"),
    "blocked",
  );
  const { passed } = await intercept(false, "cut off");
  await write("Buy milk");
  await passed;
  await idle();
  assert.equal(await box(), "Buy milk");
  await button.click();
  await bubble(page, "owner", "Buy milk").waitFor();
  await idle();
  assert.equal(await box(), "");
  assert.deepEqual(posted[1], posted[0]);
  assert.deepEqual(texts(await stored()), ["Buy milk"]);
  await page.reload();
  await bubble(page, "owner", "Buy milk").waitFor();
  assert.equal(posted.length, 2);
  clean();
});

test("only so much is stored, and what is not understood is left out", options, async (t) => {
  const { box, clean, idle, kept, page, posted, write } = await open(t);
  await page.route(
    (url) => url.pathname === "/send",
    (route) => route.abort(),
  );
  const lose = async (words: string) => {
    await write(words);
    await idle();
    assert.equal(await box(), words);
  };
  const notes = Array.from({ length: 12 }, (_, index) => `Note ${index + 1}`);
  for (const note of notes) await lose(note);
  assert.equal(new Set(posted.map(({ id }) => id)).size, notes.length);
  const names = async () => (await kept()).map(({ message }) => message.text);
  assert.deepEqual(await names(), notes.slice(2).reverse(), "the newest ten");

  const long = "a".repeat(300_000);
  await lose(long);
  assert.deepEqual(await names(), notes.slice(3).reverse(), "a very long one is not stored a second time");
  await page.reload();
  assert.equal(await box(), long, "but its draft is");

  await page.evaluate(
    "sessionStorage.setItem('zorro:drafts', JSON.stringify({ main: 'Kept', 7: 5, unsure: [null, 'x', { id: 5 }, { id: 'a' }] }))",
  );
  await page.reload();
  await page.locator("#threads a", { hasText: "Main chat" }).waitFor();
  assert.equal(await box(), "Kept");
  assert.equal(posted.length, notes.length + 1);
  clean();
});
