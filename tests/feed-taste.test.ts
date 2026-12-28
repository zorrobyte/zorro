/** What reviews learn about the owner's taste, and the way from an entry to a talk about it in the real chat. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { contentText, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { type Item, itemId } from "../plugins/intelligence/evidence.ts";
import intelligence from "../plugins/intelligence/index.ts";
import { type FeedEntry, type IdeaEntry, opinions, Stream } from "../plugins/intelligence/stream.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { fixture as browserFixture, bubble, composer, heading, options } from "./browser-fixture.ts";
import { FEED, PHONE, seedInsights, usable, watch } from "./fixtures/ui-smoke.ts";

type Opinion = { kind: string; title: string; category?: string; owner: string };
type Input = { opinions?: Opinion[]; evidence: { ref: string; text: string }[] };

const DAY = 24 * 60;
const quote = "sorting open tickets";
const update = (title: string) => ({ kind: "feed", title, text: `News about ${title}.` });
const idea = {
  kind: "idea",
  title: "Prepare the ticket review",
  text: "Idea: have the open tickets sorted before each review.",
  category: "productivity",
  includes: ["A sorted list"],
  how: "Zorro would draft the list.",
};

function fixture(t: TestContext) {
  let now = Date.parse("2027-01-02T02:59Z");
  t.mock.method(Date, "now", () => now);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-taste-"));
  let app: Awaited<ReturnType<typeof openZorro>>;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const settle = async () => {
    for (let i = 0; app.zorro.harness.wake().active && i < 150; i++) await setTimeout(10);
    assert.equal(app.zorro.harness.wake().active, false);
  };
  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins: { chat, intelligence } });
    await settle();
  };
  return {
    open,
    reopen: async () => {
      await app.close();
      await open();
    },
    async list<T extends FeedEntry | IdeaEntry>(tab: "feed" | "ideas") {
      const response = await app.fetch(new Request(`http://localhost/intelligence/stream?tab=${tab}`));
      assert.equal(response.status, 200);
      return ((await response.json()) as { items: T[] }).items;
    },
    async post(path: string, body: unknown, status = 200) {
      const response = await app.fetch(
        new Request(`http://localhost/intelligence/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      assert.equal(response.status, status, path);
      return response.json();
    },
    marks: async () => (await app.zorro.harness.snapshot(Stream, app.zorro.ctx))?.marks ?? {},
    /** The owner writes something, and the next nightly review proposes these entries. Returns its opinions. */
    async review(entries: object[], minutes = DAY) {
      const { main, ctx, message } = app.zorro;
      const text = `Today ${quote} worked.`;
      const said = [{ role: "user" as const, content: text, timestamp: now }];
      await main.submit({ type: "write", entry: { ...message(text, "owner").entry!, model: said } }, ctx);
      let input: Input | undefined;
      faux.setResponses([
        (context) => {
          input = JSON.parse(contentText(context.messages.at(-1)!.content)) as Input;
          const { ref } = input.evidence.findLast((source) => source.text.includes(quote))!;
          return fauxAssistantMessage(
            JSON.stringify(entries.map((entry) => ({ ...entry, sources: [{ ref, quote }] }))),
          );
        },
        fauxAssistantMessage(JSON.stringify(entries.map((_, index) => index))),
      ]);
      now += minutes * 60_000;
      app.zorro.harness.resume();
      await settle();
      assert.ok(input, "a review ran");
      return input.opinions?.toSorted((a, b) => a.title.localeCompare(b.title));
    },
  };
}

test("reviews learn from what the owner said about entries and talks, and not from what they saw", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([update("Boats"), update("Gardens"), update("Trains"), idea], 1);
  const ids = new Map(
    [...(await f.list("feed")), ...(await f.list("ideas"))].map(({ id, title }) => [title, id]),
  );
  assert.equal(ids.size, 4);
  const say = (path: string, title: string, body: object) => f.post(path, { id: ids.get(title), ...body });

  for (const tab of ["feed", "ideas"]) await f.post("seen", { tab, through: Date.now() });
  assert.ok((await f.list("feed")).every(({ unread, discussed }) => !unread && !discussed));
  assert.equal(await f.review([]), undefined, "having seen an entry is no opinion");

  assert.deepEqual(await say("discuss", "Boats", { discussed: true }), {
    id: ids.get("Boats"),
    discussed: true,
  });
  await say("discuss", "Gardens", { discussed: true });
  await say("heart", "Gardens", { hearted: true });
  await say("discuss", idea.title, { discussed: true });
  await say("dismiss", idea.title, { dismissed: true });
  await f.reopen();
  const boats = (await f.list("feed")).find(({ title }) => title === "Boats");
  assert.deepEqual([boats?.discussed, boats?.hearted], [true, false]);
  // Only when it was said is kept, and nothing of the talk itself.
  assert.deepEqual(Object.keys((await f.marks())[ids.get("Boats")!]!), ["discussedAt"]);
  assert.deepEqual(await f.review([]), [
    { kind: "feed", title: "Boats", owner: "worth discussing" },
    { kind: "feed", title: "Gardens", owner: "liked" },
    { kind: "idea", title: idea.title, category: "productivity", owner: "dismissed" },
  ]);

  await say("discuss", "Boats", { discussed: false });
  assert.equal(ids.get("Boats")! in (await f.marks()), false);
  assert.deepEqual(
    (await f.review([]))?.map(({ title }) => title),
    ["Gardens", idea.title],
  );
  await say("discuss", "Trains", { discussed: true });
  await say("remove", "Trains", {});
  assert.deepEqual(await f.marks(), {}, "all of them rest on the same message");
});

test("an opinion on a talk needs a known entry and a clear answer", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const id = "a".repeat(24);
  await f.post("discuss", { id, discussed: true }, 404);
  await f.post("discuss", { id, discussed: "yes" }, 400);
  await f.post("discuss", { id }, 400);
  await f.post("discuss", { id: "__proto__", discussed: true }, 400);
  assert.deepEqual(await f.marks(), {});
});

test("the newest opinions count, whichever kind they are, and marks from before stay valid", () => {
  const source = { kind: "chat", id: "1", speaker: "owner", quote: "a" } as const;
  const item = (kind: Item["kind"], title: string): Item => ({
    kind,
    title,
    text: "Text",
    id: itemId({ kind, title }),
    at: 1,
    source,
    sources: [source],
  });
  const liked = item("feed", "Liked");
  const talked = item("feed", "Talked");
  const goal = item("briefing", "Goal");
  const items = Object.fromEntries([liked, talked, goal].map((entry) => [entry.id, entry]));
  const said = opinions(items, {
    [liked.id]: { heartedAt: 5 },
    [talked.id]: { discussedAt: 9 },
    [goal.id]: { discussedAt: 10 },
    ["b".repeat(24)]: { discussedAt: 11 },
  });
  assert.deepEqual(said, [
    { kind: "feed", title: "Talked", owner: "worth discussing" },
    { kind: "feed", title: "Liked", owner: "liked" },
  ]);
});

test("an entry goes to the chat unsent, and only the owner's word is an opinion", options, async (t) => {
  const question = "Is there still a boat at eight?";
  const browser = await browserFixture(t, { [question]: "The first one leaves at nine." });
  const { app, clean, openChat, origin, page } = browser;
  const { failures, writes } = watch(browser);
  const marks = async () => (await app.zorro.harness.snapshot(Stream, app.zorro.ctx))?.marks ?? {};
  await seedInsights(app);
  await openChat();
  await page.goto(`${origin}/desk#feed`);
  await heading(page, "Feed");
  const entry = page.locator("article", { hasText: FEED });
  await entry.getByText("Why you see this: You asked about the ferry.").waitFor();
  const worth = entry.getByRole("button", { name: "Worth discussing" });
  assert.equal(await worth.count(), 0);

  await entry.getByRole("button", { name: "Discuss in chat" }).click();
  await page.waitForURL(`${origin}/`);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("#text")?.value);
  assert.match(
    await composer(page).inputValue(),
    /^Let's talk about "[^"]+":\n\n> The first boat now leaves/,
  );
  assert.equal(await page.locator("#log [data-message]").count(), 0);
  assert.equal(writes.includes("/send"), false, "opening the chat sends nothing");

  await composer(page).pressSequentially(question);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await bubble(page, "zorro", "The first one leaves at nine.").waitFor();
  assert.equal(await bubble(page, "owner", question).count(), 1);
  assert.equal(writes.filter((path) => path === "/send").length, 1);
  assert.deepEqual(await marks(), {}, "a sent message is no opinion on the entry");

  await page.setViewportSize(PHONE);
  await page.goto(`${origin}/desk#feed`);
  await worth.waitFor();
  await usable(page);
  await worth.click();
  await entry.getByText("Later reviews take this into account.").waitFor();
  assert.equal(await worth.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    Object.values(await marks()).map((mark) => Object.keys(mark)),
    [["discussedAt"]],
  );
  assert.deepEqual(failures, []);
  clean();
});
