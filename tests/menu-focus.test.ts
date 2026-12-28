/**
 * Where the keyboard focus goes when the menu of a chat closes, although the event stream has replaced the whole list
 * while it was open. The real app in the installed Chrome. Every test forces that redraw instead of waiting for one.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fixture, options } from "./browser-fixture.ts";
import { DESKTOP, save } from "./fixtures/ui-smoke.ts";

const menuOf = (title: string, list = "#side-list") => `${list} button[aria-label="Options for ${title}"]`;

/** The app with these side chats, and one more that `redraw` renames. */
async function start(t: TestContext, titles: string[], archived = false) {
  const { app, clean, openChat, page } = await fixture(t);
  const ids: string[] = [];
  for (const title of titles) {
    const { id } = await save(app, "/threads", { title });
    if (archived) await save(app, "/threads/update", { id, archived });
    ids.push(id);
  }
  const { id: other } = await save(app, "/threads", { title: "Other" });
  await page.setViewportSize(DESKTOP);
  await openChat();

  let changes = 0;
  /** Changes another chat, as from another device, and waits until the page has replaced every row for it. */
  const redraw = async () => {
    const old = await page.evaluateHandle(() => document.querySelector("#main-chat li")!);
    const title = `Other ${++changes}`;
    await save(app, "/threads/update", { id: other, title });
    await page.locator(menuOf(title)).waitFor({ state: "attached" });
    assert.equal(await old.evaluate((row) => row.isConnected), false, "the rows are new elements");
  };
  const focused = (selector: string) => page.locator(`${selector}:focus`).waitFor();
  /** Opens a menu by keyboard. What opened it is gone from the page afterwards. */
  const openMenu = async (selector: string) => {
    await page.locator(selector).focus();
    await page.keyboard.press("Enter");
    await page.locator("#sheet[open]").waitFor();
    await redraw();
    assert.ok(
      await page.evaluate(() => !!document.activeElement?.closest("#sheet")),
      "the menu has the focus",
    );
  };
  const choose = (name: string) =>
    page.locator("#sheet").getByRole("button", { name, exact: true }).press("Enter");
  return { app, choose, clean, focused, ids, openMenu, page, redraw };
}

test("a dismissed menu gives the focus back to a list that was redrawn", options, async (t) => {
  const { choose, clean, focused, openMenu, page, redraw } = await start(t, ["Garden"]);
  const menu = menuOf("Garden");
  await openMenu(menu);
  await page.keyboard.press("Escape");
  await focused(menu);
  await openMenu(menu);
  await choose("Cancel");
  await focused(menu);
  await redraw();
  await focused(menu);
  // It is the real button, not only one that looks focused.
  await page.keyboard.press("Enter");
  await page.locator("#sheet[open]").waitFor();
  clean();
});

test("archiving and renaming keep the focus in a list that was redrawn", options, async (t) => {
  const { choose, clean, focused, openMenu, page, redraw } = await start(t, ["Garden"]);
  await openMenu(menuOf("Garden"));
  await choose("Rename");
  const name = page.locator("#sheet").getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Orchard");
  await redraw();
  await name.press("Enter");
  await focused(menuOf("Orchard"));

  await openMenu(menuOf("Orchard"));
  await choose("Archive");
  await page.locator(menuOf("Orchard")).waitFor({ state: "detached" });
  await focused("#side-chats");
  await redraw();
  await focused("#side-chats");
  clean();
});

test("deleting keeps the focus through its question, also when the answer is no", options, async (t) => {
  const { choose, clean, focused, openMenu, page, redraw } = await start(t, ["Garden"]);
  const menu = menuOf("Garden");
  const question = page.locator("#sheet h2", { hasText: "Delete “Garden”?" });
  for (const answer of ["Cancel", "Delete chat"]) {
    await openMenu(menu);
    await choose("Delete chat");
    await question.waitFor();
    await redraw();
    await choose(answer);
    if (answer === "Cancel") await focused(menu);
  }
  await page.locator(menu).waitFor({ state: "detached" });
  await focused("#side-chats");
  clean();
});

test("restoring keeps the focus in the archive, and follows the last chat out of it", options, async (t) => {
  const { choose, clean, focused, openMenu, page } = await start(t, ["Garden", "Shed"], true);
  await page.getByRole("button", { name: "Sidebar options" }).click();
  await page.locator("#show-archived").click();
  await focused("#back");

  // "Other" is in the list behind the archive, so its rows are replaced all the same.
  await openMenu(menuOf("Garden", "#archived"));
  await choose("Restore from archive");
  await page.locator(menuOf("Garden", "#archived")).waitFor({ state: "detached" });
  await focused("#back");

  await openMenu(menuOf("Shed", "#archived"));
  await choose("Restore from archive");
  await focused(menuOf("Shed"));
  assert.equal(await page.locator("#archive").isVisible(), false);
  clean();
});

test("when the chat is gone before its menu closes, the focus goes above the list", options, async (t) => {
  const { app, clean, focused, ids, openMenu, page } = await start(t, ["Garden"]);
  await openMenu(menuOf("Garden"));
  await save(app, "/threads/update", { id: ids[0], deleted: true });
  await page.locator(menuOf("Garden")).waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await focused("#side-chats");
  clean();
});

test("the focus stays where the owner moved it", options, async (t) => {
  const { choose, clean, focused, openMenu, page, redraw } = await start(t, ["Garden"]);
  const menu = menuOf("Garden");
  const active = () => page.evaluate(() => document.activeElement?.id);

  // Moved after the menu closed, and before the page is told that it did.
  await openMenu(menu);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const sheet = document.querySelector<HTMLDialogElement>("#sheet")!;
        sheet.addEventListener("close", () => resolve(), { once: true });
        sheet.close("");
        document.querySelector<HTMLElement>("#text")!.focus();
      }),
  );
  assert.equal(await active(), "text");
  await redraw();
  assert.equal(await active(), "text");

  // Moved while the server is still archiving the chat.
  const { promise: moved, resolve: release } = Promise.withResolvers<void>();
  await page.route(
    "**/threads/update",
    async (route) => {
      await moved;
      await route.continue();
    },
    { times: 1 },
  );
  await openMenu(menu);
  await choose("Archive");
  await focused(menu);
  await page.locator("#text").focus();
  release();
  await page.locator(menu).waitFor({ state: "detached" });
  await redraw();
  assert.equal(await active(), "text");
  clean();
});
