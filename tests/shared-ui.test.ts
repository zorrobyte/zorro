/**
 * Whole flows through the one web interface, at the size of a desktop, at the size of a phone and by keyboard. Single
 * features have tests of their own. With ZORRO_UI_SNAPSHOTS=/absolute/folder this also keeps pictures of the pages.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator, Page } from "playwright-core";
import {
  bubble,
  composer,
  fixture,
  follow,
  heading,
  morePages,
  openPages,
  options,
  send,
  status,
} from "./browser-fixture.ts";
import {
  APPROVALS,
  DESKTOP,
  FEED,
  IDEA,
  PHONE,
  PICTURES,
  save,
  seedApprovals,
  seedInsights,
  snapshot,
  TRIP,
  tabStops,
  usable,
  watch,
} from "./fixtures/ui-smoke.ts";

const rail = (page: Page, name: string) => page.locator("#rail").getByLabel(name, { exact: true });
const welcome = (page: Page) => page.getByText("What’s on your mind?").waitFor();

const RAIL = [
  "Zorro",
  "Chat",
  "Search",
  "Feed",
  "Ideas",
  "Goals",
  "Library",
  "Add a space",
  "Settings",
  "Shortcuts",
];
/**
 * The page has the rail that all pages share. Zorro is for one owner, so neither the rail nor the page has a control
 * that invites someone or leads to a network. Hidden ones count too, since shell.js shows them once a plugin is on.
 */
async function forOneOwner(page: Page) {
  await rail(page, "Shortcuts").waitFor({ state: "attached" });
  const labels = await page
    .locator("#rail .item")
    .evaluateAll((items) => items.map((item) => item.getAttribute("aria-label")));
  assert.deepEqual(labels, RAIL);
  const controls = await page
    .locator(":is(#rail, #side, body > main) :is(a, button)")
    .evaluateAll((found) =>
      found.map((control) =>
        [control.getAttribute("aria-label"), control.textContent, control.getAttribute("href")].join(" "),
      ),
    );
  assert.deepEqual(
    controls.filter((control) => /\b(invite|network)\b/i.test(control)),
    [],
  );
}
/** On a desktop the rail fills the left edge of the window. */
async function railAtTheSide(page: Page) {
  const box = await page.locator("#rail").boundingBox();
  assert.deepEqual(box, { x: 0, y: 0, width: 64, height: DESKTOP.height });
}

test("each desktop chat keeps its place and unsent words, also when sending fails", options, async (t) => {
  const browser = await fixture(t, { "weekend trip": TRIP, "morning train": "There is one at nine." });
  const { clean, openChat, page } = browser;
  const { failures, writes } = watch(browser);
  await page.setViewportSize(DESKTOP);
  await openChat();
  await usable(page);
  await snapshot(page, "desktop-chat-empty");

  await page.getByRole("button", { name: "Plan my day" }).click();
  assert.equal(await composer(page).inputValue(), "Help me plan my day. ");
  assert.equal(writes.includes("/send"), false, "a suggestion is only written down");

  await send(page, "Plan a weekend trip");
  await bubble(page, "zorro", "Take the ferry").waitFor();
  await composer(page).fill("Also pack a tent");

  const chats = page.locator("#threads");
  const open = (name: string) => chats.locator("a[aria-current]", { hasText: name }).waitFor();
  const question = "Is there a morning train?";
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await open("New chat");
  assert.equal(await composer(page).inputValue(), "", "the words for the main chat stay there");
  await composer(page).fill(question);
  await page.reload();
  await heading(page, "New chat");
  await open("New chat");
  assert.equal(await composer(page).inputValue(), question);

  // The connection is lost while the message is on its way.
  const lost = Promise.withResolvers<void>();
  await page.route(
    "**/send",
    async (route) => {
      await lost.promise;
      await route.abort();
    },
    { times: 1 },
  );
  await composer(page).press("Enter");
  const sending = page.locator("#log .sending", { hasText: question });
  await sending.getByText("Sending…").waitFor();
  assert.equal(await composer(page).inputValue(), "");
  lost.resolve();
  const warning = page.getByText("Send unconfirmed");
  await warning.waitFor();
  await sending.waitFor({ state: "detached" });
  assert.equal(await composer(page).inputValue(), question, "the words are back");
  assert.equal(await bubble(page, "owner", question).count(), 0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await bubble(page, "zorro", "There is one at nine.").waitFor();
  assert.equal(await warning.isVisible(), false);
  assert.equal(await bubble(page, "owner", question).count(), 1);
  await heading(page, question);

  await chats.getByRole("link", { name: /Main chat/ }).click();
  await open("Main chat");
  await page.reload();
  await bubble(page, "zorro", "Take the ferry").waitFor();
  await open("Main chat");
  assert.equal(await bubble(page, "owner", question).count(), 0);
  assert.equal(await composer(page).inputValue(), "Also pack a tent");
  await status(page, "Idle");
  await usable(page);
  await snapshot(page, "desktop-chat");

  // The panel lies beside the chat here, so writing goes on while it is open.
  const agent = page.locator("#agent");
  const panel = page.locator("#agent-panel");
  await agent.click();
  await panel.waitFor();
  await usable(page);
  await composer(page).click(); // fails when something covers it
  await composer(page).fill("Also pack a tent and a lamp");
  await agent.click();
  await panel.waitFor({ state: "hidden" });
  assert.equal(await agent.getAttribute("aria-expanded"), "false");
  assert.equal(await composer(page).inputValue(), "Also pack a tent and a lamp");

  await rail(page, "Settings").click();
  const settings = page.locator("#zorro-settings");
  await settings.getByRole("button", { name: /^Personality/ }).waitFor();
  await usable(page, "#zorro-settings");
  await snapshot(page, "settings");
  await settings.getByRole("button", { name: "Close settings" }).click();
  await settings.waitFor({ state: "hidden" });
  assert.deepEqual(failures, []);
  clean();
});

test("the desk and gallery show ideas, goals and files, and looking sends nothing", options, async (t) => {
  const browser = await fixture(t);
  const { app, clean, openChat, origin, page } = browser;
  const { failures, writes } = watch(browser);
  await seedInsights(app);
  const { goal } = await save(app, "/goals", {
    title: "Visit the islands",
    why: "A quiet weekend by the sea.",
    next: "Choose a date",
    create: true,
  });
  await save(app, "/goals", { title: "Book the ferry", parent: goal.id, create: true });
  await save(app, "/library/save", {
    title: "Island plan",
    type: "markdown",
    content: "# Island plan\n\nWalk to the lighthouse on Saturday.",
  });
  for (const [title, content] of Object.entries(PICTURES))
    await save(app, "/library/save", { title, type: "image", content });
  await page.setViewportSize(DESKTOP);
  await openChat();
  writes.length = 0;
  await forOneOwner(page);
  await railAtTheSide(page);

  await rail(page, "Feed").click();
  await heading(page, "Feed");
  const update = page.locator("article", { hasText: FEED });
  await update.waitFor();
  await forOneOwner(page);
  await railAtTheSide(page);
  await usable(page);
  await snapshot(page, "feed");
  await update.getByRole("button", { name: "Discuss in chat" }).click();
  await page.waitForURL(`${origin}/`);
  await welcome(page);
  assert.ok((await composer(page).inputValue()).startsWith(`Let's talk about "${FEED}":`));
  await composer(page).fill("");

  await rail(page, "Ideas").click();
  await heading(page, "Ideas");
  const view = page.locator("article", { hasText: IDEA }).getByRole("button", { name: "View idea" });
  const preview = page.getByRole("dialog", { name: IDEA });
  await view.click();
  await preview.getByText("A check on the evening before").waitFor();
  await usable(page, ".zstream dialog");
  await preview.getByRole("button", { name: "Close", exact: true }).click();
  await preview.waitFor({ state: "detached" });
  await view.click();
  await preview.getByRole("button", { name: "Use this idea" }).click();
  await page.waitForURL(`${origin}/`);
  await welcome(page);
  assert.ok((await composer(page).inputValue()).startsWith(`I'd like to try this idea: ${IDEA}`));
  assert.equal(await page.locator("#log [data-message]").count(), 0);
  // Which entries are no longer new is all that was stored.
  assert.deepEqual([...new Set(writes)], ["/intelligence/seen"]);

  await rail(page, "Goals").click();
  await heading(page, "Goals");
  const card = page.locator("article", { hasText: "Visit the islands" });
  await card.getByText("0 of 1 subgoals done").waitFor();
  await card.getByRole("checkbox", { name: "Complete Book the ferry" }).click();
  await card.getByText("1 of 1 subgoals done").waitFor();
  await usable(page);
  await snapshot(page, "goals");

  // The tabs that are not on the rail are in the popup beside the heading.
  const tabs = page.getByRole("navigation", { name: "Desk" });
  await morePages(page).locator("summary").click();
  await tabs.waitFor();
  await usable(page, "#pages");
  await tabs.getByRole("link", { name: "Activity", exact: true }).click();
  await tabs.waitFor({ state: "hidden" });
  await heading(page, "Activity");
  await page.locator("article h2", { hasText: "Nightly review" }).waitFor();
  await usable(page);
  await snapshot(page, "activity");

  await rail(page, "Library").click();
  await heading(page, "Library");
  const cards = page.locator("#cards .card");
  const category = (view: "all" | "documents") =>
    page.locator(`#library a[data-view="${view}"][aria-current="page"]`).waitFor();
  /** The card of one kind with exactly this title. What a preview says does not count, since it loads later. */
  const cardOf = (kind: "images" | "documents", title: string) =>
    cards
      .filter({ has: page.locator(`.preview.${kind}`) })
      .filter({ has: page.locator(`.about strong:text-is("${title}")`) });
  const width = (picture: Locator) =>
    picture.evaluate(async (image: HTMLImageElement) => {
      await image.decode(); // fails when the picture cannot be shown
      return image.naturalWidth;
    });
  await category("all");
  // The text of this preview has the title of a picture in it, so the pictures are looked for once it is there.
  await cardOf("documents", "Island plan")
    .locator(".excerpt", { hasText: "Walk to the lighthouse" })
    .waitFor();
  for (const title of Object.keys(PICTURES))
    assert.ok((await width(cardOf("images", title).locator(".preview img"))) > 0, title);
  assert.equal(await cards.locator("img").count(), 2);
  assert.equal(await cards.locator(".preview.images").count(), 2);
  await forOneOwner(page);
  await railAtTheSide(page);
  await usable(page);
  await snapshot(page, "gallery");

  const title = (name: string) => page.locator("#reader #title", { hasText: name }).waitFor();
  await cardOf("images", "Harbour").getByRole("link").click();
  await title("Harbour");
  assert.ok((await width(page.locator("#stage img"))) > 0);
  await usable(page);
  await page.getByRole("button", { name: "Next image" }).click();
  await title("Lighthouse");
  await page.getByRole("link", { name: "← Back" }).click();
  await cardOf("images", "Lighthouse").locator("a:focus").waitFor();

  await page.locator("#library").getByRole("link", { name: "Documents" }).click();
  await category("documents");
  await cardOf("documents", "Island plan").waitFor();
  assert.equal(await cards.locator("img").count(), 0, "pictures are not among the documents");
  await cardOf("documents", "Island plan").getByRole("link").click();
  await page.frameLocator("#stage iframe").getByText("Walk to the lighthouse on Saturday.").waitFor();
  await page.getByRole("link", { name: "Open in Files" }).click();
  await heading(page, "Files");
  await page.locator("#detail h2", { hasText: "Island plan" }).waitFor();
  assert.equal(writes.includes("/send"), false);
  assert.deepEqual(failures, []);
  clean();
});

test("on a phone the chat, drawer, panel, settings and approvals all fit", options, async (t) => {
  const browser = await fixture(t, { "weekend trip": TRIP });
  const { app, clean, origin, page, signIn } = browser;
  const { failures } = watch(browser);
  await page.setViewportSize(PHONE);
  await signIn();
  await welcome(page);
  const menu = page.getByRole("button", { name: "Chats and pages" });
  await menu.click({ trial: true });
  await usable(page);
  await snapshot(page, "phone-chat-empty");

  await send(page, "Plan a weekend trip");
  await bubble(page, "zorro", "Take the ferry").waitFor();
  const beyond = await page.locator("#log").evaluate((log) => log.scrollWidth - log.clientWidth);
  assert.ok(beyond <= 1, `a wide table or command scrolls by itself, not the chat (${beyond})`);
  await composer(page).fill("x");
  for (const control of await page.locator(":is(#bar, #form) :is(a, button):visible").all()) {
    const box = await control.boundingBox();
    const name = await control.getAttribute("id");
    assert.ok(box && box.width >= 43.5 && box.height >= 43.5, `#${name} is large enough for a finger`);
  }
  await composer(page).fill("");
  await status(page, "Idle");
  await usable(page);
  await snapshot(page, "phone-chat");

  const side = page.locator("#side");
  await menu.click();
  await page.locator("#new:focus").waitFor();
  assert.equal(await menu.getAttribute("aria-expanded"), "true");
  await usable(page, "#side");
  await usable(page, "#rail");
  // Escape closes the menu of pages first, and leaves the drawer below it open.
  const pages = await openPages(page);
  await morePages(page).locator("summary").click();
  await pages.getByRole("link", { name: "Preferences", exact: true }).waitFor();
  await usable(page, "#list-menu");
  await page.keyboard.press("Escape");
  await pages.waitFor({ state: "hidden" });
  await page.locator("#list-options:focus").waitFor();
  assert.equal(await side.isVisible(), true, "the drawer is still open");
  await page.mouse.click(PHONE.width - 10, PHONE.height / 2);
  await side.waitFor({ state: "hidden" });
  await page.locator("#menu:focus").waitFor();
  await menu.click();
  await page.getByRole("searchbox", { name: "Search messages" }).fill("bicycle chain");
  await page.locator("#results a").click();
  await side.waitFor({ state: "hidden" });
  await page.locator("#log .found", { hasText: "Oil the bicycle chain" }).waitFor();

  await page.locator("#agent").click();
  const panel = page.locator("#agent-panel");
  await panel.getByRole("tab", { name: "Schedule" }).click();
  await panel.getByText("Nothing is scheduled.").waitFor();
  await usable(page, "#agent-panel");
  await panel.getByRole("button", { name: "Close panel" }).click();
  await panel.waitFor({ state: "hidden" });
  await page.locator("#agent:focus").waitFor();

  await menu.click();
  await rail(page, "Settings").click();
  const settings = page.locator("#zorro-settings");
  const categories = settings.getByRole("navigation", { name: "Settings categories" });
  await categories.waitFor();
  await usable(page, "#zorro-settings");
  await categories.getByRole("button", { name: "Permissions", exact: true }).click();
  await settings.getByRole("button", { name: /^Permissions you granted/ }).waitFor();
  assert.equal(await categories.isVisible(), false);
  await usable(page, "#zorro-settings");
  await settings.getByRole("button", { name: "Back to Categories" }).click();
  await categories.waitFor();
  await settings.getByRole("button", { name: "Close settings" }).click();
  await settings.waitFor({ state: "hidden" });

  // The chat looks for requests when Zorro has written something.
  await seedApprovals(app);
  await send(page, "Is anything waiting for me?");
  const waiting = (text: string) => page.locator("#waiting", { hasText: text });
  await waiting("2 requests need your approval").waitFor();
  const request = page.locator("#approval-cards details", { hasText: APPROVALS[0] });
  await request.locator("summary").click();
  await request.getByText("so this can only be declined").waitFor();
  assert.equal(await request.getByRole("button", { name: /^Approve/ }).count(), 0);
  await usable(page);
  await request.getByRole("button", { name: `Deny: ${APPROVALS[0]}`, exact: true }).click();
  // Links follow the result. Each card also says "can only be declined.", so only the note counts.
  const declined = page.locator(".approval-note", { hasText: /^Declined\./ });
  await declined.waitFor();
  await request.waitFor({ state: "detached" });
  const left = page.locator("#approval-cards details");
  await left.filter({ hasText: APPROVALS[1] }).waitFor();
  assert.equal(await left.count(), 1);
  const decisions = async () => {
    const { actions } = await (await app.fetch(new Request("http://localhost/actions"))).json();
    return Object.fromEntries(actions.map(({ id, status }: { id: string; status: string }) => [id, status]));
  };
  assert.deepEqual(await decisions(), { "smoke-0": "denied", "smoke-1": "pending" });
  await waiting("1 request needs your approval").click();
  await heading(page, "Approvals");
  const last = page.getByRole("button", { name: `Deny: ${APPROVALS[1]}`, exact: true });
  await last.waitFor();
  await usable(page);
  await last.click();
  await declined.waitFor();
  await page.getByText("Nothing waits for you.", { exact: true }).waitFor();
  assert.equal(await page.locator("#approval-inbox details").count(), 0);
  assert.deepEqual(await decisions(), { "smoke-0": "denied", "smoke-1": "denied" });

  // The drawer has the rail. The desk has no room for one, so its popup leads to every tab and page.
  await page.goto(origin);
  await composer(page).waitFor();
  await menu.click();
  await side.waitFor();
  await forOneOwner(page);
  await rail(page, "Goals").click();
  await heading(page, "Goals");
  await page.locator("form h2", { hasText: "New goal" }).waitFor();
  assert.equal(await page.locator("#rail").isVisible(), false);
  const tabs = page.getByRole("navigation", { name: "Desk" });
  const more = morePages(page).locator("summary");
  await more.click();
  await tabs.waitFor();
  await usable(page, "#pages");
  await snapshot(page, "phone-desk-pages");
  await page.keyboard.press("Escape");
  await tabs.waitFor({ state: "hidden" });
  await page.locator("#more > summary:focus").waitFor();
  await follow(page, "Watches");
  await heading(page, "Watches");
  await tabs.waitFor({ state: "hidden" });
  await page.locator("form h2", { hasText: "Watch a page" }).waitFor();
  await usable(page);
  await page.getByRole("link", { name: "← Zorro chat" }).click();
  await composer(page).waitFor();

  for (const [path, name, selector, ready] of [
    ["/desk#feed", "Feed", "article h2", "Nothing here yet"],
    ["/desk#goals", "Goals", "form h2", "New goal"],
    ["/gallery", "Library", "#empty", "Nothing here yet."],
    ["/status", "Status", "#components h3", "Chat database"],
  ] as const) {
    await page.goto(origin + path);
    // From one tab of the desk to the next the page stays, so the old tab could still be there.
    await heading(page, name);
    await page.locator(selector, { hasText: ready }).waitFor();
    if (path.startsWith("/desk")) await page.locator("#status:empty").waitFor({ state: "attached" });
    await usable(page);
  }
  assert.deepEqual(failures, []);
  clean();
});

test("the keyboard reaches every control, and status and events need the session", options, async (t) => {
  const browser = await fixture(t, { "Say hello": "Hello from Zorro." });
  const { app, clean, context, openChat, origin, page } = browser;
  const { failures } = watch(browser);
  const PRIVATE = ["/health", "/status/data", "/events"];
  const refused = async () => {
    for (const path of PRIVATE) {
      const response = await context.request.get(origin + path);
      assert.deepEqual([path, response.status(), await response.text()], [path, 401, "Sign in again"]);
    }
  };
  await refused();
  await page.setViewportSize(DESKTOP);
  await openChat();

  await composer(page).focus();
  const stops = await tabStops(page);
  const names = stops.map(({ name }) => name);
  for (const name of ["New chat", "Search messages", "Sidebar options", "Chat options", "Message Zorro"])
    assert.ok(names.includes(name), `Tab reaches ${name}: ${names.join(", ")}`);
  for (const { id, key, name, outlined, shown } of stops) {
    assert.ok(name, `${key} has a name`);
    assert.ok(shown, `${key} is in view while it has the focus`);
    // The box around the message field shows its focus instead.
    if (id !== "text") assert.ok(outlined, `${key} shows that it has the focus`);
  }

  // The links to the other pages come right after the button that shows them, and Escape leads back to it.
  const pages = page.locator("#pages");
  const focused = (name: string) => pages.locator(":focus", { hasText: name }).waitFor();
  await page.getByRole("button", { name: "Sidebar options", exact: true }).focus();
  await page.keyboard.press("Enter");
  await pages.waitFor();
  for (const name of ["Desk", "Actions", "Approvals", "Tasks", "Files", "More pages"]) {
    await page.keyboard.press("Tab");
    await focused(name);
  }
  await page.keyboard.press("Enter");
  await pages.getByRole("link", { name: "Goals", exact: true }).waitFor();
  await page.keyboard.press("Tab");
  await focused("Goals");
  await page.keyboard.press("Escape");
  await pages.waitFor({ state: "hidden" });
  await page.locator("#list-options:focus").waitFor();

  const border = () => page.locator("#form").evaluate((form) => getComputedStyle(form).borderTopColor);
  await rail(page, "Shortcuts").focus();
  const before = await border();
  await page.keyboard.press("Enter");
  const shortcuts = page.getByRole("dialog", { name: "Shortcuts" });
  // Only the search of everything has exactly this label. "Search in this chat" is a line of its own.
  const search = page.getByText("Search", { exact: true });
  await shortcuts.getByRole("button").filter({ has: search }).waitFor();
  await usable(page, "#shortcuts");
  await page.keyboard.press("Escape");
  await shortcuts.waitFor({ state: "hidden" });
  await page.locator("#rail :focus").waitFor();
  assert.equal(await page.locator("#rail :focus").getAttribute("aria-label"), "Shortcuts");
  await composer(page).focus();
  assert.notEqual(await border(), before);

  const answer = await context.request.get(`${origin}/status/data`);
  assert.equal(answer.headers()["cache-control"], "no-store");
  const report = await answer.text();
  assert.equal(report.includes(app.zorro.home), false, "the report does not say where Zorro keeps its files");
  const storage = JSON.parse(report).components.find(({ id }: { id: string }) => id === "storage");
  assert.equal(storage.state, "healthy");

  const second = await context.newPage();
  await second.goto(`${origin}/status`);
  const database = second.locator("#components li", { hasText: "Chat database" });
  await database.getByText("Works", { exact: true }).waitFor();
  await usable(second);
  const connected = second.waitForResponse(`${origin}/events`);
  const stream = await second.evaluateHandle(() => {
    const history = Promise.withResolvers<number>();
    const reply = Promise.withResolvers<string>();
    const ended = Promise.withResolvers<void>();
    const source = new EventSource("/events");
    source.onmessage = ({ data }) => {
      const event = JSON.parse(data);
      if (event.type === "history") history.resolve(event.messages.length);
      if (event.type === "message" && event.message.role === "zorro") reply.resolve(event.message.text);
    };
    source.onerror = () => ended.resolve();
    return { history: history.promise, reply: reply.promise, ended: ended.promise };
  });
  const headers = (await connected).headers();
  assert.match(headers["content-type"] ?? "", /^text\/event-stream/);
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(await stream.evaluate(({ history }) => history), 0);

  await page.keyboard.type("Say hello");
  await page.keyboard.press("Enter");
  await bubble(page, "zorro", "Hello from Zorro.").waitFor();
  assert.equal(await stream.evaluate(({ reply }) => reply), "Hello from Zorro.");

  // Signing out ends what is already open, on every page.
  const logout = await context.request.post(`${origin}/logout`, { headers: { origin }, maxRedirects: 0 });
  assert.equal(logout.status(), 303);
  await stream.evaluate(({ ended }) => ended);
  await page.locator("#state", { hasText: "Reconnecting…" }).waitFor();
  await refused();
  assert.deepEqual(failures, []);
  clean();
});
