/** The parts around the chat, used together in the real app: rail, search, gallery, spaces, settings and panel. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { composer, fixture, heading, options } from "./browser-fixture.ts";

type App = Awaited<ReturnType<typeof fixture>>["app"];

/** Saves something as the owner, without going through its page. */
async function save(app: App, path: string, body: object) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

/** Everything in the rail when there are no spaces yet. */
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

test("the rail leads through the app, and the side chats fold away", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  const items = page.locator("#rail .item:visible");
  await items.last().waitFor();
  const labels = await items.evaluateAll((all) => all.map((item) => item.getAttribute("aria-label")));
  assert.deepEqual(labels, RAIL);
  const here = page.locator("#rail [aria-current]");
  assert.equal(await here.getAttribute("aria-label"), "Chat");

  const side = page.locator("#side");
  await page.keyboard.press("ControlOrMeta+b");
  await side.waitFor({ state: "hidden" });
  await page.reload();
  await composer(page).waitFor();
  assert.equal(await side.isVisible(), false, "the choice is kept");
  await page.getByRole("button", { name: "Side chats" }).click();
  await side.waitFor();

  await page.locator("#rail").getByRole("link", { name: "Goals" }).click();
  await heading(page, "Goals");
  assert.equal(await here.getAttribute("aria-label"), "Goals");
  clean();
});

test("the header offers a call on a desktop and a phone, and no invitation", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  const call = page.getByRole("button", { name: "Call", exact: true });
  const panel = page.getByRole("group", { name: "Call with Zorro" });
  const items = page.locator("#rail .item:visible");
  for (const { phone, ...size } of [
    { phone: false, width: 1280, height: 800 },
    { phone: true, width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.reload();
    await composer(page).waitFor();
    await call.waitFor();
    const box = (await call.boundingBox())!;
    assert.ok(box.width >= 43.5 && box.height >= 43.5, `${box.width} by ${box.height}`);
    await call.click();
    await panel.waitFor();
    await page.getByRole("button", { name: "Close call" }).click();
    await panel.waitFor({ state: "hidden" });
    await page.locator("#call:focus").waitFor();

    // On a phone the rail is in the drawer.
    if (phone) await page.getByRole("button", { name: "Chats and pages" }).click();
    await items.last().waitFor();
    const labels = await items.evaluateAll((all) => all.map((item) => item.getAttribute("aria-label")));
    assert.deepEqual(labels, RAIL);
    // Hidden ones count too.
    assert.equal(await page.locator('a[href^="/network"], #invite, [aria-label="Invite"]').count(), 0);
  }
  clean();
});

test("the chat header has one avatar, which opens the panel", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  // shell.js draws the rail and runs last, so by then every part has added what it adds.
  await page.locator("#rail .avatar img").waitFor();
  const avatar = page.locator("#bar button", { has: page.locator('img[src="/mark.svg"]') });
  assert.equal(await avatar.count(), 1);
  await avatar.click();
  await page.locator("#agent-panel").waitFor();
  clean();
});

test("one search finds a goal by its title and a file by its content, and opens both", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  const { goal } = await save(app, "/goals", { title: "Rhubarb bed", next: "Dig the bed", create: true });
  const { item } = await save(app, "/library/save", {
    title: "Garden plan",
    type: "markdown",
    content: "# Spring\n\nPlant the rhubarb early.",
  });
  await save(app, "/goals", { title: "Learn to sail", create: true });
  await openChat();

  const field = page.getByRole("combobox", { name: "Search everything" });
  const hits = page.getByRole("dialog", { name: "Search" }).getByRole("option");
  const search = async () => {
    await page.keyboard.press("ControlOrMeta+k");
    await field.fill("rhubarb");
    await page.getByText("2 results", { exact: true }).waitFor();
  };
  await search();
  assert.match((await hits.nth(0).textContent()) ?? "", /Rhubarb bed.*Goal/s);
  assert.match((await hits.nth(1).textContent()) ?? "", /Garden plan.*Plant the rhubarb early.*File/s);
  await field.press("Enter");
  await page.waitForURL(({ pathname, hash }) => pathname + hash === `/desk#goals?goal=${goal.id}`);
  const opened = page.getByRole("dialog", { name: "Rhubarb bed" });
  await opened.getByText("Next · Dig the bed").waitFor();
  await page.keyboard.press("Escape");
  await opened.waitFor({ state: "hidden" });

  // The same search works on the desk.
  await search();
  await field.press("ArrowDown");
  await field.press("Enter");
  await page.waitForURL(({ pathname, search }) => pathname + search === `/gallery?id=${item.id}`);
  await page.frameLocator("#stage iframe").getByText("Plant the rhubarb early.").waitFor();
  clean();
});

test("the gallery puts a request in the chat, where it waits unsent", options, async (t) => {
  const { clean, openChat, origin, page, requests } = await fixture(t);
  const sent: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/send") sent.push(request.postData() ?? "");
  });
  await openChat();
  await page.locator("#rail").getByRole("link", { name: "Library" }).click();
  await page.getByRole("button", { name: "New image" }).click();
  await page.getByRole("textbox", { name: "Description" }).fill("A red kite");
  await page.getByRole("button", { name: "Continue in chat" }).click();
  await page.waitForURL(`${origin}/`);
  await page.getByText("What’s on your mind?").waitFor();
  const draft = await composer(page).inputValue();
  assert.match(draft, /^Create an image\.\n\nA red kite/);

  await page.reload();
  await page.getByText("What’s on your mind?").waitFor();
  assert.equal(await composer(page).inputValue(), draft, "the draft is kept, once");
  assert.equal(await page.locator("#log [data-message]").count(), 0);
  assert.deepEqual([sent, requests], [[], []]);
  clean();
});

/** Counts and saves, and lists what a Space must not be able to do. */
const COUNTER = `
  const shown = document.querySelector("output");
  let count = zorro.state?.count ?? 0;
  shown.textContent = "Count " + count;
  document.querySelector("button").onclick = async () => {
    const next = count + 1;
    try {
      await zorro.save({ count: next });
      count = next;
      shown.textContent = "Count " + count;
    } catch (error) {
      shown.textContent = error.message;
    }
  };
  const attempts = {
    cookies: () => document.cookie,
    page: () => parent.document.title,
    network: () => fetch("/threads"),
  };
  for (const [what, attempt] of Object.entries(attempts))
    Promise.resolve().then(attempt).then(() => "open", () => "blocked").then((result) => {
      const line = document.createElement("li");
      line.textContent = what + " " + result;
      document.querySelector("ul").append(line);
    });
`;

test("a Space runs in its sandbox, and its snapshot changes only when updated", options, async (t) => {
  const { clean, context, openChat, origin, page } = await fixture(t);
  await openChat();
  await page.locator("#rail").getByRole("link", { name: "Add a space" }).click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.locator("#name").fill("Counter");
  await page.locator("#html").fill("<h1>First</h1><button>Add</button> <output></output><ul></ul>");
  await page.getByRole("button", { name: "JavaScript", exact: true }).click();
  await page.locator("#js").fill(COUNTER);
  await page.getByRole("button", { name: "Save", exact: true }).click();

  const draft = page.frameLocator("#stage iframe");
  for (const what of ["cookies", "page", "network"]) await draft.getByText(`${what} blocked`).waitFor();
  assert.equal(await page.locator("#stage iframe").getAttribute("sandbox"), "allow-scripts");
  await draft.getByRole("button", { name: "Add" }).click();
  await draft.getByText("Count 1").waitFor();

  const note = (text: string) => page.locator("#note", { hasText: text }).waitFor();
  const published = (text: string) => page.locator("#published", { hasText: text }).waitFor();
  const confirm = page.locator("#askOk");
  await published("This is a draft.");
  await page.locator("#publish").click();
  await confirm.click();
  await note("Snapshot published.");
  const link = (await page.locator("#visit").getAttribute("href")) ?? "";
  assert.match(link, /^\/spaces\/shared\?token=/);

  const visitor = await context.newPage();
  await visitor.goto(origin + link);
  const snapshot = visitor.frameLocator("#stage iframe");
  await snapshot.getByText("Count 1").waitFor();
  await snapshot.getByRole("button", { name: "Add" }).click();
  await snapshot.getByText("This is a published snapshot, so changes are not saved.").waitFor();

  // The draft moves on, in its data and in its page, and the snapshot stays behind.
  await draft.getByRole("button", { name: "Add" }).click();
  await draft.getByText("Count 2").waitFor();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.locator("#html").fill("<h1>Second</h1><button>Add</button> <output></output><ul></ul>");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await draft.getByRole("heading", { name: "Second" }).waitFor();
  await draft.getByText("Count 2").waitFor();
  await published("without your later changes");
  await visitor.reload();
  await snapshot.getByRole("heading", { name: "First" }).waitFor();
  await snapshot.getByText("Count 1").waitFor();

  await page.locator("#publish").click();
  await confirm.click();
  await note("Snapshot updated.");
  assert.equal(await page.locator("#visit").getAttribute("href"), link, "the link stays the same");
  await visitor.reload();
  await snapshot.getByRole("heading", { name: "Second" }).waitFor();
  await snapshot.getByText("Count 2").waitFor();

  await page.locator("#revoke").click();
  await confirm.click();
  await note("Link revoked.");
  await published("This is a draft.");
  assert.equal((await visitor.reload())?.status(), 404);
  await visitor.getByText("This link no longer works.").waitFor();

  await page.getByRole("link", { name: "← Chat" }).click();
  await page.locator("#rail").getByRole("link", { name: "Counter" }).waitFor();
  clean();
});

test("settings open, search, go back and close with the keyboard alone", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  await composer(page).fill("Half a thought");
  const dialog = page.locator("#zorro-settings");
  const title = (name: string) => page.locator("#zorro-settings-title", { hasText: name }).waitFor();

  await page.keyboard.press("ControlOrMeta+,");
  await title("General");
  const search = dialog.getByRole("searchbox", { name: "Search settings" });
  await search.pressSequentially("keyboard shortcuts");
  await search.press("Enter");
  await title("Keyboard shortcuts");
  await dialog.getByText("Go back, then close").waitFor();

  // Escape clears the search, then goes back, and only then closes.
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  await title("Keyboard shortcuts");
  await page.keyboard.press("Escape");
  await title("General");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#text:focus").waitFor();
  assert.equal(await composer(page).inputValue(), "Half a thought");
  clean();
});

test("the panel shows Zorro's real state, and an inbox that is off says so", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  const avatar = page.locator("#rail .avatar");
  await avatar.focus();
  await page.keyboard.press("Enter");
  const panel = page.locator("#agent-panel");
  await panel.locator("#agent-tab-activity:focus").waitFor();

  await page.keyboard.press("ArrowRight");
  await panel.locator("#agent-schedule").getByText("Nothing is scheduled.").waitFor();
  await panel.getByRole("tab", { name: "Identity" }).click();
  await panel.locator("#agent-identity").getByText("faux/plain", { exact: true }).waitFor();

  await page.keyboard.press("End");
  const inbox = panel.locator("#agent-inbox");
  await inbox.getByRole("alert").getByText("Mail is off.").waitFor();
  await inbox.getByRole("link", { name: "Open Connections" }).waitFor();
  assert.equal(await inbox.getByText("The inbox is empty.").count(), 0, "off is not the same as empty");

  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await page.locator("#rail .avatar:focus").waitFor();
  clean();
});
