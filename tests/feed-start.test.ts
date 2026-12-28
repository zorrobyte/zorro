/** "Getting started" in a feed without entries, on the real page. browser-fixture.ts says what is isolated. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { composer, fixture, heading, options } from "./browser-fixture.ts";
import { DESKTOP, FEED, PHONE, seedInsights, usable, watch } from "./fixtures/ui-smoke.ts";

type Browser = Awaited<ReturnType<typeof fixture>>;

const CARDS = ["Say what your feed should cover", "Talk about a topic", "Add a goal"];
const intro = (page: Page) => page.getByRole("region", { name: "Getting started" });
const empty = (page: Page, text = "Nothing here yet") =>
  page.locator("article h2", { hasText: text }).waitFor();
/** The tab is complete, so what is not there by now does not come. */
const loaded = (page: Page) => page.locator("#status:empty").waitFor({ state: "attached" });

async function openFeed({ openChat, origin, page }: Browser) {
  await openChat();
  await page.goto(`${origin}/desk#feed`);
  await heading(page, "Feed");
}
/** The address of the whole feed, without a search. */
const wholeFeed = ({ pathname, searchParams }: URL) =>
  pathname === "/intelligence/stream" && !searchParams.has("q");

test("a feed without entries explains what can be done, and does none of it itself", options, async (t) => {
  const browser = await fixture(t);
  const { clean, origin, page } = browser;
  const { failures, writes } = watch(browser);
  const changes = () => writes.filter((path) => /^\/(intelligence|goals|send)\b/.test(path));
  await openFeed(browser);

  await empty(page);
  await intro(page).getByRole("link", { name: "Go to Goals" }).waitFor();
  assert.deepEqual(await intro(page).locator("h3").allTextContents(), CARDS);
  await intro(page).getByText("Built-in tips, not personal updates.").waitFor();
  assert.equal(await intro(page).locator("article, time").count(), 0, "the tips are not entries");
  for (const size of [PHONE, DESKTOP]) {
    await page.setViewportSize(size);
    await usable(page);
  }
  assert.deepEqual(changes(), []);

  await intro(page).getByRole("button", { name: "Open feed brief" }).click();
  const dialog = page.getByRole("dialog", { name: "Feed settings" });
  await dialog.getByLabel("What should your feed cover?").fill("Progress on my boat.");
  assert.deepEqual(changes(), []);
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.getByText("Brief saved for future reviews.").waitFor();
  assert.deepEqual(changes(), ["/intelligence/brief"]);

  await intro(page).getByRole("link", { name: "Go to Goals" }).click();
  await heading(page, "Goals");
  await page.locator("form h2", { hasText: "New goal" }).waitFor();

  await page.goto(`${origin}/desk#feed`);
  await intro(page).getByRole("button", { name: "Start a message" }).click();
  await page.waitForURL(`${origin}/`);
  await composer(page).waitFor();
  await page.waitForFunction(() => {
    const box = document.querySelector<HTMLTextAreaElement>("#text");
    return box?.value === "Let's talk about ";
  });
  assert.deepEqual(changes(), ["/intelligence/brief"], "the message is not sent");
  assert.deepEqual(failures, []);
  clean();
});

test("dismissing the tips lasts in this browser and leaves the empty feed", options, async (t) => {
  const browser = await fixture(t);
  const { clean, page } = browser;
  await openFeed(browser);
  await intro(page).getByRole("button", { name: "Dismiss getting started" }).focus();
  await page.keyboard.press("Enter");
  await intro(page).waitFor({ state: "detached" });
  await page.locator("h1:focus").waitFor();
  await empty(page);

  await page.reload();
  await empty(page);
  await loaded(page);
  assert.equal(await intro(page).count(), 0);
  clean();
});

test("without the goals plugin no tip mentions goals", options, async (t) => {
  const browser = await fixture(t);
  const { clean, page } = browser;
  await page.route("**/goals", (route) => route.fulfill({ status: 404, body: "Not found" }));
  await openFeed(browser);
  await intro(page).waitFor();
  // Asked after the page has asked, so by now it has its answer too.
  assert.equal(await page.evaluate(async () => (await fetch("/goals", { method: "HEAD" })).status), 404);
  const cards = intro(page).getByRole("listitem");
  assert.deepEqual(await cards.locator("h3").allTextContents(), CARDS.slice(0, 2));
  clean();
});

test("the tips stay away in a search, after a failed read and in a feed that is off", options, async (t) => {
  const browser = await fixture(t);
  const { clean, origin, page } = browser;
  await openFeed(browser);
  await intro(page).waitFor();
  const fail = () =>
    page.route(wholeFeed, (route) => route.fulfill({ status: 500, json: { error: "The disk is full." } }));

  const toggle = page.getByRole("button", { name: "Search updates" });
  await toggle.click();
  await intro(page).waitFor({ state: "hidden" });
  await page.getByLabel("Search earlier updates").fill("ferry");
  await page.keyboard.press("Enter");
  await empty(page, "Nothing found");
  assert.equal(await intro(page).count(), 0);

  // The results are still there when the whole feed cannot be read again.
  await fail();
  await page.getByRole("button", { name: "Close search" }).click();
  await page.getByText("The disk is full.").waitFor();
  assert.equal(await intro(page).count(), 0);
  await page.reload();
  const again = page.getByRole("button", { name: "Try again" });
  await again.waitFor();
  assert.equal(await intro(page).count(), 0);
  await page.unroute(wholeFeed);
  await again.click();
  await intro(page).waitFor();

  const setAdding = async (on: boolean) => {
    await page.getByRole("button", { name: "Feed settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Feed settings" });
    await dialog.getByLabel("Add new entries to the feed").setChecked(on);
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "detached" });
  };
  await setAdding(false);
  await intro(page).waitFor({ state: "hidden" });
  await page.reload();
  await page.getByText("The feed is off.").waitFor();
  await empty(page);
  assert.equal(await intro(page).count(), 0);
  await setAdding(true);
  await intro(page).waitFor();

  await page.goto(`${origin}/desk#ideas`);
  await heading(page, "Ideas");
  await empty(page);
  await loaded(page);
  assert.equal(await intro(page).count(), 0);
  clean();
});

test("the first entry ends the tips, also once it is removed", options, async (t) => {
  const browser = await fixture(t);
  const { app, clean, page } = browser;
  await openFeed(browser);
  await intro(page).waitFor();
  await seedInsights(app);
  await page.reload();
  await page.locator("article h2", { hasText: FEED }).waitFor();
  assert.equal(await intro(page).count(), 0);

  page.once("dialog", (dialog) => dialog.accept());
  await page.locator(`summary[aria-label="More for ${FEED}"]`).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await empty(page);
  assert.equal(await intro(page).count(), 0);
  await page.reload();
  await empty(page);
  await loaded(page);
  assert.equal(await intro(page).count(), 0);
  clean();
});
