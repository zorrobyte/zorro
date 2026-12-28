/** Where the outcome of a render is told: in the chat that asked, main or side, and never in a deleted one. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { createCanvas } from "@napi-rs/canvas";
import chat from "../plugins/chat/index.ts";
import { Threads } from "../plugins/chat/threads.ts";
import library from "../plugins/library/index.ts";
import render from "../plugins/render/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Job = {
  id: string;
  kind: string;
  params: { out: string; width: number; height: number };
  status: string;
  outputs: { file?: string };
};

const TOKEN_ENV = "ZORRO_SIDE_RENDER_TEST_TOKEN";
const TOKEN = "test-token";
const TIMEOUT = { timeout: 20_000 };
const FINISHED = /"Fox" \(render [\w-]+\) is finished and in the library with id/;

/** The image service, as far as making one image needs it. A job is queued until a test finishes it. */
async function fakeFriday(t: TestContext) {
  const jobs: Job[] = [];
  const send = (response: ServerResponse, body: unknown, status = 200) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/health") return send(response, { ok: true });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(response, {}, 401);
    if (request.method === "POST") {
      const { kind, params } = JSON.parse(Buffer.concat(chunks).toString());
      const job: Job = { id: crypto.randomUUID(), kind, params, status: "queued", outputs: {} };
      jobs.push(job);
      return send(response, { job }, 202);
    }
    const id = /^\/v1\/jobs\/([\w-]+)$/.exec(request.url ?? "")?.[1];
    if (!id) return send(response, { jobs });
    const job = jobs.find((item) => item.id === id);
    return job ? send(response, { job }) : send(response, {}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    jobs,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    finish() {
      assert.equal(jobs.length, 1);
      const [job] = jobs;
      const { out, width, height } = job!.params;
      writeFileSync(out, createCanvas(width, height).toBuffer("image/png"));
      Object.assign(job!, { status: "done", outputs: { file: out } });
    },
  };
}

async function fixture(t: TestContext) {
  process.env[TOKEN_ENV] = TOKEN;
  const friday = await fakeFriday(t);
  const home = mkdtempSync(join(tmpdir(), "zorro-side-render-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const replies: (Reply | ((signal?: AbortSignal) => Promise<Reply>))[] = [];
  const prompts: string[] = [];
  faux.setResponses(
    Array.from({ length: 50 }, () => (...args: unknown[]) => {
      prompts.push(JSON.stringify(args[0]));
      const reply = replies.shift() ?? fauxAssistantMessage("All right.");
      return typeof reply === "function"
        ? reply((args[1] as { signal?: AbortSignal } | undefined)?.signal)
        : reply;
    }),
  );
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { render: { enabled: true, url: friday.url, tokenEnv: TOKEN_ENV, pollSeconds: 0.02 } },
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const ok = async (path: string, body?: object) => {
    const response = await app!.fetch(
      new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
    );
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const until = async (what: string, check: () => unknown) => {
    for (let i = 0; i < 500; i++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Not in time: ${what}`);
  };
  /** Also finds a deleted chat, whose conversation Pi keeps. */
  const conversation = async (id: string): Promise<Conversation> => {
    const { harness, main, ctx } = app!.zorro;
    return id === "main" ? main : (await harness.conversation(Number(id) as ConversationId, ctx))!;
  };

  const f = {
    friday,
    replies,
    prompts,
    ok,
    until,
    conversation,
    model: { provider: model.provider, modelId: model.id },
    app: () => app!,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins: { chat, library, render } });
    },
    async restart() {
      await app!.close();
      await f.open();
    },
    newChat: async () => (await ok("/threads", { title: "Side" })).id as string,
    /** Sends a message without waiting for the answer. */
    send: (thread: string, text: string) => ok("/send", { thread, text }),
    /** The model holds its next answer back until it is stopped. */
    hold() {
      replies.push((signal) => {
        const { promise, resolve } = Promise.withResolvers<Reply>();
        signal!.addEventListener("abort", () => resolve(fauxAssistantMessage("Cut off.")));
        return promise;
      });
    },
    /** Lets the model's next answer order the image. */
    order() {
      replies.push(
        fauxAssistantMessage(fauxToolCall("image_generate", { prompt: "A red fox", title: "Fox" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("I am on it."),
      );
    },
    /** Asks for the image in a chat, and waits until the service has the job. */
    async paint(thread: string) {
      f.order();
      await f.send(thread, "Paint me a fox.");
      await (await conversation(thread)).waitForIdle(app!.zorro.ctx);
      await until("the job arrived", () => friday.jobs.length === 1);
    },
    async only() {
      const { renders } = (await ok("/renders")) as { renders: { id: string; status: string }[] };
      assert.equal(renders.length, 1);
      return renders[0]!;
    },
    done: (): Promise<void> => until("the render is done", async () => (await f.only()).status === "done"),
    /** What became of the report in this chat, also while it waits in the queue. Undefined when it never got one. */
    async submission(thread: string): Promise<string | undefined> {
      const { harness, ctx } = app!.zorro;
      const requestId = `render:report:${(await f.only()).id}`;
      const { id } = await conversation(thread);
      return harness.commit(async (tx) => (await tx.submissionByRequest(id, requestId))?.status, ctx);
    },
    /** The reports in the transcript of this chat. */
    async reports(thread: string) {
      const { items } = await (await conversation(thread)).entries(
        { order: "ascending" },
        200,
        undefined,
        app!.zorro.ctx,
      );
      return items.flatMap((entry) => {
        const data = entry.data as { source?: string; text?: string } | undefined;
        return entry.kind === "zorro.message" && data?.source === "render" ? [data.text ?? ""] : [];
      });
    },
    /** Checks that this chat was told exactly once, and the others never. */
    async toldOnlyIn(thread: string, others: string[]) {
      await until("the report", async () => (await f.reports(thread)).length > 0);
      await (await conversation(thread)).waitForIdle(app!.zorro.ctx);
      const reports = await f.reports(thread);
      assert.equal(reports.length, 1, JSON.stringify(reports));
      assert.match(reports[0]!, FINISHED);
      for (const other of others) {
        assert.equal(await f.submission(other), undefined, `a report was sent to ${other}`);
        assert.deepEqual(await f.reports(other), []);
      }
    },
  };
  await f.open();
  return f;
}

test("a side chat hears of its own render once, also after a restart", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const [side, other] = [await f.newChat(), await f.newChat()];
  await f.paint(side);
  await f.restart();
  f.friday.finish();
  await f.toldOnlyIn(side, ["main", other]);
  assert.ok(f.prompts.some((prompt) => prompt.includes("is finished and in the library with id")));

  await f.restart();
  await delay(100);
  await f.toldOnlyIn(side, ["main", other]);
  assert.equal(f.friday.jobs.length, 1);
});

test("the main chat hears of its own render, and side chats do not", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const side = await f.newChat();
  await f.paint("main");
  f.friday.finish();
  await f.toldOnlyIn("main", [side]);
});

test("an archived side chat still hears of its render", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const side = await f.newChat();
  await f.paint(side);
  await f.ok("/threads/update", { id: side, archived: true });
  await f.restart();
  f.friday.finish();
  await f.toldOnlyIn(side, ["main"]);
});

for (const restart of [false, true])
  test(`a deleted side chat, ${restart ? "restarted" : "running"}: main is told`, TIMEOUT, async (t) => {
    const f = await fixture(t);
    const side = await f.newChat();
    await f.paint(side);
    await f.ok("/threads/update", { id: side, deleted: true });
    if (restart) await f.restart();
    // The conversation outlives the chat, which is what makes this easy to get wrong.
    assert.ok(await f.conversation(side));
    f.friday.finish();
    await f.toldOnlyIn("main", [side]);

    await f.restart();
    await delay(100);
    await f.toldOnlyIn("main", [side]);
  });

test("a side chat deleted between the lookup and the commit is not told either", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const side = await f.newChat();
  await f.paint(side);
  const { harness, ctx } = f.app().zorro;
  const find = harness.conversation.bind(harness);
  let deleted = false;
  // Whoever looks the chat up from now on gets it, and then it is gone.
  const lookup = t.mock.method(harness, "conversation", async (...args: Parameters<typeof find>) => {
    const found = await find(...args);
    if (!deleted && String(args[0]) === side) {
      deleted = true;
      await harness.commit(async (tx) => {
        (await tx.doc(Threads)).threads[side]!.deleted = true;
      }, ctx);
    }
    return found;
  });
  f.friday.finish();
  await f.until("the chat is deleted", () => deleted);
  lookup.mock.restore();
  await f.toldOnlyIn("main", [side]);
});

test("a background conversation is no side chat: the main chat is told", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const { zorro } = f.app();
  const worker = await zorro.conversation("worker", { model: f.model });
  f.order();
  await (await worker.submit(zorro.message("Paint a fox.", "owner"), zorro.ctx)).wait(zorro.ctx);
  await f.until("the job arrived", () => f.friday.jobs.length === 1);
  f.friday.finish();
  await f.toldOnlyIn("main", [String(worker.id)]);
});

for (const where of ["main", "side"])
  test(`a stop in the ${where} chat keeps a report that waits in its queue`, TIMEOUT, async (t) => {
    const f = await fixture(t);
    const side = await f.newChat();
    const [asked, other] = where === "main" ? ["main", side] : [side, "main"];
    await f.paint(asked);
    const before = f.prompts.length;
    f.hold();
    await f.send(asked, "Tell me a story.");
    await f.until("the model is asked", () => f.prompts.length > before);
    f.friday.finish();
    await f.done();
    assert.equal(await f.submission(asked), "queued");

    await f.ok("/stop", { thread: asked });
    assert.equal(await f.submission(asked), "queued");
    await f.restart();
    assert.equal(await f.submission(asked), "queued");

    // The next message brings it along.
    await f.send(asked, "Go on.");
    await f.toldOnlyIn(asked, [other]);
    assert.match(f.prompts.at(-1)!, /is finished and in the library with id/);
    assert.equal(await f.submission(asked), "done");
  });

test("a stop while the report is being answered does not repeat it", TIMEOUT, async (t) => {
  const f = await fixture(t);
  const side = await f.newChat();
  await f.paint(side);
  const before = f.prompts.length;
  f.hold();
  f.friday.finish();
  await f.until("the model is told", () => f.prompts.length > before);
  await f.ok("/stop", { thread: side });
  await f.toldOnlyIn(side, ["main"]);

  await f.restart();
  await delay(100);
  await f.toldOnlyIn(side, ["main"]);
});
