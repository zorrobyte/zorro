/**
 * The /knowledge page in the installed Chrome, over the real memory plugin and its Markdown files in a temporary home.
 * What the page shows is compared with what the backend holds. Nothing here waits for the model.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Locator } from "playwright-core";
import type { Standing } from "../plugins/memory/claims.ts";
import type { Capture, MemoryStatus, ShownFact, StandingPages } from "../plugins/memory/types.ts";
import { backToChat, fixture, heading, options } from "./browser-fixture.ts";

const TITLE = "What Zorro knows about you";

/** Waits until a field holds this text. What is typed in a field is not part of the page's text. */
async function holds(field: Locator, text: string) {
  for (let i = 0; i < 100 && (await field.inputValue()) !== text; i++) await setTimeout(50);
  assert.equal(await field.inputValue(), text);
}

/** Signs in, and gives the page and the backend behind it. */
async function memory(t: TestContext) {
  const { app, clean, openChat, origin, page } = await fixture(t);
  /** Every request of the page's that could change memory. */
  const writes: { path: string; body: unknown }[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET" && /^\/(?:knowledge|memory)\//.test(pathname))
      writes.push({ path: pathname, body: request.postDataJSON() });
  });

  /** Asks the backend itself, past the browser and the gateway. */
  const ask = async <T>(path: string, body?: object): Promise<T> => {
    const init = body && { method: "POST", body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`http://localhost${path}`, init));
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };
  const read = async (file: Standing) => {
    const { pages } = await ask<StandingPages>("/memory/pages");
    return pages.find((other) => other.file === file)!;
  };
  const backend = {
    read,
    status: () => ask<MemoryStatus>("/memory/status"),
    capture: () => ask<Capture>("/memory/capture"),
    facts: async () => {
      const { facts } = await ask<{ facts: ShownFact[] }>("/knowledge/facts");
      return facts.map(({ text }) => text).sort();
    },
    add: (text: string) => ask("/knowledge/add", { text, requestId: crypto.randomUUID() }),
    /** Changes a file as if from another window. */
    edit: async (file: Standing, text: string) => {
      const { digest } = await read(file);
      await ask("/memory/pages", { file, digest, text });
    },
  };

  /** Until the facts, the files and the state of learning have been read. */
  const loaded = async () => {
    await heading(page, TITLE);
    await page.locator("#facts:not([aria-busy])").waitFor({ state: "attached" });
    await page.locator("#files details").nth(1).waitFor();
    await page.locator("#pause").waitFor();
  };
  await openChat();
  return {
    backend,
    clean,
    page,
    writes,
    loaded,
    visit: async () => {
      await page.goto(`${origin}/knowledge`);
      await loaded();
    },
    note: page.locator("#note"),
    facts: page.locator("#facts > li"),
    statement: page.getByLabel("Tell Zorro something"),
    add: async (text: string) => {
      await page.getByLabel("Tell Zorro something").fill(text);
      await page.locator("#add").getByRole("button", { name: "Save", exact: true }).click();
    },
    /** Unfolds the editor of a standing file. */
    file: async (name: Standing) => {
      const card = page.locator("#files details", { hasText: name });
      if ((await card.getAttribute("open")) === null) await card.locator("summary").click();
      const field = card.getByRole("textbox", { name, exact: true });
      await field.waitFor();
      return {
        card,
        field,
        theirs: card.getByRole("textbox", { name: `New version of ${name}` }),
        button: (label: string) => card.getByRole("button", { name: label, exact: true }),
        says: (text: string) => card.getByText(text, { exact: true }).waitFor(),
      };
    },
    /** Answers the question that the page asks before it does something. */
    answer: async (question: string, label: string) => {
      const dialog = page.getByRole("dialog", { name: question });
      await dialog.getByRole("button", { name: label, exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    },
    /** Opens the panel in the chat at who Zorro is and what it remembers. */
    identity: async () => {
      await page.locator("#agent").click();
      await page.getByRole("tab", { name: "Identity" }).click();
      return page.getByRole("tabpanel", { name: "Identity" });
    },
  };
}

test("identity leads to an empty memory, and looking around changes nothing", options, async (t) => {
  const { add, backend, clean, facts, file, identity, loaded, note, page, writes } = await memory(t);
  const panel = await identity();
  await panel.getByText("0 facts", { exact: true }).waitFor();
  await panel.getByText("On", { exact: true }).waitFor();
  await panel.getByText("Zorro has not remembered anything yet.").waitFor();
  await panel.getByRole("link", { name: /^Change facts, edit memory files or pause learning/ }).click();
  await page.waitForURL(/\/knowledge$/);
  await loaded();

  await page.getByText("Zorro doesn’t know anything yet.").waitFor();
  await page.locator("#status", { hasText: "0 facts in memory" }).waitFor();
  await page.getByText("Zorro learns from your chats.", { exact: true }).waitFor();
  assert.equal(await facts.count(), 0);
  assert.equal(await page.locator("#problem").textContent(), "");
  for (const name of ["USER.md", "MEMORY.md"] as const) {
    const { button, field } = await file(name);
    assert.equal(await field.inputValue(), "", name);
    assert.equal(await button("Save").isDisabled(), true, "there is nothing to save yet");
  }
  await page.getByText("Pause single chats").click();
  await page.getByRole("button", { name: "Pause learning from Main chat" }).waitFor();
  await page.getByLabel("Find facts").fill("golf");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByText("Nothing found for that.").waitFor();
  await page.getByLabel("Find facts").fill("");
  // The browser itself refuses an empty statement.
  await add("");

  assert.deepEqual(writes, []);
  const { ready, claims, lastCaptureAt } = await backend.status();
  assert.deepEqual([ready, claims, lastCaptureAt], [true, 0, undefined]);
  const { enabled, threads } = await backend.capture();
  assert.deepEqual([enabled, threads.map((chat) => [chat.id, chat.enabled])], [true, [["main", true]]]);
  for (const name of ["USER.md", "MEMORY.md"] as const) assert.equal((await backend.read(name)).text, "");

  await add("I prefer trains.");
  await note.getByText("Saved as: “I prefer trains.”").waitFor();
  await backToChat(page);
  const after = await identity();
  await after.getByText("1 fact", { exact: true }).waitFor();
  const card = after.locator("li", { hasText: "I prefer trains." });
  await card.getByText(/^You added this/).waitFor();
  assert.equal(writes.length, 1);
  clean();
});

test("what the owner adds is in the list and its editor, and a file keeps its text", options, async (t) => {
  const { add, answer, backend, clean, facts, file, note, page, statement, visit, writes } = await memory(t);
  await visit();
  await add("My sister Ada lives in Lyon.");
  await note.getByText("Saved as: “My sister Ada lives in Lyon.”").waitFor();
  await facts.getByText("My sister Ada lives in Lyon.", { exact: true }).waitFor();
  await facts.getByText(/written by you here$/).waitFor();
  await page.locator("#status", { hasText: "1 fact in memory" }).waitFor();
  assert.equal(await statement.inputValue(), "");
  assert.deepEqual(await backend.facts(), ["My sister Ada lives in Lyon."]);

  // The editor starts from the stored words. Leaving it, or saying no, corrects nothing.
  const correct = facts.getByRole("button", { name: "Correct", exact: true });
  const editor = page.getByRole("textbox", { name: "Corrected fact" });
  await correct.click();
  assert.equal(await editor.inputValue(), "My sister Ada lives in Lyon.");
  await editor.fill("Something else.");
  await facts.getByRole("button", { name: "Cancel", exact: true }).click();
  await facts.getByText("My sister Ada lives in Lyon.", { exact: true }).waitFor();
  await correct.click();
  await editor.fill("My sister Ada lives in Porto.");
  const save = facts.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await answer("Correct this fact?", "Cancel");
  assert.equal(await editor.inputValue(), "My sister Ada lives in Porto.");
  assert.deepEqual(
    writes.map(({ path }) => path),
    ["/knowledge/add"],
  );
  await save.click();
  await answer("Correct this fact?", "Correct");
  await facts.getByText("My sister Ada lives in Porto.", { exact: true }).waitFor();
  assert.equal(await facts.count(), 1);
  assert.deepEqual(await backend.facts(), ["My sister Ada lives in Porto."]);

  const text = "# Owner\n\n- Likes short answers\n";
  const user = await file("USER.md");
  await user.field.fill(text);
  await user.button("Save").click();
  await user.says("Saved.");
  assert.equal((await backend.read("USER.md")).text, text);
  assert.equal((await backend.read("MEMORY.md")).text, "");

  await visit();
  await facts.getByText("My sister Ada lives in Porto.", { exact: true }).waitFor();
  assert.equal(await (await file("USER.md")).field.inputValue(), text);
  clean();
});

test("learning is paused and resumed, for all chats and for one", options, async (t) => {
  const { add, backend, clean, identity, loaded, note, page, visit, writes } = await memory(t);
  const control = page.locator("#controlNote");
  const learning = page.locator("#learning");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await visit();

  await button("Pause learning").click();
  await control.getByText("Paused.", { exact: true }).waitFor();
  assert.equal(await learning.textContent(), "Learning is paused for all chats.");
  assert.equal((await backend.capture()).enabled, false);
  // The pause is for what Zorro learns by itself.
  await add("I prefer trains.");
  await note.getByText("Saved as: “I prefer trains.”").waitFor();
  assert.deepEqual(await backend.facts(), ["I prefer trains."]);
  await page.reload();
  await loaded();
  assert.equal(await learning.textContent(), "Learning is paused for all chats.");

  await button("Resume learning").click();
  await control.getByText("Resumed.", { exact: true }).waitFor();
  assert.equal(await learning.textContent(), "Zorro learns from your chats.");
  assert.equal((await backend.capture()).enabled, true);

  const main = async () => (await backend.capture()).threads.find(({ id }) => id === "main")?.enabled;
  await page.getByText("Pause single chats").click();
  await button("Pause learning from Main chat").click();
  await control.getByText("Paused.", { exact: true }).waitFor();
  await button("Resume learning from Main chat").waitFor();
  assert.deepEqual([(await backend.capture()).enabled, await main()], [true, false]);
  await backToChat(page);
  await (await identity()).getByText("On, paused in 1 chat", { exact: true }).waitFor();

  await visit();
  await page.getByText("Pause single chats").click();
  await button("Resume learning from Main chat").click();
  await control.getByText("Resumed.", { exact: true }).waitFor();
  assert.equal(await main(), true);
  assert.deepEqual(
    writes.flatMap(({ path, body }) => (path === "/memory/capture" ? [body] : [])),
    [{ enabled: false }, { enabled: true }, { id: "main", enabled: false }, { id: "main", enabled: true }],
  );
  clean();
});

test("unsaved text survives other changes, a refusal and an attempt to leave", options, async (t) => {
  const { add, backend, clean, facts, file, note, page, statement, visit } = await memory(t);
  const warnings: string[] = [];
  page.on("dialog", (dialog) => {
    warnings.push(dialog.type());
    void dialog.dismiss();
  });
  await visit();
  const user = await file("USER.md");
  const other = await file("MEMORY.md");
  const draft = "- Likes short answers\n";
  await user.field.fill(draft);
  await user.card.getByText("unsaved changes").waitFor();

  // Adding a fact reads the files again. The editor without a draft follows, the other one is left alone.
  await backend.edit("MEMORY.md", "- Plans a walk in Wales\n");
  await add("I prefer trains.");
  await facts.getByText("I prefer trains.", { exact: true }).waitFor();
  await holds(other.field, "- Plans a walk in Wales\n");
  assert.equal(await user.field.inputValue(), draft);
  assert.equal((await backend.read("USER.md")).text, "");

  await add("My password is hunter22");
  await note.getByText(/^This looks like a password/).waitFor();
  assert.equal(await statement.inputValue(), "My password is hunter22");
  assert.deepEqual(await backend.facts(), ["I prefer trains."]);
  await page.getByRole("button", { name: "Pause learning", exact: true }).click();
  await page.locator("#controlNote").getByText("Paused.", { exact: true }).waitFor();

  const warned = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  await warned;
  assert.deepEqual(warnings, ["beforeunload"]);
  assert.equal(await statement.inputValue(), "My password is hunter22");
  assert.equal(await user.field.inputValue(), draft);

  await statement.fill("");
  await user.button("Save").click();
  await user.says("Saved.");
  assert.equal((await backend.read("USER.md")).text, draft);
  await backToChat(page);
  assert.equal(warnings.length, 1, "with everything saved, leaving asks nothing");
  clean();
});

test("a save from an old version overwrites nothing until the owner chooses", options, async (t) => {
  const { answer, backend, clean, file, visit, writes } = await memory(t);
  await backend.edit("USER.md", "- First\n");
  await visit();
  const user = await file("USER.md");
  const stale = (await backend.read("USER.md")).digest;
  await user.field.fill("- Mine\n");
  await backend.edit("USER.md", "- Theirs\n");
  await user.button("Save").click();
  await user.says("Not saved.");
  assert.deepEqual(writes.at(-1), {
    path: "/memory/pages",
    body: { file: "USER.md", digest: stale, text: "- Mine\n" },
  });
  assert.equal(await user.field.inputValue(), "- Mine\n");
  assert.equal(await user.theirs.inputValue(), "- Theirs\n");
  assert.equal(await user.button("Save").isVisible(), false);
  assert.equal((await backend.read("USER.md")).text, "- Theirs\n");

  // Replacing is for the version that was shown. One that came after it is shown first.
  await backend.edit("USER.md", "- Theirs, later\n");
  await user.button("Replace it with mine").click();
  await holds(user.theirs, "- Theirs, later\n");
  assert.equal((await backend.read("USER.md")).text, "- Theirs, later\n");
  await user.button("Replace it with mine").click();
  await user.says("Saved.");
  assert.equal((await backend.read("USER.md")).text, "- Mine\n");

  await user.field.fill("- Mine again\n");
  await backend.edit("USER.md", "- Theirs at last\n");
  await user.button("Save").click();
  await user.says("Not saved.");
  await user.button("Use the new version").click();
  await answer("Discard your changes?", "Keep editing");
  assert.equal(await user.field.inputValue(), "- Mine again\n");
  await user.button("Use the new version").click();
  await answer("Discard your changes?", "Discard");
  await holds(user.field, "- Theirs at last\n");
  await user.theirs.waitFor({ state: "hidden" });
  assert.equal((await backend.read("USER.md")).text, "- Theirs at last\n");
  assert.equal(writes.length, 4, "using the new version saves nothing");
  clean();
});

test("a fact is forgotten only after a yes, and leaves the files too", options, async (t) => {
  const { answer, backend, clean, facts, file, note, page, visit, writes } = await memory(t);
  const both = ["I play golf on Sundays.", "My sister Ada lives in Lyon."];
  for (const text of both) await backend.add(text);
  await backend.edit("USER.md", "- I play golf on Sundays.\n- Likes short answers\n");
  await visit();
  const user = await file("USER.md");
  const golf = facts.filter({ hasText: "I play golf on Sundays." });
  const question = page.getByRole("dialog", { name: "Forget this fact?" });
  const forget = golf.getByRole("button", { name: "Forget", exact: true });

  await forget.click();
  await question.getByText("“I play golf on Sundays.”").waitFor();
  await question.getByText(/The original chat messages.*stay as they are\./).waitFor();
  await answer("Forget this fact?", "Keep it");
  await forget.click();
  await question.waitFor();
  await page.keyboard.press("Escape");
  await question.waitFor({ state: "hidden" });
  assert.equal(await facts.count(), 2);
  assert.deepEqual(await backend.facts(), both);
  const confirmed = () => writes.filter(({ body }) => (body as { confirm?: boolean }).confirm !== undefined);
  assert.deepEqual(confirmed(), []);

  await forget.click();
  await answer("Forget this fact?", "Forget");
  await note.getByText(/^Forgotten\./).waitFor();
  await golf.waitFor({ state: "detached" });
  await facts.getByText("My sister Ada lives in Lyon.", { exact: true }).waitFor();
  await holds(user.field, "- Likes short answers\n");
  assert.equal(confirmed().length, 1);
  assert.deepEqual(await backend.facts(), ["My sister Ada lives in Lyon."]);
  assert.equal((await backend.read("USER.md")).text, "- Likes short answers\n");
  assert.equal((await backend.status()).claims, 1);
  clean();
});
