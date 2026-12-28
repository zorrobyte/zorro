/**
 * Files that wait to be sent belong to one chat, like the text written there. These tests use the real app in the
 * installed Chrome with files from a temporary folder, and hold requests back to switch chats meanwhile. They are
 * skipped where browser-fixture.ts says so; media.test.ts covers the script by itself.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Page } from "playwright-core";
import { bubble, composer, fixture, heading, options, type Script } from "./browser-fixture.ts";

const files = (page: Page) => page.locator("#media-list li");
const file = (page: Page, name: string) => page.locator("#media-list li", { hasText: name });
const row = (page: Page, address: string) => page.locator(`#side-list a[href="${address}"]`);
const answered = (page: Page, path: string) =>
  page.waitForResponse((response) => new URL(response.url()).pathname === path);

async function open(t: TestContext, script: Script = {}) {
  const folder = mkdtempSync(join(tmpdir(), "zorro-attach-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const app = await fixture(t, script);
  const { page } = app;
  await app.openChat();
  return {
    ...app,
    /** Attaches a file from the disk to the open chat. */
    async attach(name: string, content: string) {
      const path = join(folder, name);
      writeFileSync(path, content);
      await page.getByLabel("Files to attach").setInputFiles(path);
      await file(page, name).waitFor();
    },
    /** Waits until a file can be sent: its size then takes the place of the progress. */
    ready: (name: string, content: string) =>
      file(page, name).getByText(`${content.length} B`, { exact: true }).waitFor(),
    async newChat() {
      const from = page.url();
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await page.waitForURL((url) => url.href !== from);
      const address = new URL(page.url()).hash;
      await page.locator(`#side-list a[href="${address}"][aria-current]`).waitFor();
      return address;
    },
    async main() {
      await page.locator("#main-chat a").click();
      await heading(page, "Main chat");
    },
    async side(address: string) {
      await row(page, address).click();
      await page.locator(`#side-list a[href="${address}"][aria-current]`).waitFor();
    },
    async write(words: string) {
      await composer(page).fill(words);
      await page.getByRole("button", { name: "Send", exact: true }).click();
    },
    /** Holds the next request to this address back until it is let go, or answered with an error instead. */
    async hold(path: string) {
      const verdict = Promise.withResolvers<"pass" | "fail">();
      const arrived = Promise.withResolvers<void>();
      await page.route(
        (url) => url.pathname === path,
        async (route) => {
          arrived.resolve();
          if ((await verdict.promise) === "pass") await route.continue();
          else await route.fulfill({ status: 502, body: "" });
        },
        { times: 1 },
      );
      return { arrived: arrived.promise, end: verdict.resolve };
    },
  };
}

test("a slow upload ends in its own chat, and a reload keeps it there", options, async (t) => {
  const { attach, clean, hold, main, newChat, page, ready, requests, side, write } = await open(t, {
    "A side question": "First answer.",
    "Another one": "Second answer.",
    "Read this": "I read it.",
  });
  const secret = "Only for the main chat.";
  const upload = await hold("/media/upload");
  await attach("main.txt", secret);
  await upload.arrived;

  // The other chat does not wait for it, and does not send it.
  const address = await newChat();
  assert.equal(await files(page).count(), 0);
  await write("A side question");
  await bubble(page, "zorro", "First answer.").waitFor();
  const uploaded = answered(page, "/media/upload");
  upload.end("pass");
  assert.equal((await uploaded).ok(), true);
  await write("Another one");
  await bubble(page, "zorro", "Second answer.").waitFor();
  assert.equal(await files(page).count(), 0);
  assert.ok(requests.length >= 2);
  assert.ok(requests.every((request) => !request.includes(secret)));

  await main();
  await ready("main.txt", secret);
  await page.reload();
  await ready("main.txt", secret);
  await side(address);
  await files(page).waitFor({ state: "detached" });

  await main();
  await write("Read this");
  await bubble(page, "zorro", "I read it.").waitFor();
  await files(page).waitFor({ state: "detached" });
  assert.ok(requests.some((request) => request.includes("Read this") && request.includes(secret)));
  clean();
});

test("an answer to a send that comes after a switch changes only its own chat", options, async (t) => {
  const { attach, clean, hold, main, newChat, page, ready, side, write } = await open(t);
  await attach("main.txt", "For main");
  await ready("main.txt", "For main");
  const address = await newChat();
  await attach("side.txt", "For the side");
  await ready("side.txt", "For the side");

  const accepted = await hold("/send");
  await write("With the side file");
  await accepted.arrived;
  await main();
  await ready("main.txt", "For main");
  const taken = answered(page, "/send");
  accepted.end("pass");
  assert.equal((await taken).ok(), true);
  // The button works again once the page has dealt with the answer.
  await page.waitForFunction("!document.getElementById('go').disabled");
  assert.equal(await files(page).count(), 1);
  await side(address);
  await bubble(page, "owner", "With the side file").waitFor();
  assert.equal(await files(page).count(), 0);

  await main();
  const refused = await hold("/send");
  await write("With the main file");
  await refused.arrived;
  await side(address);
  const lost = answered(page, "/send");
  refused.end("fail");
  assert.equal((await lost).status(), 502);
  await page.waitForFunction("!document.getElementById('go').disabled");
  assert.deepEqual([await composer(page).inputValue(), await files(page).count()], ["", 0]);
  await main();
  await ready("main.txt", "For main");
  assert.equal(await composer(page).inputValue(), "With the main file");

  // Nothing was lost, so the same message can go now.
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await bubble(page, "owner", "With the main file").waitFor();
  await files(page).waitFor({ state: "detached" });
  clean();
});

test("a chat with only a file in it is not the next new chat", options, async (t) => {
  const { attach, clean, main, newChat, page, ready, side } = await open(t);
  const first = await newChat();
  await attach("notes.txt", "Noon.");
  await ready("notes.txt", "Noon.");
  await main();
  assert.equal(await row(page, first).count(), 1);
  await page.reload();
  await row(page, first).waitFor();

  const second = await newChat();
  assert.notEqual(second, first);
  assert.equal(await files(page).count(), 0);
  await side(first);
  await ready("notes.txt", "Noon.");
  await page.getByRole("button", { name: "Remove notes.txt" }).click();
  await files(page).waitFor({ state: "detached" });

  // Without the file it is empty, so it leaves the list and is used again. The second one was never used at all.
  await main();
  assert.equal(await page.locator("#side-list li").count(), 0);
  assert.ok([first, second].includes(await newChat()));
  clean();
});
