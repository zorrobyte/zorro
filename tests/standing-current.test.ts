/** The standing pages in a request are the present ones, whatever earlier requests had or an earlier version stored. */
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { type Conversation, section } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Page } from "../plugins/memory/claims.ts";
import memory from "../plugins/memory/index.ts";
import type { ShownFact } from "../plugins/memory/types.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Answer = { pages: Page[]; stored: ShownFact[]; ready: boolean };

const options = { timeout: 20_000 };
const KEY = "standing_memory";
const noted = () => fauxAssistantMessage("Noted.");
const standing = (text: string) => `<${KEY}>\n[MEMORY.md]\n${text}\n</${KEY}>`;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-standing-"));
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
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const current = () => apps.at(-1)!;
  const call = async (path: string, body?: object) => {
    const response = await current().fetch(
      new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
    );
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as Answer;
  };
  return {
    home,
    page: join(home, "MEMORY.md"),
    call,
    /** Starts Zorro on this home, after stopping the one before. */
    async open(plugin: Plugin = memory) {
      await apps.at(-1)?.close();
      const plugins = { chat, memory: plugin };
      const app = await openZorro({ config, home, models, persona: "test", plugins });
      apps.push(app);
      return app.zorro;
    },
    async edit(text: string) {
      const { digest } = (await call("/memory/pages")).pages.find(({ file }) => file === "MEMORY.md")!;
      await call("/memory/pages", { file: "MEMORY.md", digest, text });
    },
    /** Sends a message and returns what the model got, one list of messages per request. */
    async ask(
      text: string,
      { source = "owner", to, replies = [noted] }: Ask = {},
    ): Promise<{ sent: Message[][]; last: Message[] }> {
      const { main, message, ctx } = current().zorro;
      const sent: Message[][] = [];
      faux.setResponses(
        replies.map((reply) => (context: unknown) => {
          sent.push((JSON.parse(JSON.stringify(context)) as { messages: Message[] }).messages);
          return reply();
        }),
      );
      const run = await (await (to ?? main).submit(message(text, source), ctx)).wait(ctx);
      assert.equal(run.status, "done");
      assert.equal(sent.length, replies.length);
      return { sent, last: sent.at(-1)! };
    },
  };
}
type Ask = { source?: string; to?: Conversation; replies?: (() => Reply | Promise<Reply>)[] };

/** Every text of a prompt section in a request, with null where it says that the section was removed. */
const texts = (messages: readonly Message[], key = KEY) =>
  messages.flatMap((message) =>
    message.role === "system" && message.sections?.[key] !== undefined ? [message.sections[key]] : [],
  );

/** Memory as it was when the standing pages were a section, which Pi stores. These are the texts it had. */
const earlier =
  (notes: () => string): Plugin =>
  async (zorro, settings) => {
    const { extension, ...parts } = await memory(zorro, settings);
    const sections = [...(extension?.sections ?? []), section(KEY, notes)];
    return { ...parts, extension: { ...extension, hooks: [], sections } };
  };

/** All that Pi stored of a chat. */
async function stored(chat: Conversation, ctx: Parameters<Conversation["entries"]>[3]) {
  const page = await chat.entries({ order: "ascending" }, 200, undefined, ctx);
  assert.equal(page.next, undefined, "the chat fits on one page");
  return JSON.stringify(page.items);
}

test("a request has the standing pages once, as they are now, and Pi stores none", options, async (t) => {
  const f = fixture(t);
  await f.open();
  assert.deepEqual(texts((await f.ask("Hello.")).last), [], "an empty page is left out");

  await f.edit("- Plans a walk in Wales\n");
  assert.deepEqual(texts((await f.ask("Good morning.")).last), [standing("- Plans a walk in Wales")]);
  // Nothing is looked up for a message that is not the owner's, but the chat is still theirs.
  const mail = await f.ask("The post is here.", { source: "mail" });
  assert.deepEqual(texts(mail.last), [standing("- Plans a walk in Wales")]);

  await f.edit("- Plans a walk in Kent\n");
  const edited = (await f.ask("Good afternoon.")).last;
  assert.deepEqual(texts(edited), [standing("- Plans a walk in Kent")]);
  assert.doesNotMatch(JSON.stringify(edited), /Wales/);

  const { main, ctx } = await f.open();
  const restarted = (await f.ask("Good evening.")).last;
  assert.deepEqual(texts(restarted), [standing("- Plans a walk in Kent")]);
  assert.doesNotMatch(JSON.stringify(restarted), /Wales/);

  await f.edit("");
  const emptied = (await f.ask("Good night.")).last;
  assert.deepEqual(texts(emptied), []);
  assert.doesNotMatch(JSON.stringify(emptied), /Wales|Kent/);

  const kept = await stored(main, ctx);
  assert.match(kept, /Good morning\./);
  assert.doesNotMatch(kept, /Wales|Kent|"standing_memory"/);
});

test("a forgotten fact is gone from the run's next request, and after a restart", options, async (t) => {
  const f = fixture(t);
  await f.open();
  const { stored: facts } = await f.call("/knowledge/add", {
    text: "Ada lives in Lyon.",
    requestId: "request-1",
  });
  await f.edit("- Ada lives in Lyon\n- Likes tea\n");
  const { sent } = await f.ask("Hello.", {
    replies: [
      async () => {
        await f.call("/knowledge/forget", { ids: [facts[0]!.id], confirm: true });
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "biscuits" }), {
          stopReason: "toolUse",
        });
      },
      noted,
    ],
  });
  assert.deepEqual(texts(sent[0]!), [standing("- Ada lives in Lyon\n- Likes tea")]);
  assert.deepEqual(texts(sent[1]!), [standing("- Likes tea")]);
  assert.doesNotMatch(JSON.stringify(sent[1]), /Lyon/);

  await f.open();
  const { last } = await f.ask("Good morning.");
  assert.deepEqual(texts(last), [standing("- Likes tea")]);
  assert.doesNotMatch(JSON.stringify(last), /Lyon/);
});

test("pages that an earlier version stored are not sent again, in any chat", options, async (t) => {
  const f = fixture(t);
  let notes = "- Plans a walk in Wales";
  const before = await f.open(earlier(() => notes));
  const { model, thinkingLevel, instructions } = await before.main.agent(before.ctx);
  const to = await before.conversation("other", { model, thinkingLevel, instructions });
  await f.ask("Hello.");
  await f.ask("Hello.", { to });
  notes = "- Plans a walk in Kent";
  // Pi sends the first text along with the second.
  const both = ["Wales", "Kent"].map((place) => `<${KEY}>\n- Plans a walk in ${place}\n</${KEY}>`);
  assert.deepEqual(texts((await f.ask("Hello again.")).last), both);
  assert.deepEqual(texts((await f.ask("Hello again.", { to })).last), both);

  const zorro = await f.open();
  const other = await zorro.conversation("other");
  assert.equal(other.id, to.id);
  for (const text of ["Good morning.", "Good evening."])
    for (const chat of [zorro.main, other]) {
      const { last } = await f.ask(text, { to: chat });
      assert.deepEqual(texts(last), []);
      assert.doesNotMatch(JSON.stringify(last), /Wales|Kent/);
      assert.match(JSON.stringify(texts(last, "memory")), /You have long-term memory of Owner/, "it stays");
    }

  await f.edit("- Likes tea\n");
  assert.deepEqual(texts((await f.ask("And now?")).last), [standing("- Likes tea")]);
  assert.deepEqual(texts((await f.ask("And now?", { to: other })).last), [], "it is not the owner's chat");
  // Whose chat it is cannot be told, so it counts as someone else's.
  zorro.services.threads = () => Promise.reject(new Error("No threads"));
  const unknown = (await f.ask("Still there?", { to: other })).last;
  assert.deepEqual(texts(unknown), []);
  assert.doesNotMatch(JSON.stringify(unknown), /Wales|Kent|Likes tea/);
});

test("when the pages cannot be read, a request has none rather than old ones", options, async (t) => {
  const f = fixture(t);
  await f.open(earlier(() => "- Plans a trip to Kent"));
  await f.ask("Hello.");

  await f.open();
  await f.call("/knowledge/add", { text: "I walk in Wales every May.", requestId: "request-1" });
  await f.edit("- Likes tea\n");
  assert.deepEqual(texts((await f.ask("Good morning.")).last), [standing("- Likes tea")]);

  // Memory does not follow links.
  const elsewhere = join(f.home, "elsewhere.md");
  writeFileSync(elsewhere, "- Likes mud\n");
  rmSync(f.page);
  symlinkSync(elsewhere, f.page);
  const failed = (await f.ask("When do I walk in Wales?")).last;
  assert.deepEqual(texts(failed), []);
  assert.doesNotMatch(JSON.stringify(failed), /Kent|Likes/);
  assert.match(JSON.stringify(failed), /<memory>\\n- I walk in Wales every May\./, "recall still works");

  rmSync(f.page);
  writeFileSync(f.page, "- Likes coffee\n");
  assert.deepEqual(texts((await f.ask("Better now?")).last), [standing("- Likes coffee")]);

  // A start on which memory does not open at all.
  const { main, ctx } = await f.open(async (zorro, settings) => {
    renameSync(join(f.home, "memory"), join(f.home, "memory-aside"));
    writeFileSync(join(f.home, "memory"), "");
    return memory(zorro, settings);
  });
  assert.equal((await f.call("/memory/status")).ready, false);
  const offline = (await f.ask("Are you there?")).last;
  assert.deepEqual(texts(offline), []);
  assert.doesNotMatch(JSON.stringify(offline), /Kent|Likes/);
  assert.doesNotMatch(await stored(main, ctx), /Likes/);
});
