/** Private sections that an earlier version stored are not sent any more once their plugin is off. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { type Conversation, defineTool, type Extension, section } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { liveSection } from "../src/live-section.ts";
import { type Plugin, say } from "../src/plugin.ts";

const options = { timeout: 30_000 };
const KEYS = [
  "standing_memory",
  "commitments",
  "goals",
  "library",
  "spaces",
  "schedule",
  "computer",
  "intelligence",
];
const PERSONA = "Be kind to the cat.";
const RULE = "Take off your shoes.";

const block = (key: string, text: string) => `<${key}>\n${text}\n</${key}>`;
const tool = (name: string) =>
  defineTool({
    name,
    description: `Use ${name}`,
    parameters: obj({}),
    replay: "safe",
    execute: async () => say("Done."),
  });

/** A plugin that stays on, with instructions and a tool that have nothing to do with the private texts. */
const house: Plugin = () => ({
  extension: { sections: [section("house", () => RULE)], tools: [tool("lamp")] },
});
/** Every private text as a section that Pi stores, as earlier versions had them, and a tool that goes with them. */
const earlier =
  (when: string): Plugin =>
  () => ({
    extension: {
      sections: KEYS.map((key) => section(key, () => `${when} ${key}`)),
      tools: [tool("former")],
    },
  });

/** Every value the system messages of a request have for a section, null for a removal included. */
const values = (request: readonly Message[], key: string) =>
  request.flatMap((message) => {
    const value = message.role === "system" ? message.sections?.[key] : undefined;
    return value === undefined ? [] : [value];
  });
const system = (request: readonly Message[]) =>
  JSON.stringify(request.filter(({ role }) => role === "system"));
const spoken = (request: readonly Message[]) => request.filter(({ role }) => role !== "system");
const toolNames = (request: readonly Message[]) => getCurrentTools(request).map(({ name }) => name);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-disabled-context-"));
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
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    /** Starts Zorro on this home, after stopping the one before. */
    async open(plugins: Record<string, Plugin>) {
      await app?.close();
      app = undefined;
      app = await openZorro({ config, home, models, persona: PERSONA, plugins });
      return app.zorro;
    },
    /** Sends a message and gives the messages of the one request it took. */
    async ask(text: string, to?: Conversation): Promise<Message[]> {
      const { main, message, ctx } = app!.zorro;
      const requests: Message[][] = [];
      faux.setResponses([
        ({ messages }: { messages: Message[] }) => {
          requests.push(structuredClone(messages));
          return fauxAssistantMessage("Fine.");
        },
      ]);
      const submission = await (to ?? main).submit(message(text, "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      assert.equal(requests.length, 1);
      return requests[0]!;
    },
  };
}

test("once the plugin is off, no chat sends its stored texts, and all else stays", options, async (t) => {
  const f = fixture(t);
  const before = await f.open({ house, old: earlier("Ancient") });
  const { model, thinkingLevel, instructions } = await before.main.agent(before.ctx);
  const side = await before.conversation("side", { model, thinkingLevel, instructions });
  // The owner may write such a tag themselves. That is theirs, and stays.
  const own = `Mine: ${block("goals", "sail")}`;
  await f.ask(own);
  await f.ask(own, side);

  const again = await f.open({ house, old: earlier("Former") });
  const old = [await f.ask("Still there?"), await f.ask("Still there?", await again.conversation("side"))];
  for (const request of old) {
    // Pi sends a replaced text again, and would do so after a removal too.
    for (const key of KEYS)
      assert.deepEqual(values(request, key), [block(key, `Ancient ${key}`), block(key, `Former ${key}`)]);
    assert.deepEqual(toolNames(request), ["lamp", "former"]);
  }

  const zorro = await f.open({ house });
  const chats = [zorro.main, await zorro.conversation("side")];
  for (const text of ["And now?", "And the next time?"])
    for (const [at, chat] of chats.entries()) {
      const request = await f.ask(text, chat);
      for (const key of KEYS) assert.deepEqual(values(request, key), [], key);
      assert.doesNotMatch(system(request), /Ancient|Former/);
      assert.deepEqual(values(request, "house"), [block("house", RULE)]);
      assert.equal(system(request).split(PERSONA).length, 2, "the persona is there once");
      assert.deepEqual(toolNames(request), ["lamp"]);
      assert.deepEqual(spoken(request).slice(0, spoken(old[at]!).length), spoken(old[at]!));
      assert.ok(JSON.stringify(spoken(request)).includes(JSON.stringify(own).slice(1, -1)));
    }
  // Only requests are cleaned. The chat itself is as it was, so it is the hook that keeps the texts out.
  assert.match(system((await zorro.main.context(zorro.ctx)).messages), /Ancient goals/);
});

test("a key that is in use keeps its text, and plugins keep their order", options, async (t) => {
  const f = fixture(t);
  await f.open({ house, old: earlier("Ancient") });
  await f.ask("Hello");

  const live: Plugin = (zorro) => ({
    extension: { hooks: [liveSection(zorro, "library", () => "Current files")] },
  });
  const stored: Plugin = () => ({
    extension: { sections: [section("goals", () => "Current goals")] },
  });
  const zorro = await f.open({ live, house, stored });
  const names = (await zorro.main.agent(zorro.ctx)).extensions.map(({ name }) => name);
  assert.deepEqual(names, ["zorro.disabled-context", "live", "house", "stored"]);

  for (const text of ["And now?", "And the next time?"]) {
    const request = await f.ask(text);
    assert.deepEqual(values(request, "library"), [block("library", "Current files")]);
    // What Pi sends of a section it still has is up to Pi.
    assert.deepEqual(values(request, "goals"), [
      block("goals", "Ancient goals"),
      block("goals", "Current goals"),
    ]);
    for (const key of KEYS)
      if (key !== "library" && key !== "goals") assert.deepEqual(values(request, key), [], key);
    assert.deepEqual(values(request, "house"), [block("house", RULE)]);
  }
});

test("a private extension keeps its own section under such a key", options, async (t) => {
  const f = fixture(t);
  const worker: Extension = {
    name: "worker",
    sections: [section("computer", () => "The worker's page")],
  };
  const zorro = await f.open({ house, computer: () => ({ privateExtension: worker }) });
  const { model, thinkingLevel } = await zorro.main.agent(zorro.ctx);
  const page = [block("computer", "The worker's page")];

  const alone = await zorro.conversation("alone", { model, thinkingLevel, extensions: [worker] });
  const own = await f.ask("Look", alone);
  assert.deepEqual(values(own, "computer"), page);
  assert.deepEqual(values(own, "house"), []);

  // This one has the shared extensions as well, and so the hook.
  const both = await zorro.conversation("both", { model, thinkingLevel, extensions: { add: [worker] } });
  const joined = await f.ask("Look", both);
  assert.deepEqual(values(joined, "computer"), page);
  assert.deepEqual(values(joined, "house"), [block("house", RULE)]);

  assert.deepEqual(values(await f.ask("Look"), "computer"), [], "the main chat never had it");
});
