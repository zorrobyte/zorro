import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { commandTimeout, runCommand } from "../plugins/workspace/commands.ts";
import { MAX_FILE, MAX_VERSIONS, parsePath } from "../plugins/workspace/files.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Item = { name: string; path: string; kind: string; size: number; tag: string };

function fixture(t: TestContext, options: Record<string, unknown> = {}) {
  const base = mkdtempSync(join(tmpdir(), "zorro-workspace-"));
  const home = join(base, "home");
  const outside = join(base, "outside");
  mkdirSync(home);
  mkdirSync(outside);
  writeFileSync(join(outside, "private.txt"), "outside");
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
    plugins: { workspace: options },
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(base, { recursive: true, force: true });
  });
  const open = async () => {
    await app?.close();
    app = undefined;
    app = await openZorro({ config, home, models, persona: "test", plugins: { workspace } });
    return app;
  };
  return { faux, open, outside, root: join(home, "workspace") };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost/workspace${path}`));
const post = async (app: App, path: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost/workspace/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const upload = async (app: App, path: string, body: string | Uint8Array<ArrayBuffer>, base?: string) => {
  const query = new URLSearchParams({ path, ...(base === undefined ? {} : { base }) });
  return app.fetch(new Request(`http://localhost/workspace/upload?${query}`, { method: "POST", body }));
};
async function ok(response: Response | Promise<Response>) {
  const settled = await response;
  const body = await settled.text();
  assert.equal(settled.status, 200, body);
  return JSON.parse(body);
}
async function refused(response: Response | Promise<Response>, status: number) {
  const settled = await response;
  const body = await settled.text();
  assert.equal(settled.status, status, body);
  assert.ok(JSON.parse(body).error);
}
const list = async (app: App, path = ""): Promise<Item[]> =>
  (await ok(get(app, `/list?path=${encodeURIComponent(path)}`))).entries;
const paths = async (app: App, path = "") => (await list(app, path)).map((entry) => entry.path);
const content = async (app: App, path: string) =>
  (await get(app, `/file?path=${encodeURIComponent(path)}`)).text();
const activity = (app: App) => ok(get(app, "/activity"));
const versions = async (app: App, path: string) =>
  (await ok(get(app, `/versions?path=${encodeURIComponent(path)}`))).versions;

test("files are plain, survive reopen and keep earlier versions", async (t) => {
  const { open, root } = fixture(t);
  let app = await open();
  const created = (await ok(upload(app, "notes/today.md", "one", "new"))).entry as Item;
  assert.equal(created.name, "today.md");
  assert.equal(readFileSync(join(root, "notes/today.md"), "utf8"), "one");
  await refused(upload(app, "notes/today.md", "clash", "new"), 409);

  const second = (await ok(upload(app, "notes/today.md", "two", created.tag))).entry as Item;
  await refused(upload(app, "notes/today.md", "stale", created.tag), 409);
  assert.notEqual(second.tag, created.tag);
  assert.equal(await content(app, "notes/today.md"), "two");

  app = await open();
  const [first] = await versions(app, "notes/today.md");
  assert.equal(await (await get(app, `/file?version=${first.id}`)).text(), "one");
  await ok(post(app, "revert", { id: first.id }));
  assert.equal(await content(app, "notes/today.md"), "one");
  assert.equal((await versions(app, "notes/today.md")).length, 2);

  // Versions follow the file when a folder above it moves.
  await ok(post(app, "move", { from: "notes", to: "archive/2027" }));
  assert.equal((await versions(app, "archive/2027/today.md")).length, 2);
  assert.deepEqual(await paths(app, "archive/2027"), ["archive/2027/today.md"]);
  const { events } = await activity(app);
  assert.deepEqual(
    events.map((event: { action: string }) => event.action),
    ["moved", "updated", "updated", "created"],
  );
  assert.deepEqual(readdirSync(join(root, ".zorro/tmp")), []);
});

test("concurrent writes leave one whole file and a bounded number of versions", async (t) => {
  const { open, root } = fixture(t);
  const app = await open();
  const bodies = Array.from({ length: MAX_VERSIONS + 5 }, (_, i) => String(i).repeat(5_000));
  await Promise.all(bodies.map(async (body) => ok(upload(app, "log.txt", body))));
  assert.ok(bodies.includes(await content(app, "log.txt")));
  assert.equal((await versions(app, "log.txt")).length, MAX_VERSIONS);
  assert.equal(readdirSync(join(root, ".zorro/versions")).length, MAX_VERSIONS);

  const results = await Promise.all(["a", "b", "c"].map((body) => upload(app, "once.txt", body, "new")));
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 409, 409]);
});

test("paths cannot leave the workspace or reach the reserved folder", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  await ok(upload(app, "fine.txt", "fine"));
  const bad = [
    "../outside/private.txt",
    "a/../../outside/private.txt",
    "/etc/passwd",
    "a//b",
    "a/",
    ".",
    "a\\b",
    "a\0b",
    "a\nb",
    ".zorro/trash",
    ".ZORRO/tmp/x",
    ".zor\u200dro/x",
    "deep/.zorro",
    "x".repeat(256),
    `${"a/".repeat(40)}b`,
  ];
  for (const path of bad) {
    assert.throws(() => parsePath(path), JSON.stringify(path));
    await refused(upload(app, path, "x"), 400);
    await refused(get(app, `/file?path=${encodeURIComponent(path)}`), 400);
    await refused(get(app, `/list?path=${encodeURIComponent(path)}`), 400);
    await refused(post(app, "move", { from: "fine.txt", to: path }), 400);
    await refused(post(app, "trash", { path }), 400);
    await refused(post(app, "folder", { path }), 400);
  }
  for (const id of ["../../fine.txt", "__proto__", "x"]) {
    await refused(post(app, "restore", { id }), 404);
    await refused(post(app, "delete", { id }), 404);
    await refused(get(app, `/file?version=${encodeURIComponent(id)}`), 404);
  }
  await refused(post(app, "delete", {}), 400);
  await refused(post(app, "trash", []), 400);
  assert.deepEqual(await paths(app), ["fine.txt"]);
  // Names that only look odd are fine.
  for (const path of ["__proto__", "..notes", "Café 🦊.txt", "constructor"]) {
    await ok(upload(app, path, path));
    assert.equal(await content(app, path), path);
    assert.deepEqual(await versions(app, path), []);
  }
});

test("links are listed but never followed, moved or replaced", async (t) => {
  const { open, outside, root } = fixture(t);
  const app = await open();
  symlinkSync(outside, join(root, "door"));
  symlinkSync(join(outside, "private.txt"), join(root, "peek.txt"));
  symlinkSync(join(outside, "planted.txt"), join(root, "dangling.txt"));
  await ok(upload(app, "mine.txt", "mine"));
  const kinds = Object.fromEntries((await list(app)).map((entry) => [entry.name, entry.kind]));
  assert.deepEqual(kinds, {
    "mine.txt": "file",
    door: "other",
    "peek.txt": "other",
    "dangling.txt": "other",
  });

  await refused(get(app, "/list?path=door"), 409);
  await refused(get(app, "/file?path=door/private.txt"), 409);
  await refused(upload(app, "door/planted.txt", "x"), 409);
  await refused(post(app, "folder", { path: "door/new" }), 409);
  await refused(post(app, "move", { from: "mine.txt", to: "door/mine.txt" }), 409);
  for (const path of ["peek.txt", "dangling.txt"]) {
    await refused(get(app, `/file?path=${path}`), 409);
    await refused(get(app, `/open?path=${path}`), 409);
    await refused(upload(app, path, "x"), 409);
    await refused(post(app, "trash", { path }), 409);
    await refused(post(app, "move", { from: "mine.txt", to: path }), 409);
  }
  assert.deepEqual(readdirSync(outside), ["private.txt"]);
  assert.equal(readFileSync(join(outside, "private.txt"), "utf8"), "outside");

  // A reserved folder that was swapped for a link stops the change.
  rmSync(join(root, ".zorro/trash"), { recursive: true });
  symlinkSync(outside, join(root, ".zorro/trash"));
  await refused(post(app, "trash", { path: "mine.txt" }), 409);
  assert.equal(await content(app, "mine.txt"), "mine");
  assert.deepEqual(readdirSync(outside), ["private.txt"]);
});

test("a workspace that is itself a link is refused", async (t) => {
  const { open, outside, root } = fixture(t);
  symlinkSync(outside, root);
  await assert.rejects(open(), /ordinary folder/);
  assert.deepEqual(readdirSync(outside), ["private.txt"]);
});

test("moving never replaces anything", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  await ok(upload(app, "a.txt", "a"));
  await ok(upload(app, "b.txt", "b"));
  await ok(upload(app, "folder/inner.txt", "inner"));
  await refused(post(app, "move", { from: "a.txt", to: "b.txt" }), 409);
  await refused(post(app, "move", { from: "a.txt", to: "folder" }), 409);
  await refused(post(app, "move", { from: "a.txt", to: "b.txt/c" }), 409);
  await refused(post(app, "move", { from: "folder", to: "folder/deeper" }), 400);
  await refused(post(app, "move", { from: "gone.txt", to: "c.txt" }), 404);
  await refused(post(app, "folder", { path: "folder" }), 409);
  await refused(upload(app, "folder", "x"), 409);
  await ok(post(app, "move", { from: "a.txt", to: "A.txt" }));
  assert.deepEqual((await paths(app)).sort(), ["A.txt", "b.txt", "folder"]);
  assert.equal(await content(app, "b.txt"), "b");
});

test("the trash restores after reopen, avoids clashes and deletes for good", async (t) => {
  const { open, root } = fixture(t);
  let app = await open();
  await ok(upload(app, "plan/one.txt", "one"));
  await ok(upload(app, "report.txt", "old"));
  await ok(upload(app, "report.txt", "new"));
  await ok(post(app, "trash", { path: "plan" }));
  await ok(post(app, "trash", { path: "report.txt" }));
  assert.deepEqual(await paths(app), []);

  app = await open();
  const { trash } = await activity(app);
  assert.deepEqual(
    trash.map((item: { path: string }) => item.path),
    ["report.txt", "plan"],
  );
  await ok(upload(app, "report.txt", "another"));
  const restored = await ok(post(app, "restore", { id: trash[0].id }));
  assert.equal(restored.entry.path, "report (restored).txt");
  assert.equal(await content(app, "report (restored).txt"), "new");
  assert.equal(await content(app, "report.txt"), "another");
  await ok(post(app, "restore", { id: trash[1].id }));
  assert.equal(await content(app, "plan/one.txt"), "one");
  await refused(post(app, "restore", { id: trash[1].id }), 404);

  await ok(post(app, "trash", { path: "report.txt" }));
  await ok(post(app, "delete", { all: true }));
  assert.deepEqual((await activity(app)).trash, []);
  assert.deepEqual(readdirSync(join(root, ".zorro/trash")), []);
  assert.deepEqual(await versions(app, "report.txt"), []);
  assert.deepEqual(readdirSync(join(root, ".zorro/versions")), []);
});

test("deleting one trashed file keeps the versions of another from the same path", async (t) => {
  const { open, root } = fixture(t);
  const app = await open();
  for (const [before, after] of [
    ["one", "two"],
    ["three", "four"],
  ] as const) {
    await ok(upload(app, "plan/report.txt", before));
    await ok(upload(app, "plan/report.txt", after));
    await ok(post(app, "trash", { path: "plan/report.txt" }));
  }
  const [newer, older] = (await activity(app)).trash;
  assert.deepEqual([newer.kind, newer.size], ["file", 4]);
  await ok(post(app, "delete", { id: older.id }));
  assert.equal((await versions(app, "plan/report.txt")).length, 2);
  await ok(post(app, "restore", { id: newer.id }));
  const [latest] = await versions(app, "plan/report.txt");
  await ok(post(app, "revert", { id: latest.id }));
  assert.equal(await content(app, "plan/report.txt"), "three");

  // Deleting the folder it was in does not take the versions of a file trashed on its own.
  await ok(post(app, "trash", { path: "plan/report.txt" }));
  await ok(post(app, "trash", { path: "plan" }));
  const [folder, file] = (await activity(app)).trash;
  assert.equal(folder.kind, "folder");
  await ok(post(app, "delete", { id: folder.id }));
  assert.equal((await versions(app, "plan/report.txt")).length, 3);
  await ok(post(app, "delete", { id: file.id }));
  assert.deepEqual(await versions(app, "plan/report.txt"), []);
  assert.deepEqual(readdirSync(join(root, ".zorro/versions")), []);
});

test("saving a file whose folder has moved does not bring the folder back", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { entry } = await ok(upload(app, "notes/today.md", "one", "new"));
  await ok(post(app, "move", { from: "notes", to: "archive" }));
  await refused(upload(app, "notes/today.md", "two", entry.tag), 404);
  assert.deepEqual(await paths(app), ["archive"]);
  assert.equal(await content(app, "archive/today.md"), "one");
});

test("leftovers of a crash are cleaned up and trashed items are never lost", async (t) => {
  const { open, root } = fixture(t);
  let app = await open();
  await ok(upload(app, "a.txt", "a"));
  await ok(post(app, "trash", { path: "a.txt" }));
  const [item] = (await activity(app)).trash;
  await app.close();
  const stray = "00000000-0000-4000-8000-000000000000";
  rmSync(join(root, ".zorro/trash", item.id));
  writeFileSync(join(root, ".zorro/trash", stray), "kept");
  writeFileSync(join(root, ".zorro/tmp/partial"), "half");
  writeFileSync(join(root, ".zorro/versions", stray), "unreachable");

  app = await open();
  const { trash } = await activity(app);
  assert.equal(trash.length, 1);
  assert.equal(trash[0].id, stray);
  assert.deepEqual(readdirSync(join(root, ".zorro/tmp")), []);
  assert.deepEqual(readdirSync(join(root, ".zorro/versions")), []);
  const { entry } = await ok(post(app, "restore", { id: stray }));
  assert.equal(await content(app, entry.path), "kept");
});

test("uploads are binary-safe and limited, and a broken upload leaves nothing", async (t) => {
  const { open, root } = fixture(t);
  const app = await open();
  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
  await ok(upload(app, "data.bin", bytes));
  const file = await get(app, "/file?path=data.bin");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  await ok(upload(app, "empty.txt", ""));
  assert.equal(await content(app, "empty.txt"), "");

  const tooLarge = new Request("http://localhost/workspace/upload?path=big.bin", {
    method: "POST",
    headers: { "content-length": String(MAX_FILE + 1) },
    body: "x",
  });
  await refused(app.fetch(tooLarge), 413);
  const chunk = new Uint8Array(8 * 1024 * 1024);
  let sent = 0;
  const endless = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull: (controller) => {
      sent += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const init = { method: "POST", body: endless, duplex: "half" };
  await refused(
    app.fetch(new Request("http://localhost/workspace/upload?path=big.bin", init as RequestInit)),
    413,
  );
  assert.ok(sent < 2 * MAX_FILE);
  const broken = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start: (controller) => controller.enqueue(new Uint8Array(10)),
    pull: (controller) => controller.error(new Error("connection lost")),
  });
  const cut = { ...init, body: broken } as RequestInit;
  await assert.rejects(
    async () => app.fetch(new Request("http://localhost/workspace/upload?path=data.bin", cut)),
    /connection lost/,
  );
  assert.deepEqual(await paths(app), ["data.bin", "empty.txt"]);
  assert.equal((await list(app))[0]?.size, bytes.length);
  assert.deepEqual(readdirSync(join(root, ".zorro/tmp")), []);
});

test("opened files cannot run scripts, and downloads keep their name over HTTP", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const attack = "<script>alert(1)</script>";
  for (const [path, type] of [
    ["page.html", "text/html; charset=utf-8"],
    ["image.svg", "image/svg+xml"],
    ["code.js", "text/plain; charset=utf-8"],
    ["README", "text/plain; charset=utf-8"],
  ] as const) {
    await ok(upload(app, path, attack));
    const shown = await get(app, `/open?path=${path}`);
    assert.equal(shown.headers.get("content-type"), type);
    assert.match(shown.headers.get("content-security-policy") ?? "", /^sandbox; default-src 'none'/);
    assert.match(shown.headers.get("content-disposition") ?? "", /^inline;/);
    assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await shown.text(), attack);
  }
  await ok(upload(app, "blob.xyz", "a\0b"));
  const blob = await get(app, "/open?path=blob.xyz");
  assert.match(blob.headers.get("content-disposition") ?? "", /^attachment;/);
  await blob.arrayBuffer();

  const name = 'Café "🦊" 100%.txt';
  await ok(upload(app, name, "héllo"));
  const server = await serve(0, app.fetch);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/workspace`;
  const file = await fetch(`${url}/file?path=${encodeURIComponent(name)}`);
  assert.equal(await file.text(), "héllo");
  const header = file.headers.get("content-disposition") ?? "";
  assert.equal(decodeURIComponent(header.split("filename*=UTF-8''")[1]!), name);
  const sent = await fetch(`${url}/upload?path=sent.txt`, { method: "POST", body: "over http" });
  assert.equal(sent.status, 200);
  assert.equal(await content(app, "sent.txt"), "over http");
  // An opened file has the origin "null" and must not be able to write.
  const forged = await fetch(`${url}/upload?path=sent.txt`, {
    method: "POST",
    headers: { origin: "null" },
    body: "forged",
  });
  assert.equal(forged.status, 403);
  assert.equal(await content(app, "sent.txt"), "over http");
});

test("Zorro works with files through its tools, and commands are off by default", async (t) => {
  const { faux, open, root } = fixture(t);
  const app = await open();
  const results: string[] = [];
  const call = (name: string, input: Record<string, string>) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  let transcript = "";
  const next =
    (reply: ReturnType<typeof fauxAssistantMessage>) =>
    (context: { messages: readonly { content?: unknown }[] }) => {
      transcript = JSON.stringify(context.messages);
      results.push(JSON.stringify(context.messages.at(-1)?.content));
      return reply;
    };
  faux.setResponses([
    call("workspace_write", { path: "trip/plan.md", content: "Pack a bag." }),
    next(call("workspace_read", { path: "trip/plan.md" })),
    next(call("workspace_read", { path: "../outside/private.txt" })),
    next(call("workspace_move", { from: "trip/plan.md", to: "trip/final.md" })),
    next(call("workspace_list", { path: "trip" })),
    next(call("workspace_trash", { path: "trip/final.md" })),
    next(fauxAssistantMessage("Done.")),
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Plan the trip.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.match(results[0]!, /Wrote/);
  assert.match(results[1]!, /Pack a bag/);
  assert.match(results[2]!, /inside the workspace/);
  assert.match(results[4]!, /trip\/final\.md/);
  assert.equal(existsSync(join(root, "trip/final.md")), false);
  const { trash, commands } = await activity(app);
  assert.equal(trash[0].by, "zorro");

  // Neither the tools nor the instructions mention commands while they are off.
  assert.match(transcript, /workspace_write/);
  assert.doesNotMatch(transcript, /workspace_run/);
  assert.equal(commands.enabled, false);
  await refused(post(app, "commands/decide", { id: "x", decision: "approve" }), 403);
});

test("Zorro reads a long file in parts without cutting a character in half", async (t) => {
  const { faux, open, root } = fixture(t);
  const app = await open();
  writeFileSync(join(root, "long.txt"), `${"x".repeat(14_999)}🦊 the end`);
  const results: string[] = [];
  const read = (offset: number) =>
    fauxAssistantMessage(fauxToolCall("workspace_read", { path: "long.txt", offset }), {
      stopReason: "toolUse",
    });
  const next =
    (reply: ReturnType<typeof fauxAssistantMessage>) =>
    (context: { messages: readonly { content?: unknown }[] }) => {
      results.push(JSON.stringify(context.messages.at(-1)?.content));
      return reply;
    };
  faux.setResponses([read(0), next(read(14_999)), next(fauxAssistantMessage("Done."))]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Read it.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.match(results[0]!, /x\\n\\n\[continues: offset 14999\]/);
  assert.match(results[1]!, /🦊 the end/);
  assert.doesNotMatch(results[1]!, /continues/);
});

test("command settings are strict and off unless enabled", () => {
  for (const off of [undefined, false, {}, { enabled: false }, { timeoutSeconds: 5 }])
    assert.equal(commandTimeout(off), undefined);
  for (const bad of [
    true,
    null,
    "yes",
    { enabled: "true" },
    { enabled: 1 },
    { enabled: true, timeoutSeconds: 0 },
    { enabled: true, timeoutSeconds: 601 },
  ])
    assert.throws(() => commandTimeout(bad), /workspace\.commands/);
});

const shell = { skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 30_000 };

test("a command runs only after approval, once, in the workspace", shell, async (t) => {
  const { faux, open, root } = fixture(t, { commands: { enabled: true, timeoutSeconds: 5 } });
  let app = await open();
  const propose = async (command: string) => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("workspace_run", { command, reason: "Fixture" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Asked."),
    ]);
    const { main, ctx, message } = app.zorro;
    const submission = await main.submit(message("Run it.", "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    return (await activity(app)).commands.runs[0];
  };
  const reaches = async (id: string, status: string) => {
    for (const end = Date.now() + 8_000; Date.now() < end; await delay(20)) {
      const run = (await activity(app)).commands.runs.find((entry: { id: string }) => entry.id === id);
      if (run?.status === status) return run;
    }
    return assert.fail(`The command did not reach ${status}`);
  };
  const decide = (id: string, decision: string) => post(app, "commands/decide", { id, decision });

  const first = await propose("echo ran >> count.txt; pwd");
  assert.equal(first.status, "pending");
  assert.equal(existsSync(join(root, "count.txt")), false);
  await refused(decide(first.id, "maybe"), 400);
  await refused(decide("unknown", "approve"), 404);
  await ok(decide(first.id, "approve"));
  await refused(decide(first.id, "approve"), 409);
  const done = await reaches(first.id, "succeeded");
  assert.equal(done.output.trim(), realpathSync(root));
  assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "ran\n");

  const denied = await propose("echo no > denied.txt");
  await ok(decide(denied.id, "deny"));
  await refused(decide(denied.id, "approve"), 409);

  const failing = await propose("echo oops >&2; exit 3");
  await ok(decide(failing.id, "approve"));
  const failed = await reaches(failing.id, "failed");
  assert.equal(failed.exitCode, 3);
  assert.match(failed.output, /oops/);

  const long = await propose("sleep 30");
  await ok(decide(long.id, "approve"));
  await reaches(long.id, "running");
  await ok(post(app, "commands/stop", { id: long.id }));
  await reaches(long.id, "stopped");
  await refused(post(app, "commands/stop", { id: long.id }), 409);

  // A hidden character could disguise the command, so nothing is proposed.
  const before = (await activity(app)).commands.runs.length;
  await propose("echo safe \u202e txt.exe");
  assert.equal((await activity(app)).commands.runs.length, before);

  const cut = await propose("sleep 30");
  await ok(decide(cut.id, "approve"));
  await reaches(cut.id, "running");
  const waiting = await propose("echo later > later.txt");
  await ok(decide(waiting.id, "approve"));
  app = await open();
  await reaches(cut.id, "interrupted");
  await reaches(waiting.id, "interrupted");
  assert.equal(existsSync(join(root, "later.txt")), false);
  assert.equal(existsSync(join(root, "denied.txt")), false);
  assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "ran\n");
});

test("commands get a clean environment and bounded time and output", shell, async (t) => {
  const { root, open } = fixture(t);
  await open();
  process.env.ZORRO_FIXTURE_SECRET = "do-not-pass-on";
  t.after(() => {
    delete process.env.ZORRO_FIXTURE_SECRET;
  });
  const never = new AbortController().signal;
  const options = { cwd: root, tmp: join(root, ".zorro/tmp"), seconds: 5, signal: never };
  const env = await runCommand("env", options);
  assert.equal(env.exitCode, 0);
  assert.doesNotMatch(env.output, /do-not-pass-on|ZORRO_/);
  assert.match(env.output, new RegExp(`^HOME=${RegExp.escape(root)}$`, "m"));

  const loud = await runCommand("head -c 200000 /dev/zero | tr '\\0' x; echo end", options);
  assert.equal(loud.truncated, true);
  assert.ok(loud.output.length <= 16 * 1024);
  assert.match(loud.output, /end\n$/);

  // A background process ends with the command instead of holding it open.
  const started = Date.now();
  const left = await runCommand("(sleep 2; echo late > late.txt) & echo started", options);
  assert.equal(left.ended, "exit");
  assert.ok(Date.now() - started < 1_900);
  const slow = await runCommand("sleep 20 & sleep 20", { ...options, seconds: 1 });
  assert.equal(slow.ended, "timeout");
  await delay(1_500);
  assert.equal(existsSync(join(root, "late.txt")), false);

  const aborted = await runCommand("echo x > aborted.txt", { ...options, signal: AbortSignal.abort() });
  assert.equal(aborted.ended, "aborted");
  assert.equal(existsSync(join(root, "aborted.txt")), false);
});

test("the page runs only its own script and says that commands are not sandboxed", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const response = await get(app, "");
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.equal(page.split("<script>").length, 2);
  const script = page.split("<script>")[1]!.split("</script>")[0]!;
  new Script(script);
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(response.headers.get("content-security-policy")?.includes(`script-src 'sha256-${hash}'`));
  assert.match(page, /This is not a sandbox/);
  assert.match(page, /name="viewport"/);
  assert.match(page, /<a href="\/">/);
  assert.doesNotMatch(page, /https?:\/\//);
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
  for (const [, id] of script.matchAll(/\$\("(\w+)"\)/g))
    assert.ok(page.includes(`id="${id}"`), `The page has no #${id}`);
});
