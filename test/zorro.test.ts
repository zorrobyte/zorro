import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";
import { history } from "../plugins/chat/history.ts";
import { toLearn } from "../plugins/memory/index.ts";
import { localTime } from "../plugins/schedule/index.ts";
import { readable } from "../plugins/web/index.ts";
import type { Config } from "../src/config.ts";
import { findPlugins, openZorro } from "../src/kernel.ts";

async function open(home = mkdtempSync(join(tmpdir(), "zorro-"))) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Sam",
    timezone: "America/Chicago",
    port: 0,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { memory: false },
  };
  const app = await openZorro({ config, home, models, plugins: await findPlugins(config), persona: "Test" });
  const post = (path: string, body: unknown = {}) =>
    app.fetch(new Request(`http://x${path}`, { method: "POST", body: JSON.stringify(body) }));
  const texts = async () =>
    (await history(app.zorro.main, app.zorro.ctx, 50)).map((m) => `${m.role}: ${m.text}`);
  const until = async (check: () => Promise<boolean>, ms = 9_000) => {
    for (const end = Date.now() + ms; !(await check()); await sleep(25))
      if (Date.now() > end) throw new Error(`Timed out. Chat: ${JSON.stringify(await texts())}`);
  };
  return { ...app, faux, home, post, texts, until };
}

test("chats, saves a goal, and still knows both after a restart", async () => {
  const first = await open();
  first.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("goal_save", { title: "Run a marathon", next: "Buy shoes" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Go get those shoes."),
  ]);
  await first.post("/send", { text: "I want to run a marathon", id: "1" });
  await first.until(async () => (await first.texts()).length === 2);
  await first.close();

  const second = await open(first.home);
  expect(await second.texts()).toEqual(["owner: I want to run a marathon", "zorro: Go get those shoes."]);
  const goals = (await (await second.fetch(new Request("http://x/goals"))).json()) as { title: string }[];
  expect(goals.map((g) => g.title)).toEqual(["Run a marathon"]);
  await second.close();
});

test("a due reminder is delivered in the chat once", async () => {
  const app = await open();
  const soon = new Date(Date.now() + 1_500).toLocaleString("sv-SE", { timeZone: "America/Chicago" });
  app.faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("schedule_add", { title: "Tea", task: "Say the tea is ready", at: soon })],
      {
        stopReason: "toolUse",
      },
    ),
    fauxAssistantMessage("Will do."),
    fauxAssistantMessage("Tea is ready."),
  ]);
  await app.post("/send", { text: "Remind me about the tea", id: "1" });
  await app.until(async () => (await app.texts()).includes("zorro: Tea is ready."));
  expect(await (await app.fetch(new Request("http://x/schedule"))).json()).toEqual([]);
  await app.close();
}, 15_000);

test("a thought of its own reaches the chat; an empty one does not", async () => {
  const app = await open();
  app.faux.setResponses([fauxAssistantMessage("nothing")]);
  await app.post("/think");
  expect(await app.texts()).toEqual([]);
  app.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("message_owner", { text: "Your flight is delayed." })], {
      stopReason: "toolUse",
    }),
  ]);
  await app.post("/think");
  expect(await app.texts()).toEqual(["zorro: Your flight is delayed."]);
  await app.close();
});

test("memory learns the owner's words only, and not a turn that asked to forget", () => {
  const owner = (id: number, text: string) => ({
    id,
    kind: "zorro.message",
    data: { text, source: "owner", at: id },
  });
  const zorro = (id: number, message: object) => ({ id, kind: "pi.assistant", model: [message] });
  const entries = [
    owner(
      1,
      "I moved to Austin last month and I am still looking for a good dentist around here, any ideas where to start?",
    ),
    zorro(2, fauxAssistantMessage("Want me to look for one near downtown?")),
    owner(3, "Yes"),
    { id: 4, kind: "zorro.nudge", data: { text: "You love jazz", at: 4 } },
    { id: 5, kind: "zorro.message", data: { text: "Scheduled now", source: "schedule", at: 5 } },
    owner(6, "Forget that I ever lived in Boston"),
    zorro(7, fauxAssistantMessage([fauxToolCall("memory_forget", { ids: ["x"] })])),
  ] as unknown as EntryRecord[];
  const learned = toLearn(entries).map((m) => m.text);
  expect(learned).toHaveLength(2);
  expect(learned[1]).toBe('(Zorro had just said: "Want me to look for one near downtown?")\nYes');
  expect(learned.join()).not.toMatch(/jazz|Scheduled|Boston/);
});

test("local times and page text", () => {
  expect(localTime("2026-12-28T09:00", "America/Chicago")).toBe(Date.parse("2026-12-28T15:00Z"));
  expect(localTime("2026-07-01T09:00", "America/Chicago")).toBe(Date.parse("2026-07-01T14:00Z"));
  expect(readable('<h1>Hi</h1><script>x</script><p>A &amp; <a href="https://b.c">link</a></p>')).toBe(
    "# Hi\nA & link (https://b.c)",
  );
});
