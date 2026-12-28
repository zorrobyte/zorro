import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import proactive from "../plugins/proactive/index.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

test("proactive resumes a due cycle across reopen and sends at most one nudge", {
  timeout: 10_000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zorro-proactive-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const { config } = loadConfig(home);
  const options = {
    home,
    config: {
      ...config,
      model: `${model.provider}/${model.id}`,
      plugins: {
        proactive: {
          everyMinutes: 120,
          pollMilliseconds: 25,
          settings: { quietStart: "00:00", quietEnd: "00:00", reviewTimes: [] },
        },
      },
    },
    models,
    persona: "test",
    plugins: { proactive },
  };
  const legacy = defineDoc<{ nextAt: number }>({
    kind: "zorro.proactive",
    version: 1,
    scope: "session",
    initial: () => ({ nextAt: 0 }),
    checkpointWhen: () => true,
  });

  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  try {
    app = await openZorro({ ...options, plugins: {} });
    await app.zorro.harness.commit(async (tx) => {
      (await tx.doc(legacy)).nextAt = Date.now() - 1;
    }, app.zorro.ctx);
    await app.close();

    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    faux.setResponses([
      () => {
        started.resolve();
        return interrupted.promise;
      },
      fauxAssistantMessage(
        [fauxToolCall("message_owner", { text: "first" }), fauxToolCall("message_owner", { text: "second" })],
        { stopReason: "toolUse" },
      ),
    ]);
    app = await openZorro(options);
    await awaitWithContext(started.promise, withAbortSignal(t.signal, app.zorro.ctx));
    const closing = app.close();
    interrupted.resolve(fauxAssistantMessage("interrupted"));
    await closing;

    app = await openZorro(options);
    const { main } = app.zorro;
    const ctx = withAbortSignal(t.signal, app.zorro.ctx);
    const mind = await app.zorro.conversation("proactive");
    await mind.waitForIdle(ctx);
    let messages = await history(main, ctx, 10);
    while (!messages.length) {
      await setTimeout(10, undefined, { signal: t.signal });
      messages = await history(main, ctx, 10);
    }
    assert.equal(messages.length, 1);
    assert.match(messages[0]?.text ?? "", /^(first|second)$/);
    const entries = await mind.entries({}, 30, undefined, ctx);
    assert.equal(entries.items.filter((entry) => entry.kind === "zorro.message").length, 1);
    assert.equal(faux.state.callCount, 2);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("initiative enforces pause, budget and event deduplication", { timeout: 10_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zorro-initiative-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("message_owner", { text: "A useful update." }), {
      stopReason: "toolUse",
    }),
  ]);
  const model = faux.getModel();
  const { config } = loadConfig(home);
  const app = await openZorro({
    home,
    models,
    persona: "test",
    plugins: { proactive },
    config: {
      ...config,
      model: `${model.provider}/${model.id}`,
      plugins: {
        proactive: {
          pollMilliseconds: 25,
          settings: {
            afterChat: false,
            reviewTimes: [],
            quietStart: "00:00",
            quietEnd: "00:00",
            pausedUntil: Date.now() + 60_000,
            dailyLimit: 1,
          },
        },
      },
    },
  });
  try {
    const post = async (path: string, body: object) => {
      const response = await app.fetch(
        new Request(`http://localhost/api/initiative/${path}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const event = {
      id: "connector:calendar:1",
      title: "Conflict",
      detail: "Two calls overlap.",
      source: "calendar",
    };
    assert.deepEqual(await post("events", event), { queued: true });
    assert.deepEqual(await post("events", event), { queued: false });
    await setTimeout(90, undefined, { signal: t.signal });
    assert.equal(faux.state.callCount, 0);
    await post("settings", { pausedUntil: null });
    let messages = await history(app.zorro.main, app.zorro.ctx, 10);
    while (!messages.length) {
      await setTimeout(15, undefined, { signal: t.signal });
      messages = await history(app.zorro.main, app.zorro.ctx, 10);
    }
    assert.deepEqual(
      messages.map((message) => message.text),
      ["A useful update."],
    );
    assert.deepEqual(await post("events", event), { queued: false });
    assert.deepEqual(await post("events", { ...event, id: "connector:calendar:2", urgent: true }), {
      queued: true,
    });
    await setTimeout(90, undefined, { signal: t.signal });
    assert.equal(faux.state.callCount, 1);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
