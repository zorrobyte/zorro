/**
 * The chat list with more side chats than fit, all of them made up: the main chat stays first and within reach, a chat
 * is only its title, and looking at the list changes nothing. threads-ui.test.ts has the list with a few chats. These
 * tests are skipped where browser-fixture.ts says so. ZORRO_UI_SNAPSHOTS=/absolute/folder keeps pictures.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Page } from "playwright-core";
import { bubble, composer, fixture, heading, options } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save, snapshot, usable, watch } from "./fixtures/ui-smoke.ts";

const LONG =
  "Everything to compare before choosing a paint colour for the garden shed, the fence and the little gate behind it";
/** From the newest to the oldest, which is the order of the list. Only the first one has messages. */
const TITLES = [
  "Harbour walk",
  "Bread recipes",
  "Kite repair",
  "Star map",
  LONG,
  "Bicycle bell",
  "Tomato plants",
  "Paper boats",
  "Birdhouse plans",
  "Soup for eight",
  "Chess openings",
  "Lantern parade",
  "Rain barrel",
  "Puzzle evening",
  "Wool colours",
  "Picnic blanket",
  "Train sketches",
  "Pancake test",
  "Shell collection",
  "Window boxes",
  "Marble run",
  "Cloud names",
  "Garden bench",
  "Tea tasting",
];
const NEWEST = TITLES[0]!;
const OLDEST = TITLES.at(-1)!;
const ANSWER = "The tide is low at noon.";
const SCRIPT = { "low tide": ANSWER };

const MAIN = "#main-chat li";
const FIRST = "#side-list li:first-child";
const LAST = "#side-list li:last-child";

type App = Awaited<ReturnType<typeof fixture>>["app"];

async function seed(app: App) {
  let id = "";
  for (const title of TITLES.toReversed()) {
    ({ id } = await save(app, "/threads", { title }));
    await wait(2); // Chats of the same millisecond would have no order.
  }
  await save(app, "/send", { thread: id, text: "When is low tide?" });
  const answered = async () => {
    const response = await app.fetch(new Request("http://localhost/threads"));
    const { threads } = (await response.json()) as {
      threads: { id: string; busy: boolean; unread: number }[];
    };
    return threads.some((chat) => chat.id === id && !chat.busy && chat.unread === 1);
  };
  const deadline = Date.now() + 15_000;
  while (!(await answered())) {
    assert.ok(Date.now() < deadline, "the first side chat has its answer");
    await wait(25);
  }
}

/** Waits until the list and the rail are complete, so that no label changes any more. */
async function loaded(page: Page, sideChats = TITLES.length) {
  await page.waitForFunction(
    (count) =>
      document.querySelectorAll("#main-chat li").length === 1 &&
      document.querySelectorAll("#side-list li").length === count &&
      !!document.querySelector('#rail [aria-label="Shortcuts"]'),
    sideChats,
  );
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * What the rows look like, from top to bottom. Read in one step, because every event draws the list anew. `extra` is
 * what shows in a row beside its title.
 */
const rows = (page: Page) =>
  page.locator("#threads").evaluate((list) =>
    [...list.querySelectorAll("li")]
      .map((row) => {
        const title = row.querySelector("b")!;
        const link = row.querySelector("a")!;
        const { top, bottom, height } = row.getBoundingClientRect();
        const extra = [...link.children].filter(
          (part) => part !== title && !part.classList.contains("spoken") && part.checkVisibility(),
        );
        return {
          title: title.textContent,
          full: link.title,
          cut: title.scrollWidth > title.clientWidth,
          extra: extra.map((part) => part.textContent),
          top,
          bottom,
          height,
        };
      })
      .sort((a, b) => a.top - b.top),
  );
const titles = async (page: Page) => (await rows(page)).map(({ title }) => title);

/** The names of all controls that show in the sidebar, in order. */
const controls = (page: Page) =>
  page.locator("#side :is(a, button)").evaluateAll((found) =>
    (found as HTMLElement[])
      .filter((control) => control.checkVisibility({ visibilityProperty: true }))
      .map((control) => {
        // The number of unread chats is in the button of the side chats also while it is hidden.
        const words = control.cloneNode(true) as HTMLElement;
        for (const part of words.querySelectorAll("[hidden]")) part.remove();
        return control.getAttribute("aria-label") || control.title || words.textContent?.trim();
      }),
  );
const CONTROLS = [
  "Sidebar options",
  "Main chat",
  "Side chats",
  "New chat",
  ...TITLES.flatMap((title) => [title, `Options for ${title}`]),
];

/** Checks the crowded list as it is before anything is pointed at. */
async function crowded(page: Page) {
  const found = await rows(page);
  assert.deepEqual(
    found.map(({ title }) => title),
    ["Main chat", ...TITLES],
  );
  assert.deepEqual(
    found.flatMap(({ extra }) => extra),
    [],
    "a chat is only its title",
  );
  assert.deepEqual(
    found.filter(({ cut }) => cut).map(({ full }) => full),
    [LONG],
    "only the long title is cut off, and its link still has all of it",
  );
  assert.equal(new Set(found.map(({ height }) => Math.round(height))).size, 1, "all rows are equally high");
  for (const [index, row] of found.slice(1).entries())
    assert.ok(row.top >= found[index]!.bottom, `“${row.title}” is below “${found[index]!.title}”`);
  // The whole list of controls, so there is no second plus and nothing social.
  assert.deepEqual(await controls(page), CONTROLS);
  assert.equal(await page.locator("#side [data-icon=plus]").count(), 1);
  assert.equal((await page.locator("#side").textContent())?.includes(ANSWER), false);
  await usable(page, "#side");
}

/** Whether all of the element lies in the part of the list that shows. For a side chat that begins below the heading. */
const isInView = (selector: string) => {
  const element = document.querySelector(selector);
  const box = element?.getBoundingClientRect();
  const list = document.querySelector("#chats")!.getBoundingClientRect();
  const top = element?.closest("#side-list")
    ? document.querySelector("#threads .section")!.getBoundingClientRect().bottom
    : list.top;
  return !!box && box.height > 0 && box.top >= top - 1 && box.bottom <= list.bottom + 1;
};
const inView = (page: Page, selector: string) => page.waitForFunction(isInView, selector);

/** Where what never scrolls away is, and whether it lies on top there, over its whole height and without a gap. */
const pinned = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector("#chats")!;
    const { top, left, width } = list.getBoundingClientRect();
    const { bottom } = document.querySelector("#threads .section")!.getBoundingClientRect();
    const covered: number[] = [];
    for (let y = Math.ceil(top) + 1; y < bottom - 1; y++)
      if (document.elementFromPoint(left + width / 2, y)?.closest("#side-list")) covered.push(y);
    const places = ["#main-chat li", "#side-chats", "#new"].map((selector) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { selector, y: Math.round(box.y - top), shown: !!hit?.closest(selector) };
    });
    const grounds = ["#main-chat", "#threads .section"].map(
      (selector) => getComputedStyle(document.querySelector(selector)!).backgroundColor,
    );
    return { places, covered, grounds };
  });

/**
 * Turns the wheel over the list until its first or last side chat shows. The main chat, the heading and its plus stay
 * exactly where they were, with nothing of the side chats over them or between them.
 */
async function scrollTo(page: Page, end: typeof FIRST | typeof LAST) {
  const before = await pinned(page);
  assert.deepEqual(
    before.places.map(({ shown }) => shown),
    [true, true, true],
  );
  assert.equal(before.places[0]!.y, 0, "the main chat is at the top of the list");
  assert.deepEqual(before.covered, []);
  assert.deepEqual(before.grounds, ["rgb(24, 24, 24)", "rgb(24, 24, 24)"], "nothing shines through");
  await page.locator("#chats").hover();
  await page.mouse.wheel(0, end === LAST ? 10_000 : -10_000);
  await inView(page, end);
  assert.equal(await page.evaluate(isInView, end === LAST ? FIRST : LAST), false, "not everything fits");
  assert.deepEqual(await pinned(page), before);
  for (const selector of [MAIN, "#side-chats", "#new"]) assert.ok(await page.evaluate(isInView, selector));
  const { scrolled, most } = await page.locator("#chats").evaluate((list) => ({
    scrolled: list.scrollTop,
    most: list.scrollHeight - list.clientHeight,
  }));
  assert.ok(most > 100, `the list scrolls by ${most}`);
  assert.ok(end === LAST ? scrolled > 100 : scrolled <= 1, `the list is at ${scrolled} of ${most}`);
}

/**
 * From the end of the list, a chat further up that is asked for comes out below the heading, not behind it. The chat is
 * not the first one, which would show at the very top of the list anyway.
 */
async function revealed(page: Page) {
  const fourth = "#side-list li:nth-child(4)";
  await scrollTo(page, LAST);
  assert.equal(await page.evaluate(isInView, fourth), false);
  for (const part of ["", " a", " > button"]) {
    const left = await page.evaluate((selector) => {
      const list = document.querySelector("#chats")!;
      list.scrollTo(0, list.scrollHeight);
      document.querySelector(selector)!.scrollIntoView({ block: "nearest" });
      return list.scrollTop;
    }, fourth + part);
    assert.ok(left > 0, "the list scrolls no further than it has to");
    assert.ok(await page.evaluate(isInView, fourth + part), `“${fourth}${part}” shows`);
  }
}

/** Waits until these are the only chats whose menu shows. */
const menusOf = (page: Page, ...names: string[]) =>
  page.waitForFunction(
    (expected) => {
      const shown = [...document.querySelectorAll("#side-list li > button")]
        .filter((button) => getComputedStyle(button).opacity === "1")
        .map((button) => button.getAttribute("aria-label"));
      return JSON.stringify(shown) === JSON.stringify(expected);
    },
    names.map((name) => `Options for ${name}`),
  );

const chatMenu = (page: Page, title: string) => page.getByRole("dialog", { name: title, exact: true });
/** The menu of a side chat that is not open. */
async function checkMenu(page: Page, title: string) {
  const menu = chatMenu(page, title);
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole("button").allTextContents(), [
    "Rename",
    "Pin",
    "Mark as unread",
    "Archive",
    "Delete chat",
    "Cancel",
  ]);
  await usable(page, "#sheet");
}

test(
  "a crowded list on a desktop is titles in order, and looking at it changes nothing",
  options,
  async (t) => {
    const browser = await fixture(t, SCRIPT);
    const { app, clean, openChat, page } = browser;
    const { failures, writes } = watch(browser);
    await seed(app);
    await page.setViewportSize(DESKTOP);
    await openChat();
    writes.length = 0; // Signing in was one.
    await page.reload();
    await loaded(page);
    await composer(page).hover();
    await menusOf(page);
    await crowded(page);
    await snapshot(page, "sidebar-crowded-desktop");

    // The menu takes its place from the title, and the row stays as high as it was.
    const long = page.locator("#side-list li", { hasText: LONG });
    const before = await long.boundingBox();
    await long.hover();
    await menusOf(page, LONG);
    const [title, dots] = [await long.locator("b").boundingBox(), await long.locator("button").boundingBox()];
    assert.ok(
      title && dots && title.width > 0 && title.x + title.width <= dots.x,
      "the menu covers no title",
    );
    assert.deepEqual(await long.boundingBox(), before);
    await long.getByRole("button").click();
    await checkMenu(page, LONG);
    await snapshot(page, "sidebar-chat-menu-desktop");
    await chatMenu(page, LONG).getByRole("button", { name: "Cancel" }).click();
    await chatMenu(page, LONG).waitFor({ state: "hidden" });

    await revealed(page);
    await scrollTo(page, LAST);
    await snapshot(page, "sidebar-scrolled-desktop");
    await scrollTo(page, FIRST);
    assert.deepEqual(writes, [], "looking at the list and at a menu stores nothing");

    // Opening a chat with a new answer stores only that it was read.
    await page.locator(`${FIRST}.unread`).waitFor();
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === "/threads/read");
    await page.locator(`${FIRST} a`).click();
    await heading(page, NEWEST);
    await bubble(page, "zorro", ANSWER).waitFor();
    assert.equal((await read).status(), 200);
    await page.locator("#side-list .unread").waitFor({ state: "detached" });
    await page.locator(`${MAIN} a`).click();
    await heading(page, "Main chat");
    assert.deepEqual([...new Set(writes)], ["/threads/read"]);
    assert.deepEqual(await titles(page), ["Main chat", ...TITLES], "reading moves no chat");
    assert.deepEqual(failures, []);
    clean();
  },
);

test("on a desktop the sidebar has its measures, and its colours in both themes", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  for (const title of ["Harbour walk", "Bread recipes"]) {
    await save(app, "/threads", { title });
    await wait(2);
  }
  await page.setViewportSize(DESKTOP);
  await openChat();
  await loaded(page, 2);
  await composer(page).hover();
  const measures = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const middle = (selector: string) => box(selector).top + box(selector).height / 2;
    const [side, pill, icon] = [box("#side"), box("#words"), box("#seek svg")];
    const { borderLeftWidth, paddingLeft } = getComputedStyle(document.querySelector("#words")!);
    return {
      width: side.width,
      pill: [pill.left - side.left, pill.top, pill.height],
      icon: [icon.left - pill.left, icon.width, icon.height, icon.top + icon.height / 2],
      words: Number.parseFloat(borderLeftWidth) + Number.parseFloat(paddingLeft),
      main: [box("#main-chat li").left - side.left, box("#main-chat li").top],
      title: box("#side-list b").left - box("#side-list li").left,
      middles: ["#side-chats", "#side-list li:nth-child(1)", "#side-list li:nth-child(2)"].map(middle),
    };
  });
  assert.deepEqual(measures, {
    width: 240,
    pill: [12, 12, 36],
    icon: [14, 18, 18, 30],
    words: 41,
    main: [12, 60],
    title: 12,
    middles: [114, 151, 188],
  });

  // The sidebar is dark in the light theme too, so none of its colours may follow that theme.
  const colours = () =>
    page.evaluate(() => {
      const style = (selector: string, part?: string) =>
        getComputedStyle(document.querySelector(selector)!, part);
      return {
        ground: style("#side").backgroundColor,
        smoothing: style("#side").getPropertyValue("-webkit-font-smoothing"),
        placeholder: style("#words", "::placeholder").color,
        options: style("#list-options").color,
        title: [style("#side-list b").color, style("#side-list b").fontWeight],
        marks: ["--go", "--mine"].map((name) => style("#side").getPropertyValue(name).trim()),
      };
    });
  const dark = await colours();
  assert.deepEqual(dark, {
    ground: "rgb(24, 24, 24)",
    smoothing: "antialiased",
    placeholder: "rgb(152, 153, 155)",
    options: "rgb(236, 236, 238)",
    title: ["rgb(255, 255, 255)", "400"],
    marks: ["#4c9dff", "#2a2a2e"],
  });
  await page.evaluate(() => {
    document.documentElement.dataset.zorroTheme = "light";
  });
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).color), "rgb(29, 29, 32)");
  assert.deepEqual(await colours(), dark);
  await snapshot(page, "sidebar-light-desktop");
  clean();
});

test(
  "the keyboard gets through a crowded list, and drafts and Back work from its end",
  options,
  async (t) => {
    const browser = await fixture(t, SCRIPT);
    const { app, clean, openChat, page } = browser;
    const { failures, writes } = watch(browser);
    await seed(app);
    await page.setViewportSize(DESKTOP);
    await openChat();
    await loaded(page);
    writes.length = 0;
    await composer(page).fill("For the main chat");
    await composer(page).hover();

    // Tab stops at every chat and at its menu, and the list scrolls along. No stop is behind what stays in place.
    const walk = async (key: "Tab" | "Shift+Tab", presses: number) => {
      const stops: { name: string | null; inside: boolean }[] = [];
      for (let press = 0; press < presses; press++) {
        await page.keyboard.press(key);
        stops.push(
          await page.evaluate(() => {
            const node = document.activeElement!;
            const { top, bottom } = node.getBoundingClientRect();
            const list = document.querySelector("#chats")!.getBoundingClientRect();
            const above = document.querySelector("#threads .section")!.getBoundingClientRect();
            return {
              name: node.getAttribute("aria-label") || node.getAttribute("title"),
              inside: top >= above.bottom - 1 && bottom <= list.bottom + 1,
            };
          }),
        );
      }
      return stops;
    };
    const every = TITLES.flatMap((title) => [title, `Options for ${title}`]).map((name) => ({
      name,
      inside: true,
    }));
    await page.locator("#new").focus();
    assert.deepEqual(await walk("Tab", every.length), every);
    assert.deepEqual(await walk("Shift+Tab", every.length - 1), every.slice(0, -1).reverse());
    await page.keyboard.press("Shift+Tab");
    await page.locator("#new:focus").waitFor();
    assert.deepEqual(await walk("Tab", every.length), every);

    // The main chat can have the focus while the list stays at its end.
    const place = () => page.locator("#chats").evaluate((list) => list.scrollTop);
    const end = await place();
    await page.locator(`${MAIN} a`).focus();
    assert.equal(await place(), end);
    await page.locator(`${LAST} > button`).focus();
    await menusOf(page, OLDEST);
    await page.keyboard.press("Enter");
    await checkMenu(page, OLDEST);
    await page.keyboard.press("Escape");
    await chatMenu(page, OLDEST).waitFor({ state: "hidden" });
    await page.locator(`${LAST} > button:focus`).waitFor();
    await page.keyboard.press("Shift+Tab");
    await page.locator(`${LAST} a:focus`).waitFor();
    await page.keyboard.press("Enter");
    await heading(page, OLDEST);
    await page.locator(`${LAST} a[aria-current]:focus`).waitFor();
    await inView(page, LAST);
    assert.equal(await composer(page).inputValue(), "");
    await composer(page).fill("For the last chat");

    // At the end of the list, search, the options and the rail stay where they are. The rail leads to the main chat.
    await scrollTo(page, LAST);
    await page.getByRole("searchbox", { name: "Search messages" }).click({ trial: true });
    await page.getByRole("button", { name: "Sidebar options", exact: true }).click({ trial: true });
    await page.locator("#rail").getByLabel("Chat", { exact: true }).click();
    await heading(page, "Main chat");
    assert.equal(await composer(page).inputValue(), "For the main chat");
    await page.goBack();
    await heading(page, OLDEST);
    assert.equal(await composer(page).inputValue(), "For the last chat");
    await page.goForward();
    await heading(page, "Main chat");
    assert.deepEqual(writes, [], "opening chats without messages and keeping drafts stores nothing");

    // The plus works from the end of the list. A new chat comes first below the heading, and its draft keeps it there.
    await scrollTo(page, LAST);
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.locator(`${FIRST} a[aria-current]`, { hasText: "New chat" }).waitFor();
    await loaded(page, TITLES.length + 1);
    await scrollTo(page, FIRST);
    assert.equal(await composer(page).inputValue(), "");
    await composer(page).fill("For the new chat");
    await page.goBack();
    await heading(page, "Main chat");
    assert.equal(await composer(page).inputValue(), "For the main chat");
    assert.deepEqual(await titles(page), ["Main chat", "New chat", ...TITLES]);
    await page.goForward();
    await heading(page, "New chat");
    assert.equal(await composer(page).inputValue(), "For the new chat");
    assert.deepEqual(writes, ["/threads"], "one chat was made");
    assert.deepEqual(failures, []);
    clean();
  },
);

test("a crowded drawer on a phone scrolls, and the main chat stays within reach", options, async (t) => {
  const browser = await fixture(t, SCRIPT);
  const { app, clean, page, signIn } = browser;
  const { failures, writes } = watch(browser);
  await seed(app);
  await page.setViewportSize(PHONE);
  await signIn();
  await page.getByText("What’s on your mind?").waitFor();
  await loaded(page);
  writes.length = 0;
  await composer(page).fill("For the main chat");

  const drawer = page.locator("#side");
  const openDrawer = async () => {
    await page.getByRole("button", { name: "Chats and pages" }).click();
    await page.locator("#new:focus").waitFor();
    // The rail is now under the pointer, and would show the name of an item there.
    await page.mouse.move(PHONE.width - 5, PHONE.height / 2);
    await page.locator("#tip").waitFor({ state: "hidden" });
    await inView(page, MAIN);
  };
  await openDrawer();
  await crowded(page);
  const small = await page
    .locator("#threads li :is(a, button)")
    .evaluateAll((found) =>
      found
        .filter((control) => control.getBoundingClientRect().height < 43.5)
        .map((control) => control.textContent),
    );
  assert.deepEqual(small, [], "every row is large enough for a finger");
  await snapshot(page, "sidebar-crowded-phone");

  const dots = page.getByRole("button", { name: `Options for ${LONG}`, exact: true });
  await dots.click();
  await checkMenu(page, LONG);
  await snapshot(page, "sidebar-chat-menu-phone");
  await chatMenu(page, LONG).getByRole("button", { name: "Cancel" }).click();
  await chatMenu(page, LONG).waitFor({ state: "hidden" });
  assert.equal(await drawer.isVisible(), true, "the menu of a chat leaves the drawer open");

  await revealed(page);
  await scrollTo(page, LAST);
  await snapshot(page, "sidebar-scrolled-phone");
  await page.getByRole("button", { name: "Sidebar options", exact: true }).click({ trial: true });
  await page.locator(`${LAST} a`).click();
  await drawer.waitFor({ state: "hidden" });
  await heading(page, OLDEST);
  assert.equal(await composer(page).inputValue(), "");

  // The drawer opens with the main chat, although the open one is at the end, and it is one tap away from there.
  await openDrawer();
  await scrollTo(page, FIRST);
  await scrollTo(page, LAST);
  await page.locator(`${LAST} a[aria-current]`).waitFor();
  await page.locator(`${MAIN} a`).click();
  await drawer.waitFor({ state: "hidden" });
  await heading(page, "Main chat");
  assert.equal(await composer(page).inputValue(), "For the main chat");
  await page.goBack();
  await heading(page, OLDEST);
  assert.equal(await drawer.isVisible(), false);

  // The long title has less room above the chat, and pushes nothing out of the window.
  await openDrawer();
  await page.locator("#side-list a", { hasText: LONG }).click();
  await drawer.waitFor({ state: "hidden" });
  await heading(page, LONG);
  await usable(page);
  assert.deepEqual(writes, []);
  assert.deepEqual(failures, []);
  clean();
});
