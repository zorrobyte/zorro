/**
 * "Continue in side chat" in the installed Chrome, against the real app with a temporary home. Skipped where
 * browser-fixture.ts says so. Answers get lost only between the server and the page: the server did its work.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Locator } from "playwright-core";
import { bubble, composer, fixture, heading, options, send, status } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save, usable, watch } from "./fixtures/ui-smoke.ts";

const ACTION = "Continue in side chat";
const QUESTION = "Plan the island trip";
const ANSWER = "Take the ferry at nine.";

interface Chat {
  id: string;
  title: string;
  source?: { thread: string; message: string; title: string };
  sourceUnavailable?: true;
}

/** The main chat with one question and its answer. */
async function start(t: TestContext) {
  const browser = await fixture(t, { [QUESTION]: ANSWER });
  const { app, openChat, page } = browser;
  const { writes } = watch(browser);
  await page.setViewportSize(DESKTOP);
  await openChat();
  await send(page, QUESTION);
  const question = bubble(page, "owner", QUESTION);
  const answer = bubble(page, "zorro", ANSWER);
  await answer.waitFor();
  await status(page, "Idle");
  const ask = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).json();
  return {
    ...browser,
    question,
    answer,
    writes,
    sheet: page.locator("#sheet"),
    action: page.locator("#sheet").getByRole("button", { name: ACTION, exact: true }),
    note: page.locator("#branch"),
    link: page.locator("#branch-link"),
    /** Waits until the line below the chat says this. */
    says: (words: string) => page.locator("#state", { hasText: words }).waitFor(),
    address: () => new URL(page.url()).hash,
    side: async () => {
      const { threads } = (await ask("/threads")) as { threads: Chat[] };
      return threads.filter(({ id }) => id !== "main");
    },
    messages: async (id: string) => ((await ask(`/history?thread=${id}`)) as { messages: object[] }).messages,
  };
}
const idOf = async (message: Locator) => {
  const id = await message.getAttribute("data-message");
  assert.ok(id);
  return id;
};
const openMenu = (message: Locator) => message.getByRole("button", { name: "Message options" }).click();

test(
  "a message continues in a side chat with the keyboard, and the link leads back to it",
  options,
  async (t) => {
    const { action, address, answer, clean, link, messages, note, page, side, writes } = await start(t);
    const message = await idOf(answer);
    assert.equal(await note.isVisible(), false);
    const files = page.locator("#media-list li");
    await page
      .getByLabel("Files to attach")
      .setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Noon.") }]);
    await files.getByText("5 B", { exact: true }).waitFor();
    await composer(page).fill("Not sent yet");

    await answer.getByRole("button", { name: "Message options" }).focus();
    await page.keyboard.press("Enter");
    await action.focus();
    await page.keyboard.press("Enter");
    await link.waitFor();
    await heading(page, "Side chat");
    await page.locator("#text:focus").waitFor();

    const [chat, ...others] = await side();
    assert.ok(chat);
    assert.deepEqual(others, []);
    assert.equal(address(), `#thread/${chat.id}`);
    assert.equal(chat.title, "Side chat");
    assert.deepEqual(chat.source, { thread: "main", message, title: "Main chat" });
    assert.equal(
      await note.innerText().then((words) => words.replace(/\s+/g, " ")),
      "Continued from Main chat",
    );
    assert.deepEqual([await composer(page).inputValue(), await files.count()], ["", 0]);
    assert.deepEqual(await messages(chat.id), [], "nothing is copied or sent");
    assert.equal(writes.filter((path) => path === "/send").length, 1, "only the question");

    await link.click();
    await heading(page, "Main chat");
    assert.equal(address(), `#thread/main/message/${message}`);
    await page.locator(`#log .found[data-message="${message}"]`).waitFor();
    assert.equal(await note.isVisible(), false);
    assert.equal(await composer(page).inputValue(), "Not sent yet");
    await files.getByText("notes.txt", { exact: true }).waitFor();
    clean();
  },
);

test("New chat stays blank and does not use a side chat about a message", options, async (t) => {
  const { action, address, clean, link, note, page, question, side } = await start(t);
  await openMenu(question);
  await action.click();
  await link.waitFor();
  const branch = address();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await heading(page, "New chat");
  assert.notEqual(address(), branch);
  assert.equal(await note.isVisible(), false);
  await page.locator(`#side-list a[href="${branch}"]`).waitFor();
  const chats = await side();
  assert.equal(chats.length, 2);
  const blank = chats.find(({ id }) => `#thread/${id}` === address());
  assert.ok(blank);
  assert.deepEqual([blank.title, blank.source, blank.sourceUnavailable], ["", undefined, undefined]);
  clean();
});

test(
  "a hidden message and a system note have no such action, and a deleted one is refused",
  options,
  async (t) => {
    const { action, address, answer, app, clean, page, question, sheet, side } = await start(t);
    await save(app, "/messages/context", { id: await idOf(answer), action: "hide" });
    await answer.getByText("Hidden from Zorro").waitFor();
    await openMenu(answer);
    await sheet.getByRole("button", { name: "Let Zorro see it again" }).waitFor();
    assert.equal(await action.count(), 0);
    await sheet.getByRole("button", { name: "Cancel" }).click();

    // Deleted on another device while the menu is open.
    const before = address();
    await openMenu(question);
    await action.waitFor();
    await save(app, "/messages/context", { id: await idOf(question), action: "delete" });
    await question.waitFor({ state: "detached" });
    await action.click();
    const problem = page.locator("#state.bad");
    await problem.waitFor();
    assert.doesNotMatch(await problem.innerText(), /^$|confirm/, "a clear refusal, in words");
    assert.deepEqual([address(), await side()], [before, []]);

    await save(app, "/context", { action: "reset" });
    await page.reload();
    const fresh = page.locator("#log .note");
    await fresh.waitFor();
    assert.equal(await fresh.getByRole("button").count(), 0);
    const id = await fresh.getAttribute("data-id");
    await page.evaluate((id) => window.dispatchEvent(new CustomEvent("zorro-menu", { detail: id })), id);
    await sheet.getByRole("button", { name: "Copy text" }).waitFor();
    assert.equal(await action.count(), 0);
    clean();
  },
);

test("one request at a time, and a lost answer is neither a success nor tried again", options, async (t) => {
  const { action, address, answer, clean, link, page, says, sheet, side } = await start(t);
  const bodies: string[] = [];
  const held = Promise.withResolvers<void>();
  let losing = true;
  await page.route("**/threads", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    bodies.push(route.request().postData() ?? "");
    const response = await route.fetch();
    if (!losing) return route.fulfill({ response });
    await held.promise;
    return route.abort();
  });

  const before = address();
  await openMenu(answer);
  await action.click();
  await says("Opening a side chat…");
  // The event stream is faster than the answer. That is no reason to go there.
  await page.locator("#side-list a", { hasText: "Side chat" }).waitFor();
  await openMenu(answer);
  assert.equal(await action.isDisabled(), true);
  await sheet.getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual([address(), bodies.length], [before, 1]);

  held.resolve();
  await says("Couldn’t confirm the side chat.");
  await page.waitForTimeout(500);
  assert.deepEqual([address(), bodies.length], [before, 1]);

  // The owner asks again. It is the same request, so there is still one side chat.
  losing = false;
  await openMenu(answer);
  await action.click();
  await link.waitFor();
  assert.deepEqual(bodies, [bodies[0], bodies[0]]);
  const chats = await side();
  assert.deepEqual(
    chats.map(({ id }) => `#thread/${id}`),
    [address()],
  );

  // After a clear answer, another one is another chat.
  await link.click();
  await heading(page, "Main chat");
  await openMenu(answer);
  await action.click();
  await link.waitFor();
  assert.equal(bodies.length, 3);
  assert.notEqual(bodies[2], bodies[0]);
  assert.equal((await side()).length, 2);
  clean();
});

/** Runs in the page before its own scripts: the event stream works, but never brings a list of chats. */
const NO_LISTS = `
  const Native = EventSource;
  window.EventSource = class extends Native {
    set onmessage(handle) {
      super.onmessage = (event) => { if (JSON.parse(event.data).type !== "threads") handle(event); };
    }
  };
`;

test(
  "a source that the list does not have yet gets its name from the server, or none",
  options,
  async (t) => {
    const { action, address, answer, app, clean, link, messages, note, page, side, writes } = await start(t);
    await page.addInitScript(NO_LISTS);
    await page.reload();
    await answer.waitFor();
    await page.locator("#main-chat a").waitFor();
    // Made on another device after this page asked for the list.
    const title = "Island trip with the tent";
    const { id } = (await save(app, "/threads", { title })) as { id: string };
    await save(app, "/send", { thread: id, text: "Which campsite?" });
    await page.evaluate((hash) => {
      location.hash = hash;
    }, `#thread/${id}`);
    const question = bubble(page, "owner", "Which campsite?");
    await question.waitFor();
    const message = await idOf(question);
    assert.equal(await page.locator(`#side-list a[href="#thread/${id}"]`).count(), 0, "the list lags");

    await openMenu(question);
    await action.click();
    await link.waitFor();
    assert.deepEqual(
      [await link.textContent(), await link.getAttribute("href")],
      [title, `#thread/${id}/message/${message}`],
    );
    await heading(page, "Side chat");
    await link.click();
    await question.waitFor();
    await note.waitFor({ state: "hidden" });

    // The server confirms the side chat, but the page cannot ask for the name.
    await page.route(
      (url) => url.pathname === "/threads",
      (route) => (route.request().method() === "GET" ? route.abort() : route.fallback()),
    );
    await openMenu(question);
    await action.click();
    await heading(page, "Side chat");
    assert.equal(await note.isVisible(), false, "no made-up name");

    const branches = (await side()).filter((chat) => chat.source);
    assert.equal(branches.length, 2);
    assert.ok(branches.some((chat) => `#thread/${chat.id}` === address()));
    for (const chat of branches) {
      assert.deepEqual(chat.source, { thread: id, message, title });
      assert.deepEqual(await messages(chat.id), [], "nothing is sent");
    }
    assert.equal(writes.filter((path) => path === "/send").length, 1, "only the first question");
    clean();
  },
);

test("on a phone a long name fits,and the note follows the language and the message", options, async (t) => {
  const { action, app, clean, link, note, page } = await start(t);
  const title = "Everything about the island trip with the bicycles and the tent "
    .repeat(2)
    .slice(0, 119)
    .trim();
  const { id } = (await save(app, "/threads", { title })) as { id: string };
  await save(app, "/send", { thread: id, text: "Which campsite?" });
  await page.evaluate((hash) => {
    location.hash = hash;
  }, `#thread/${id}`);
  const question = bubble(page, "owner", "Which campsite?");
  await question.waitFor();
  await page.setViewportSize(PHONE);
  const message = await idOf(question);
  await openMenu(question);
  await action.click();
  await link.waitFor();

  await usable(page, "#branch");
  const box = await link.boundingBox();
  assert.ok(box && box.height >= 44 && box.x + box.width <= PHONE.width, JSON.stringify(box));
  const [words, tooltip, href] = await Promise.all([
    link.textContent(),
    link.getAttribute("title"),
    link.getAttribute("href"),
  ]);
  assert.deepEqual([words, tooltip, href], [title, title, `#thread/${id}/message/${message}`]);

  type Speaking = { zorroLanguage: { set(code: string): void } };
  const speak = (code: string) =>
    page.evaluate((code) => (window as unknown as Speaking).zorroLanguage.set(code), code);
  await speak("fr");
  await note.getByText("Suite de", { exact: true }).waitFor();
  assert.equal(await link.textContent(), title, "the owner's name for it stays");
  await speak("en");

  await save(app, "/threads/update", { id, deleted: true });
  await note.getByText("The message this chat continues from is no longer available.").waitFor();
  assert.equal(await link.isVisible(), false);
  assert.ok(!(await note.innerText()).includes(title));
  await heading(page, "Side chat");
  clean();
});
