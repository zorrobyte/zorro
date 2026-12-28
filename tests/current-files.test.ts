/** The lists of files and Spaces in a request show only what is there now, whatever earlier requests said. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
import { section } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import library from "../plugins/library/index.ts";
import spaces from "../plugins/spaces/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Saved = { item: { id: string } };

const options = { timeout: 30_000 };
const current = { chat, library, spaces };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-current-files-"));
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
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    /** Starts Zorro, after stopping the one that ran before. */
    async open(plugins: Record<string, Plugin> = current) {
      await app?.close();
      app = await openZorro({ config, home, models, persona: "test", plugins });
      return app;
    },
    /** The owner says this. Returns the messages of the last request that the model got for it. */
    async ask(running: App, thread: string, text: string, ...replies: Reply[]): Promise<Message[]> {
      const requests: Message[][] = [];
      faux.setResponses(
        [...replies, fauxAssistantMessage("Noted.")].map((reply) => (context: unknown) => {
          // A copy, since the request belongs to the harness.
          requests.push(JSON.parse(JSON.stringify((context as { messages: Message[] }).messages)));
          return reply;
        }),
      );
      await call(running, "/send", { thread, text });
      const { main, services, ctx } = running.zorro;
      const conversation = (await services.threads!()).find(
        ({ id }) => id === (thread === "main" ? main.id : Number(thread)),
      )!;
      await conversation.waitForIdle(ctx);
      assert.equal(requests.length, replies.length + 1, "each reply was asked for once");
      return requests.at(-1)!;
    },
  };
}

async function call<T = unknown>(app: App, path: string, body: object): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}
const saveFile = async (app: App, title: string) =>
  (await call<Saved>(app, "/library/save", { title, type: "markdown", content: "Some words." })).item.id;
const saveSpace = async (app: App, title: string, icon: string) =>
  (await call<Saved>(app, "/spaces/save", { title, icon, html: "<p>Hello</p>" })).item.id;

/** Every copy of a prompt section in a request, removals included. */
const copies = (request: Message[], key: string) =>
  request.flatMap((message) =>
    message.role === "system" && message.sections && key in message.sections ? [message.sections[key]] : [],
  );
/** The one copy that a request has of a section. */
function only(request: Message[], key: string): string {
  const found = copies(request, key);
  assert.equal(found.length, 1, `copies of ${key}: ${JSON.stringify(found)}`);
  assert.ok(typeof found[0] === "string");
  return found[0];
}
/** What the owner, the model and tools said. */
const said = (request: Message[]) =>
  request.flatMap((message) => (message.role === "system" ? [] : [[message.role, message.content]]));

test(
  "old names and details are in no later request of any chat, also after a restart",
  options,
  async (t) => {
    const { open, ask } = fixture(t);
    let app = await open();
    const side = (await call<{ id: string }>(app, "/threads", {})).id;
    const earlier = new Map<string, ReturnType<typeof said>>();
    /** Asks in each chat, and checks what each request shows and leaves out. */
    const look = async (shown: { library: RegExp; spaces: RegExp }, gone?: RegExp) => {
      for (const thread of ["main", side]) {
        const request = await ask(app, thread, "What is there?");
        assert.match(only(request, "library"), shown.library);
        assert.match(only(request, "spaces"), shown.spaces);
        if (gone) assert.doesNotMatch(JSON.stringify(request), gone);
        assert.match(only(request, "library_guide"), /library_save.*library_create/);
        assert.match(only(request, "spaces_guide"), /space_save/);
        const before = earlier.get(thread) ?? [];
        const now = said(request);
        assert.deepEqual(now.slice(0, before.length), before, "what was said stays as it was");
        assert.equal(now.at(-1)![0], "user");
        earlier.set(thread, now);
      }
    };

    const file = await saveFile(app, "Falcon budget");
    const space = await saveSpace(app, "Kestrel tracker", "🦅");
    const kept = [await saveFile(app, "Garden plan"), await saveSpace(app, "Water log", "💧")];
    const both = { library: /Garden plan/, spaces: /💧 "Water log"/ };
    await look({
      library: new RegExp(`- ${file}: "Falcon budget" \\(markdown\\)`),
      spaces: new RegExp(`- ${space}: 🦅 "Kestrel tracker"`),
    });
    await look(both);

    await call(app, "/library/rename", { id: file, title: "Osprey budget" });
    await call(app, "/spaces/update", { id: space, title: "Heron tracker", icon: "🦉" });
    const renamed = {
      library: new RegExp(`- ${file}: "Osprey budget" \\(markdown\\)`),
      spaces: new RegExp(`- ${space}: 🦉 "Heron tracker"`),
    };
    const oldNames = /Falcon|Kestrel|🦅/;
    await look(renamed, oldNames);
    app = await open();
    await look(renamed, oldNames);

    const anyTrace = new RegExp(`Falcon|Kestrel|🦅|Osprey|Heron|🦉|${file}|${space}`);
    await call(app, "/library/delete", { id: file });
    await call(app, "/spaces/delete", { id: space });
    await look(both, anyTrace);
    app = await open();
    await look(both, anyTrace);

    await call(app, "/library/restore", { id: file });
    await call(app, "/spaces/recover", { id: space });
    await look(renamed, oldNames);

    await call(app, "/library/delete", { id: file });
    await call(app, "/spaces/delete", { id: space });
    await call(app, "/library/purge", { id: file });
    await call(app, "/spaces/purge", { id: space });
    await look(both, anyTrace);
    app = await open();
    await look(both, anyTrace);

    // Removing the last ones leaves an empty list, not the one from before.
    await call(app, "/library/delete", { id: kept[0] });
    await call(app, "/spaces/delete", { id: kept[1] });
    await look({ library: /\(empty\)/, spaces: /\(none\)/ }, /Garden plan|Water log/);
  },
);

test("a change by a tool shows in the same turn and leaves what was said alone", options, async (t) => {
  const { open, ask } = fixture(t);
  const app = await open();
  const id = await saveFile(app, "Falcon budget");
  const space = await saveSpace(app, "Kestrel tracker", "🦅");
  const use = (name: string, input: Record<string, string>) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  const request = await ask(
    app,
    "main",
    "Delete the Falcon budget and call the Kestrel tracker Heron.",
    use("library_delete", { id }),
    use("space_update", { id: space, title: "Heron" }),
  );
  assert.doesNotMatch(only(request, "library"), /Falcon/);
  assert.match(only(request, "spaces"), /🦅 "Heron"/);
  assert.doesNotMatch(only(request, "spaces"), /Kestrel/);

  const spoken = said(request);
  assert.deepEqual(
    spoken.map(([role]) => role),
    ["user", "assistant", "toolResult", "assistant", "toolResult"],
  );
  assert.match(JSON.stringify(spoken[0]), /Delete the Falcon budget and call the Kestrel tracker Heron\./);
  assert.match(JSON.stringify(spoken[2]), /Moved .*Falcon budget.* to the trash/);
});

test("lists that an earlier version stored are not sent again", options, async (t) => {
  const { open, ask } = fixture(t);
  let title = "Falcon";
  /** The plugin as it was: its list is a section, which Pi stores. */
  const stored =
    (plugin: Plugin, key: string): Plugin =>
    async (zorro, settings) => {
      const { extension, ...parts } = await plugin(zorro, settings);
      const sections = [section(key, () => `Most recent:\n- 0123456789ab: "${title}"`)];
      return { ...parts, extension: { ...extension, hooks: [], sections } };
    };
  let app = await open({ chat, library: stored(library, "library"), spaces: stored(spaces, "spaces") });
  await ask(app, "main", "Hello.");
  title = "Kestrel";
  const before = await ask(app, "main", "Hello again.");
  // The premise: Pi sends the first list along with the second.
  for (const key of ["library", "spaces"]) assert.equal(copies(before, key).length, 2);
  assert.match(JSON.stringify(before), /Falcon.*Kestrel/);

  app = await open();
  await saveFile(app, "Garden plan");
  for (const text of ["Good morning.", "Good evening."]) {
    const request = await ask(app, "main", text);
    assert.doesNotMatch(JSON.stringify(request), /Falcon|Kestrel|- 0123456789ab:/);
    assert.match(only(request, "library"), /Garden plan/);
    assert.match(only(request, "spaces"), /\(none\)/);
    only(request, "chat_format");
    const spoken = said(before);
    assert.deepEqual(said(request).slice(0, spoken.length), spoken);
  }
});

test(
  "long lists are cut and say how to see the rest, and each plugin brings only its own",
  options,
  async (t) => {
    const { open, ask } = fixture(t);
    let app = await open();
    for (let n = 1; n <= 16; n++) await saveFile(app, `Paper ${n}`);
    for (let n = 1; n <= 11; n++) await saveSpace(app, `Board ${n}`, "📋");
    const request = await ask(app, "main", "What is there?");
    const files = only(request, "library");
    assert.equal(files.match(/"Paper \d+"/g)?.length, 15);
    assert.match(files, /\(1 more: library_list\)/);
    const boards = only(request, "spaces");
    assert.equal(boards.match(/"Board \d+"/g)?.length, 10);
    assert.match(boards, /\(1 more: space_list\)/);

    app = await open({ chat, library });
    const alone = await ask(app, "main", "And now?");
    assert.match(only(alone, "library"), /Paper/);
    // Nothing takes the list out here, so this also shows that it was never stored.
    assert.deepEqual(copies(alone, "spaces"), []);
    assert.doesNotMatch(JSON.stringify(alone), /Board \d/);
  },
);
