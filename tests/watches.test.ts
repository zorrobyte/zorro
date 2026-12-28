import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai";
import proactive from "../plugins/proactive/index.ts";
import { createWatches } from "../plugins/watches/index.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

test("watches report a verified condition and degraded coverage once while initiative is off", {
  timeout: 10_000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zorro-watches-"));
  let unavailable = 0;
  let available = 0;
  const watches = createWatches(async (url) => {
    if (url.pathname === "/unavailable") {
      unavailable++;
      throw new Error("Source unavailable");
    }
    return ++available < 2 ? "Sold out" : "Ready to order";
  });
  const { config } = loadConfig(home);
  const app = await openZorro({
    home,
    models: createModels(),
    persona: "test",
    plugins: { proactive, watches },
    config: { ...config, plugins: { proactive: { pollMilliseconds: 25, settings: { enabled: false } } } },
  });
  try {
    const create = async (input: object) => {
      const response = await app.fetch(
        new Request("http://localhost/api/watches", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      );
      assert.equal(response.status, 200);
      return (await response.json()).watch;
    };
    const base = { minutes: 1 / 60 };
    const monitor = {
      ...base,
      title: "Product",
      url: "https://example.org/product",
      once: true,
      contains: "Ready",
    };
    const match = await create(monitor);
    assert.equal((await create(monitor)).id, match.id);
    await create({ ...base, title: "Service", url: "https://example.org/unavailable" });
    while (unavailable < 4) await setTimeout(25, undefined, { signal: t.signal });
    const result = await app.fetch(new Request("http://localhost/api/watches"));
    const list = (await result.json()).watches;
    assert.equal(list.find((watch: { id: string }) => watch.id === match.id).status, "complete");
    assert.equal(available, 2);
    const checks = async (id: string) => {
      const response = await app.fetch(new Request(`http://localhost/watches/history?id=${id}`));
      assert.equal(response.status, 200);
      return (await response.json()).checks as { outcome: string; error?: string }[];
    };
    assert.deepEqual(
      (await checks(match.id)).map(({ outcome }) => outcome),
      ["matched", "first"],
    );
    const failed = await checks(list.find((watch: { id: string }) => watch.id !== match.id).id);
    assert.ok(failed.length >= 3);
    assert.ok(failed.every(({ outcome, error }) => outcome === "failed" && error === "Source unavailable"));
    const messages = await history(app.zorro.main, app.zorro.ctx, 10);
    assert.equal(messages.length, 2);
    assert(messages.some((message) => message.text.includes("now contains")));
    assert.equal(messages.filter((message) => message.text.includes("Watch degraded")).length, 1);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("replaying a completed watch creation does not recreate a cancelled monitor", async () => {
  const { fauxProvider, fauxToolCall, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const home = await mkdtemp(join(tmpdir(), "zorro-replay-"));
  const { config } = loadConfig(home);
  const fake = fauxProvider();
  const model = fake.getModel();
  const models = createModels();
  models.setProvider(fake.provider);
  const plugin = createWatches(async () => "waiting");
  let replayed = false;
  const app = await openZorro({
    home,
    models,
    persona: "test",
    config: {
      ...config,
      model: `${model.provider}/${model.id}`,
      plugins: { proactive: { settings: { enabled: false } } },
    },
    plugins: {
      proactive,
      watches: async (zorro, options) => {
        const original = await plugin(zorro, options);
        const tools = original.extension!.tools!.map((tool) =>
          tool.name !== "watch_page"
            ? tool
            : {
                ...tool,
                execute: (async (...args) => {
                  const first = await tool.execute(...args);
                  const response = first.output?.[0];
                  assert.ok(response?.type === "text");
                  const { id } = JSON.parse(response.text);
                  await original.routes!["POST /api/watches/cancel"]!(
                    new Request("http://localhost/api/watches/cancel", {
                      method: "POST",
                      body: JSON.stringify({ id }),
                    }),
                  );
                  assert.deepEqual(await tool.execute(...args), first);
                  replayed = true;
                  return first;
                }) as typeof tool.execute,
              },
        );
        return { ...original, extension: { ...original.extension, tools } };
      },
    },
  });
  try {
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("watch_page", { title: "Inventory", url: "https://example.org/product" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done"),
    ]);
    const { ctx, main, message } = app.zorro;
    await (await main.submit(message("Watch inventory", "owner"), ctx)).wait(ctx);
    assert.ok(replayed);
    const state = await (await app.fetch(new Request("http://localhost/api/watches"))).json();
    assert.equal(state.watches.length, 1);
    assert.equal(state.watches[0].status, "cancelled");
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
