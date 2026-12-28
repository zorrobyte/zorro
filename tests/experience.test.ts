/** The app as the owner sees it: the real pages in the installed Chrome. browser-fixture.ts says what is isolated. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  backToChat,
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

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("the app opens only with the access key, until the owner signs out", options, async (t) => {
  const { clean, context, openChat, origin, page, signIn } = await fixture(t);
  await signIn("wrong key");
  await page.getByText("Invalid access key").waitFor();
  assert.equal((await context.request.get(`${origin}/threads`)).status(), 401);

  await openChat();
  assert.equal((await context.request.get(`${origin}/threads`)).status(), 200);
  const cookie = (await context.cookies()).find(({ name }) => name === "__Host-zorro");
  assert.deepEqual([cookie?.secure, cookie?.httpOnly], [true, true]);

  await follow(page, "Settings");
  await heading(page, "Settings");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Access key").waitFor();
  assert.equal((await context.request.get(`${origin}/threads`)).status(), 401);
  clean();
});

test("a message is sent, answered, formatted and kept, and Stop ends a reply", options, async (t) => {
  const { clean, openChat, page, requests } = await fixture(t, {
    "shopping list": "Here is **your list**:\n\n- [ ] Milk\n- [ ] Eggs",
    "long story": async (signal) => {
      if (!signal.aborted) await once(signal, "abort");
      return "Once upon a time";
    },
    "Still there": "Yes, still here.",
  });
  await openChat();

  await composer(page).fill("Write a shopping list");
  await composer(page).press("Enter");
  await bubble(page, "owner", "Write a shopping list").waitFor();
  const answer = bubble(page, "zorro", "your list");
  await answer.waitFor();
  assert.equal(await answer.locator("strong").textContent(), "your list");
  assert.equal(await composer(page).inputValue(), "");
  assert.match(requests[0]!, /Write a shopping list/);

  const saved = page.waitForResponse((response) => response.url().endsWith("/messages/check"));
  await answer.getByRole("checkbox", { name: "Eggs" }).check();
  assert.equal((await saved).status(), 200);
  await page.reload();
  await answer.waitFor();
  assert.equal(await answer.getByRole("checkbox", { name: "Eggs" }).isChecked(), true);
  assert.equal(await answer.getByRole("checkbox", { name: "Milk" }).isChecked(), false);

  await send(page, "Tell me a long story");
  await status(page, "Working");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await status(page, "Idle");
  await send(page, "Still there?");
  await bubble(page, "zorro", "Yes, still here.").waitFor();
  assert.equal(await bubble(page, "zorro", "Once upon a time").count(), 0);
  clean();
});

test("attached files reach the model and open from the chat", options, async (t) => {
  const { clean, openChat, page, requests } = await fixture(t, { "these files": "I read both." });
  await openChat();
  const note = "The boat leaves at noon.";
  await page.getByLabel("Files to attach").setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(note) },
    { name: "dot.png", mimeType: "image/png", buffer: PNG },
  ]);
  // The size takes the place of the progress once the server has read the file.
  for (const [name, size] of [
    ["notes.txt", note.length],
    ["dot.png", PNG.length],
  ] as const)
    await page.locator("#media-list li", { hasText: name }).getByText(`${size} B`, { exact: true }).waitFor();

  await send(page, "Look at these files");
  await bubble(page, "zorro", "I read both.").waitFor();
  assert.equal(await page.locator("#media-list li").count(), 0);
  assert.match(requests[0]!, /The boat leaves at noon\./);
  assert.match(requests[0]!, /"type":"image"/);

  const sent = bubble(page, "owner", "Look at these files");
  await sent.getByRole("img", { name: "dot.png" }).waitFor();
  await page.waitForFunction("document.querySelector('.media-shown img').naturalWidth === 1");
  const downloading = page.waitForEvent("download");
  await sent.getByRole("link", { name: "notes.txt" }).click();
  const download = await downloading;
  assert.equal(download.suggestedFilename(), "notes.txt");
  assert.equal(readFileSync(await download.path(), "utf8"), note);

  await page.reload();
  await sent.waitFor();
  assert.equal(await sent.locator("[data-attachment]").count(), 2);
  clean();
});

test("threads work side by side, and can be renamed, searched and linked to", options, async (t) => {
  const finish = Promise.withResolvers<string>();
  const { clean, context, openChat, origin, page, requests } = await fixture(t, {
    "Compare ferries": () => finish.promise,
    "quick question": "Quick answer.",
  });
  await openChat();
  const chats = page.locator("#threads");

  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL(/#thread\/\d+$/);
  await page.getByText("What’s on your mind?").waitFor();
  await send(page, "Compare ferries");
  // A chat is named after its first message.
  await heading(page, "Compare ferries");
  await status(page, "Working");
  const thread = new URL(page.url()).hash;
  const row = chats.locator("li", { has: page.locator(`a[href="${thread}"]`) });

  await chats.getByRole("link", { name: /Main chat/ }).click();
  await heading(page, "Main chat");
  await send(page, "A quick question");
  await bubble(page, "zorro", "Quick answer.").waitFor();
  assert.equal(await bubble(page, "owner", "Compare ferries").count(), 0);
  assert.doesNotMatch(requests.find((request) => request.includes("quick question"))!, /Compare ferries/);
  await row.getByText(/Working…/).waitFor();
  finish.resolve("The morning ferry is cheaper.");
  assert.equal(await row.locator(".badge").textContent(), "1");

  await row.getByRole("link").click();
  await bubble(page, "zorro", "The morning ferry is cheaper.").waitFor();
  assert.equal(await bubble(page, "owner", "A quick question").count(), 0);
  await row.locator(".badge").waitFor({ state: "detached" });

  await row.getByRole("button", { name: "Options for Compare ferries" }).click();
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Island trip");
  await page.getByRole("button", { name: "Save" }).click();
  await heading(page, "Island trip");
  await page.goBack();
  await heading(page, "Main chat");
  await bubble(page, "zorro", "Quick answer.").waitFor();

  await page.getByRole("searchbox", { name: "Search messages" }).fill("morning cheaper");
  const hit = page.locator("#results a");
  await hit.waitFor();
  assert.match((await hit.textContent()) ?? "", /Zorro in Island trip/);
  await hit.click();
  await heading(page, "Island trip");
  await page.locator("#log .found", { hasText: "The morning ferry is cheaper." }).waitFor();

  const second = await context.newPage();
  await second.goto(`${origin}/${thread}`);
  await heading(second, "Island trip");
  await bubble(second, "zorro", "The morning ferry is cheaper.").waitFor();
  clean();
});

test("every page opens from the chat, shows its content and leads back", options, async (t) => {
  const { clean, openChat, origin, page } = await fixture(t);
  await openChat();
  // In the order of the menu. The text only shows once a page's script has run and its own request was answered.
  const pages = [
    ["Desk", "Feed", "Nothing here yet"],
    ["Actions", "Actions", "No approvals waiting"],
    // Only when every source was really read: otherwise it says what could not be checked.
    ["Approvals", "Approvals", "Nothing waits for you."],
    ["Tasks", "Tasks", "Nothing is scheduled."],
    ["Files", "Files", "Nothing here yet."],
    ["Goals", "Goals", "New goal"],
    // Only when memory is open and really holds no facts. memory-browser.test.ts has the rest of this page.
    ["Knowledge", "What Zorro knows about you", "Zorro doesn’t know anything yet."],
    ["Skills", "Skills", "No approved skills yet."],
    ["Workspace", "Workspace", "Nothing here yet."],
    ["Computer", "Computer", "The browser is switched off."],
    ["Connections", "Connections", "restart Zorro."],
    ["Channels", "Channels", "Not connected in Composio"],
    ["Preferences", "Preferences", "How it talks and behaves"],
    ["Settings", "Settings", "Phone alerts"],
  ] as const;
  /** Every part starts in the chat, also after one that failed halfway. */
  const part = (name: string, run: () => Promise<void>) =>
    t.test(name, async () => {
      if (new URL(page.url()).pathname !== "/") await page.goto(origin);
      await composer(page).waitFor();
      await run();
    });

  await part("the menu lists these pages, most of them folded away", async () => {
    const links = await page.locator("#pages a").allTextContents();
    // Feedback has a test of its own.
    assert.deepEqual(
      links.filter((link) => link !== "Feedback"),
      pages.map(([link]) => link),
    );
    assert.equal(await page.locator("#pages").isVisible(), false, "the menu starts closed");
    const menu = await openPages(page);
    await menu.getByRole("link", { name: "Tasks", exact: true }).waitFor();
    const workspace = morePages(page).locator("a", { hasText: "Workspace" });
    assert.equal(await workspace.isVisible(), false);
    await morePages(page).locator("summary").click();
    await workspace.waitFor();
    await morePages(page).locator("summary").click();
    await workspace.waitFor({ state: "hidden" });
    // The focus is inside the menu now, and goes back to the button that opened it.
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await page.locator("#list-options:focus").waitFor();
  });

  for (const [link, title, content] of pages)
    await part(link, async () => {
      await follow(page, link);
      await heading(page, title);
      await page.getByText(content).first().waitFor();
      await backToChat(page);
    });

  await part("Channels, from the desk", async () => {
    await follow(page, "Desk");
    await heading(page, "Feed");
    await follow(page, "Channels");
    await heading(page, "Channels");
    await page.getByRole("switch").first().waitFor();
    await backToChat(page);
  });

  await part("on a phone, from the menu", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const tasks = page.locator("#pages").getByRole("link", { name: "Tasks", exact: true });
    const menu = page.getByRole("button", { name: "Chats and pages" });
    await tasks.waitFor({ state: "hidden" });
    await menu.click();
    await page.locator("#new:focus").waitFor();
    assert.equal(await tasks.isVisible(), false, "the drawer opens with the chats, not with the pages");
    await openPages(page);
    await tasks.click();
    await heading(page, "Tasks");
    await backToChat(page);
    await menu.click();
    await follow(page, "Workspace");
    await heading(page, "Workspace");
  });
  clean();
});

test("the chat counts all approvals, or only local actions without the inbox", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  const entry = (name: string) => page.locator("#pages").getByRole("link", { name, exact: true });
  const line = (text: string, href: string) =>
    page.locator(`#waiting[href="${href}"]`, { hasText: text }).waitFor();
  const decided: unknown[] = [];
  let ids = ["a", "b", "c", "d"];
  await page.route("**/approvals/data", (route) =>
    route.fulfill({
      json: {
        sources: [{ id: "actions", name: "Actions", state: "on", links: [] }],
        items: ids.map((id) => ({
          key: `actions:${id}`,
          source: "actions",
          id,
          title: `Request ${id}`,
          consequence: "Does one thing.",
          origin: "From your request",
          fields: [],
          decisions: [
            { label: "Deny", approves: false, path: "/actions/decide", body: { id, decision: "deny" } },
          ],
          href: `/desk#actions/${id}`,
        })),
      },
    }),
  );
  await page.route("**/actions/decide", async (route) => {
    decided.push(route.request().postDataJSON());
    ids = ids.slice(1);
    await route.fulfill({ json: {} });
  });
  await openChat();
  const menu = await openPages(page);
  await entry("Approvals (4)").waitFor();
  await entry("Actions").waitFor();
  await line("4 requests need your approval", "/approvals");
  const cards = page.locator("#approval-cards details");
  assert.equal(await cards.count(), 3);
  // A click beside the menu closes it, and still does what it is for.
  await cards.first().locator("summary").click();
  await menu.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Deny: Request a", exact: true }).click();
  await openPages(page);
  await entry("Approvals (3)").waitFor();
  await line("3 requests need your approval", "/approvals");
  assert.deepEqual(decided, [{ id: "a", decision: "deny" }]);

  // As if the plugin was switched off after the page was made.
  for (const path of ["**/approvals", "**/approvals/data"])
    await page.route(path, (route) => route.fulfill({ status: 404, body: "Not found" }));
  await page.route("**/actions", (route) =>
    route.fulfill({ json: { actions: [{ id: "p", status: "pending" }] } }),
  );
  await page.reload();
  // It stays open from here on, so a link that is hidden below is hidden in the menu itself.
  await openPages(page);
  await entry("Actions (1)").waitFor();
  await line("1 action needs your approval", "/desk#actions");
  await page.locator("#approvals-page").waitFor({ state: "hidden" });
  assert.equal(await menu.isVisible(), true);
  assert.equal(await page.locator("#approval-cards").isVisible(), false);
  clean();
});

test("goal execution is opt-in and stays paused when a goal reopens on mobile", options, async (t) => {
  const title = "Compare solar bids";
  const step = "List the quotes on file.";
  const instruction = "Make a comparison of the warranties.";
  const result = "The two warranties have the same term.";
  const { clean, context, openChat, origin, page } = await fixture(t, { [instruction]: result });
  await openChat();
  await page.goto(`${origin}/desk#goals`);
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Next step", { exact: true }).fill(step);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: title });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const tasks = async () => {
    const response = await context.request.get(`${origin}/tasks/data`);
    assert.equal(response.status(), 200);
    return (await response.json()).tasks;
  };
  await dialog.getByText("Schedule goal execution", { exact: true }).click();
  const work = dialog.getByLabel("What should Zorro do?");
  const cadence = dialog.getByRole("combobox", { name: "Schedule", exact: true });
  assert.equal(await work.inputValue(), step);
  assert.equal(await cadence.inputValue(), "0 9 * * 1");
  await work.fill(instruction);
  // Pick a month well in the future so only Run now can trigger this task during the test.
  const cron = `0 9 1 ${((new Date().getUTCMonth() + 6) % 12) + 1} *`;
  await cadence.selectOption("custom");
  await dialog.getByLabel("Cron expression").fill(cron);
  assert.deepEqual(await tasks(), []);
  await button("Enable goal execution").click();
  const focused = dialog.locator("h3:focus", { hasText: "Goal execution" });
  await focused.waitFor();
  await button("Run now").click();
  await focused.waitFor();
  await dialog.getByText("Recent execution runs", { exact: true }).click();
  await page.waitForFunction(
    async () => {
      const { tasks } = await (await fetch("/tasks/data")).json();
      return tasks[0]?.runs[0]?.outcome === "done";
    },
    undefined,
    { polling: 200 },
  );
  await button("Refresh runs").click();
  await dialog.getByText(result, { exact: true }).waitFor();
  await button("Pause execution").click();
  await button("Resume execution").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await dialog.getByText("Edit execution settings", { exact: true }).click();
  assert.equal(await work.inputValue(), instruction);
  assert.equal(await dialog.getByLabel("Cron expression").inputValue(), cron);
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await button("Resume execution").click();
  await button("Pause execution").waitFor();
  await button("Complete").click();
  await button("Reopen").click();
  await button("Resume execution").waitFor();
  assert.equal(await button("Run now").count(), 0);
  const saved = await tasks();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].runs.length, 1);
  assert.equal(saved[0].runs[0].outcome, "done");
  assert.equal(saved[0].state, "paused");
  await page.keyboard.press("Escape");
  await page.locator("article button.open:focus", { hasText: title }).waitFor();
  clean();
});

test("desk tabs load, a new goal and file are kept, and old desk links still work", options, async (t) => {
  const { clean, openChat, origin, page } = await fixture(t);
  await openChat();
  await page.goto(`${origin}/desk`);
  // The tabs are in the popup beside the heading, which stays closed until the owner opens it.
  const tabs = page.getByRole("navigation", { name: "Desk" });
  await tabs.waitFor({ state: "hidden" });
  await morePages(page).locator("summary").click();
  await tabs.waitFor();
  const names = await tabs.getByRole("link").allTextContents();
  assert.deepEqual(names, [
    "Feed",
    "Ideas",
    "Goals",
    "Actions",
    "Permissions",
    "Watches",
    "Reflections and skills",
    "Activity",
    "Settings",
  ]);
  const reading = ["Feed", "Ideas", "Goals"];
  for (const name of names) {
    // Every load makes a new place for tools. The desk opens on Feed, so choosing Feed loads the same tab again, and
    // only this place tells the two loads apart.
    const before = await page.locator("#tools > .tools").elementHandle();
    await follow(page, name);
    await heading(page, name);
    // Choosing a tab closes the popup, and the keyboard goes on from the new heading.
    await tabs.waitFor({ state: "hidden" });
    await page.locator("h1:focus", { hasText: name }).waitFor();
    // Read all at once when a later load is complete, since the desk can load a tab again at any time.
    const loaded = await page.waitForFunction((before) => {
      const section = document.querySelector("section");
      if (before?.isConnected || section?.getAttribute("aria-busy") !== "false") return;
      return {
        current: [...document.querySelectorAll("#tabs a[aria-current=page]")].map((a) => a.textContent),
        heading: document.querySelector("h1")?.textContent,
        status: document.querySelector("#status")?.textContent,
        filled: [...section.children].some((child) => child.getBoundingClientRect().height > 0),
        width: document.querySelector("body > main")?.getBoundingClientRect().width,
      };
    }, before);
    assert.deepEqual(
      await loaded.jsonValue(),
      { current: [name], heading: name, status: "", filled: true, width: reading.includes(name) ? 600 : 800 },
      name,
    );
  }
  // Preferences still links to this tab by its old name.
  await page.goto(`${origin}/desk#memory`);
  await heading(page, "Reflections and skills");

  await follow(page, "Goals");
  await heading(page, "Goals");
  await page.getByLabel("Title", { exact: true }).fill("Learn to sail");
  await page.getByRole("button", { name: "Save" }).click();
  const goal = page.locator("article h2", { hasText: "Learn to sail" });
  await goal.waitFor();
  await page.reload();
  await goal.waitFor();

  await page.goto(`${origin}/files`);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.locator("#name").fill("Packing list");
  await page.getByRole("textbox", { name: "Content" }).fill("- Rope\n- Life jacket");
  const preview = page.waitForResponse((response) => response.url().includes("/library/view?"));
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Saved.").waitFor();
  assert.match(await (await preview).text(), /<li[^>]*>Life jacket/);

  // The library was a tab of the desk before it became the Files page.
  await page.goto(`${origin}/desk#library`);
  await page.waitForURL(`${origin}/files`);
  await heading(page, "Files");
  await page.locator("#list").getByRole("button", { name: "Packing list" }).click();
  await page.locator("#detail h2", { hasText: "Packing list" }).waitFor();
  await page.locator("#meta", { hasText: "Markdown" }).waitFor();
  clean();
});

test("preferences change how Zorro answers, are kept, and go back to the defaults", options, async (t) => {
  const { app, asked, clean, openChat, page } = await fixture(t, { "Good morning": "Morning has broken." });
  const instructions = async () => (await app.zorro.main.agent(app.zorro.ctx)).instructions ?? "";
  const name = page.getByLabel("Name", { exact: true });
  const persona = page.getByLabel("Persona", { exact: true });
  const model = page.getByLabel("Model", { exact: true });
  const thinking = page.getByLabel("Thinking", { exact: true });
  const save = page.getByRole("button", { name: "Save", exact: true });
  const reset = page.getByRole("button", { name: "Use defaults" });
  await openChat();
  await follow(page, "Preferences");
  await page.waitForURL(/\/preferences$/);
  await save.waitFor();
  assert.deepEqual(
    [
      await name.inputValue(),
      await persona.inputValue(),
      await model.inputValue(),
      await thinking.inputValue(),
    ],
    ["Zorro", "test", "faux/plain", "off"],
  );
  assert.equal(await save.isDisabled(), true, "there is nothing to save yet");
  assert.equal(await reset.isVisible(), false);

  await name.fill("Nova");
  await persona.fill("Speak in rhyme.");
  await model.selectOption("faux/thinker");
  await thinking.selectOption("high");
  await save.click();
  await page.getByText("Saved.", { exact: true }).waitFor();
  assert.match(await instructions(), /Your name is Nova\..*Speak in rhyme\.$/s);

  await page.reload();
  // It shows together with the saved values.
  await reset.waitFor();
  assert.deepEqual(
    [
      await name.inputValue(),
      await persona.inputValue(),
      await model.inputValue(),
      await thinking.inputValue(),
    ],
    ["Nova", "Speak in rhyme.", "faux/thinker", "high"],
  );
  await backToChat(page);
  await send(page, "Good morning");
  await bubble(page, "zorro", "Morning has broken.").waitFor();
  assert.equal(asked.at(-1), "thinker");

  await follow(page, "Preferences");
  await reset.waitFor();
  page.once("dialog", (dialog) => void dialog.accept());
  await reset.click();
  await page.getByText("Back to the defaults.", { exact: true }).waitFor();
  assert.deepEqual([await name.inputValue(), await model.inputValue()], ["Zorro", "faux/plain"]);
  assert.equal(await reset.isVisible(), false);
  assert.equal(await instructions(), "test");
  clean();
});

test("feedback keeps ratings, commitments, mutes and limits", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  // The menu leaves out pages that nothing serves, so without this the reason would be a missing link.
  const served = await app.fetch(new Request("http://localhost/feedback", { method: "HEAD" }));
  assert.equal(served.status, 200, "the proactive plugin serves /feedback");
  await openChat();
  const queued = await app.zorro.services.initiative?.enqueue({
    id: "test:library-books",
    title: "Library books are due",
    detail: "Two books go back on Friday.",
    source: "library desk",
    requested: true,
  });
  assert.equal(queued, true);
  await bubble(page, "zorro", "Library books are due").waitFor();
  await follow(page, "Feedback");
  await page.waitForURL(/\/feedback$/);
  await heading(page, "Feedback");
  const saved = page.getByText("Saved.", { exact: true });

  const nudge = page.locator("#nudges > li", { hasText: "Library books are due" });
  await nudge.getByText("Why did I get this?").click();
  await nudge.getByText(/You asked for this kind of notice/).waitFor();
  await nudge.getByRole("button", { name: "Useful", exact: true }).click();
  const rated = nudge.locator('button[aria-pressed="true"]', { hasText: /^Useful$/ });
  await rated.waitFor();

  await page.getByText("Add a commitment").click();
  await page.getByLabel("What is it?").fill("Return the ladder");
  await page.getByLabel("Who with? (optional)").fill("Ada");
  await page.getByLabel("What shows it?").fill("I will bring the ladder back.");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const commitment = page.locator("#commitments > li", { hasText: "Return the ladder" });
  await commitment.getByText(/With Ada/).waitFor();
  await commitment.getByText("Evidence", { exact: true }).click();
  await commitment.getByText("I will bring the ladder back.").waitFor();

  const watches = page.locator("#categories > li", { hasText: "Page watches" });
  await watches.getByRole("button", { name: "Mute", exact: true }).click();
  await watches.getByRole("button", { name: "Unmute" }).waitFor();

  await page.reload();
  await rated.waitFor();
  await commitment.waitFor();
  await watches.getByRole("button", { name: "Unmute" }).waitFor();

  await page.getByLabel("Messages a day", { exact: true }).fill("3");
  await page.getByRole("button", { name: "Save limits" }).click();
  await saved.waitFor();
  await page.getByText(/of 3 messages/).waitFor();
  await commitment.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByText("No open commitments.").waitFor();

  await page.reload();
  await page.getByText(/of 3 messages/).waitFor();
  assert.equal(await page.getByLabel("Messages a day", { exact: true }).inputValue(), "3");
  await page.getByText("Closed commitments").click();
  await page.locator("#closed > li", { hasText: "Return the ladder" }).waitFor();
  await backToChat(page);
  clean();
});
