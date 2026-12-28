import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runInNewContext, Script } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import spaces, { MAX_SOURCE, MAX_STATE, MAX_VERSIONS } from "../plugins/spaces/index.ts";
import { exportSpace, openSpace, PLAYER } from "../plugins/spaces/viewer.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

function fixture(t: TestContext, plugin: Plugin = spaces) {
  const home = mkdtempSync(join(tmpdir(), "zorro-spaces-"));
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
  const open = async () => {
    await app?.close();
    app = await openZorro({ config, home, models, persona: "test", plugins: { spaces: plugin } });
    return app;
  };
  const disk = join(home, "spaces");
  const blobs = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { faux, open, disk, blobs };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const read = async (app: App, path: string) => {
  const response = await get(app, path);
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
};
const post = async (app: App, action: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost/spaces/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const change = async (app: App, action: string, body: unknown) => {
  const response = await post(app, action, body);
  assert.equal(response.status, 200, `${action}: ${await response.clone().text()}`);
  return (await response.json()).item;
};
const HTML = "<button>Count</button>";
const make = (app: App, more: object = {}) => change(app, "save", { title: "Counter", html: HTML, ...more });

test("Zorro's changes replay once, keep what was not given, and survive a restart", {
  timeout: 20_000,
}, async (t) => {
  const answers: string[] = [];
  let id = "";
  const replaying: Plugin = async (zorro, options) => {
    const original = await spaces(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        assert.deepEqual(await tool.execute(...args), first);
        const text = first.output?.[0];
        assert.ok(text?.type === "text");
        answers.push(text.text);
        id ||= /id ([0-9a-f]{12})/.exec(text.text)?.[1] ?? "";
        return first;
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };
  const { faux, open, blobs } = fixture(t, replaying);
  let app = await open();
  const call = (name: string, input: Record<string, string | number>) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  faux.setResponses([
    call("space_save", { title: "Water", icon: "💧", html: HTML, css: "b{}", js: "one()" }),
    () => call("space_save", { id, js: "two()" }),
    () => call("space_state", { id, state: '{ "glasses": 3 }' }),
    () => call("space_update", { id, title: "Water log" }),
    () => call("space_read", { id }),
    () => call("space_restore", { id, version: 1 }),
    call("space_save", { id: "000000000000", html: "x" }),
    call("space_save", { title: "No page" }),
    fauxAssistantMessage("Done."),
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Track my water.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.equal(answers.length, 8);
  assert.match(
    answers[4]!,
    /Water log.*version 2[\s\S]*\{"glasses":3\}[\s\S]*Count[\s\S]*b\{\}[\s\S]*two\(\)/,
  );
  assert.match(answers[6]!, /no such Space/);
  assert.match(answers[7]!, /needs HTML/);

  app = await open();
  const { spaces: listed } = await read(app, "/spaces/list");
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), ["icon", "id", "title", "updatedAt"]);
  assert.deepEqual([listed[0].id, listed[0].title, listed[0].icon], [id, "Water log", "💧"]);
  const { item, versions } = await read(app, `/spaces/item?id=${id}`);
  assert.deepEqual([item.version, item.by, item.stateRevision], [3, "zorro", 1]);
  assert.equal(versions.length, 3);
  assert.equal((await read(app, `/spaces/source?id=${id}`)).js, "one()");
  // HTML, CSS, two scripts and the state: what replays and versions have in common is stored once.
  assert.equal(blobs().length, 5);
});

test("the owner makes, edits, pins, restores, deletes and recovers a Space", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const first = await make(app, { title: "  My\nCounter ", css: "a", requestId: "once" });
  assert.deepEqual([first.title, first.icon, first.version, first.by], ["My Counter", "✨", 1, "owner"]);
  assert.equal("requestId" in first, false);
  // A lost answer is retried with the same request id.
  const again = await make(app, { title: "My Counter", css: "a", requestId: "once" });
  assert.deepEqual([again.id, again.version], [first.id, 1]);
  assert.equal(blobs().length, 2);

  const { id } = first;
  const edited = await change(app, "save", { id, base: 1, html: "<p>2</p>", css: "" });
  assert.equal(edited.version, 2);
  assert.deepEqual(await read(app, `/spaces/source?id=${id}`), {
    html: "<p>2</p>",
    css: "",
    js: "",
    version: 2,
  });
  // The same save again is no conflict, another one from the old version is.
  assert.equal((await change(app, "save", { id, base: 1, html: "<p>2</p>", css: "" })).version, 2);
  assert.equal((await post(app, "save", { id, base: 1, html: "<p>3</p>" })).status, 409);

  const other = await make(app, { title: "Other" });
  await change(app, "update", { id, title: "Renamed", icon: "👩‍🚀", pinned: true });
  const { items } = await read(app, "/spaces/items");
  assert.deepEqual(
    items.map((item: { id: string }) => item.id),
    [id, other.id],
  );
  assert.deepEqual([items[0].title, items[0].icon, items[0].pinned], ["Renamed", "👩‍🚀", true]);

  assert.equal((await change(app, "restore", { id, version: 1 })).version, 3);
  assert.equal((await read(app, `/spaces/source?id=${id}`)).css, "a");
  assert.equal((await post(app, "restore", { id, version: 9 })).status, 404);

  await change(app, "delete", { id });
  for (const route of ["item", "source", "open", "download"])
    assert.equal((await get(app, `/spaces/${route}?id=${id}`)).status, 404, route);
  assert.equal((await post(app, "save", { id, html: "x" })).status, 404);
  assert.equal((await read(app, "/spaces/items")).trash[0].id, id);
  await change(app, "recover", { id });
  assert.equal((await read(app, `/spaces/item?id=${id}`)).versions.length, 3);

  // Only what is in the trash can be deleted for good.
  assert.equal((await post(app, "purge", { id })).status, 404);
  await change(app, "delete", { id });
  assert.equal((await post(app, "purge", { id })).status, 200);
  assert.equal((await post(app, "recover", { id })).status, 404);
  assert.equal(blobs().length, 1);
});

test("old versions are trimmed with their files, and stray files go at the next start", async (t) => {
  const { open, disk, blobs } = fixture(t);
  let app = await open();
  const { id } = await make(app, { html: "0" });
  await Promise.all(
    Array.from({ length: MAX_VERSIONS + 3 }, (_, i) => change(app, "save", { id, html: `entry ${i}` })),
  );
  const { versions } = await read(app, `/spaces/item?id=${id}`);
  assert.equal(versions.length, MAX_VERSIONS);
  assert.equal(versions[0].version, MAX_VERSIONS + 4);
  assert.equal(blobs().length, MAX_VERSIONS);
  assert.equal((await get(app, `/spaces/open?id=${id}&version=1`)).status, 404);

  writeFileSync(join(disk, "00000000-0000-4000-8000-000000000000"), "left by a crash");
  app = await open();
  assert.equal(blobs().length, MAX_VERSIONS);
  await read(app, `/spaces/open?id=${id}`);
});

test("state is saved on its own, and never over someone else's", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  assert.equal((await change(app, "state", { id, state: '{"n": 1}', base: 0 })).stateRevision, 1);
  assert.equal((await post(app, "state", { id, state: '{"n":2}', base: 0 })).status, 409);
  // Sending the same state again, after a lost answer, is fine.
  assert.equal((await change(app, "state", { id, state: '{"n":1}', base: 0 })).stateRevision, 1);
  const saved = await change(app, "state", { id, state: '{"n":2}', base: 1 });
  assert.deepEqual([saved.stateRevision, saved.version], [2, 1]);
  assert.equal(blobs().length, 2);
  // Editing the page keeps what was saved in it.
  await change(app, "save", { id, html: "<p>new</p>" });
  assert.match((await read(app, `/spaces/open?id=${id}`)).document, /\{\\"n\\":2\}/);

  for (const [state, status] of [
    ["{", 400],
    [7, 400],
    [undefined, 400],
    [JSON.stringify("x".repeat(MAX_STATE)), 413],
  ])
    assert.equal((await post(app, "state", { id, state })).status, status);
  assert.equal(blobs().length, 3);
});

test("a snapshot stays as published until it is updated, and is gone once revoked", async (t) => {
  const { open, blobs } = fixture(t);
  let app = await open();
  const { id } = await make(app, { title: "First", html: "<p>one</p>" });
  await change(app, "state", { id, state: '"early"' });
  const { published } = await change(app, "publish", { id, base: 1 });
  assert.equal(published.current, true);
  assert.match(published.url, new RegExp(`^/spaces/shared\\?token=${id}[0-9a-f]{48}$`));
  const opened = async () => {
    const { document } = await read(app, published.url.replace("shared?", "shared/open?"));
    return document as string;
  };

  // Nothing done to the draft reaches it, not even when the version it came from is no longer kept.
  await change(app, "state", { id, state: '"late"' });
  await change(app, "update", { id, title: "Second" });
  for (let i = 0; i <= MAX_VERSIONS; i++) await change(app, "save", { id, html: `<p>draft ${i}</p>` });
  app = await open();
  const frozen = await opened();
  assert.match(frozen, /<title>First<\/title>[\s\S]*early[\s\S]*<p>one<\/p>/);
  assert.match(frozen, /published snapshot, so changes are not saved/);
  assert.doesNotMatch(frozen, /draft|late/);
  assert.match(await (await get(app, published.url)).text(), /First/);
  const draft = (await read(app, `/spaces/item?id=${id}`)).item;
  assert.equal(draft.published.current, false);

  assert.equal((await post(app, "publish", { id, base: 1 })).status, 409);
  const updated = await change(app, "publish", { id, base: draft.version });
  assert.equal(updated.published.url, published.url);
  assert.match(await opened(), /<title>Second<\/title>[\s\S]*late[\s\S]*draft/);

  const before = blobs().length;
  assert.equal("published" in (await change(app, "revoke", { id })), false);
  assert.ok(blobs().length <= before);
  const renewed = await change(app, "publish", { id });
  assert.notEqual(renewed.published.url, published.url);
  const gone = await get(app, published.url);
  assert.equal(gone.status, 404);
  assert.doesNotMatch(await gone.text(), /Second/);
  assert.equal((await get(app, published.url.replace("shared?", "shared/open?"))).status, 404);

  // Deleting ends the link, and recovering does not bring it back.
  await change(app, "delete", { id });
  assert.equal((await get(app, renewed.published.url)).status, 404);
  assert.equal("published" in (await change(app, "recover", { id })), false);
  assert.equal((await get(app, renewed.published.url)).status, 404);
});

test("Zorro has no tool that publishes or deletes for good", async (t) => {
  let names: string[] = [];
  const looking: Plugin = async (zorro, options) => {
    const parts = await spaces(zorro, options);
    names = parts.extension?.tools?.map((tool) => tool.name) ?? [];
    return parts;
  };
  await fixture(t, looking).open();
  assert.deepEqual(names.sort(), [
    "space_delete",
    "space_list",
    "space_read",
    "space_restore",
    "space_save",
    "space_state",
    "space_update",
  ]);
});

test("malformed input is refused and leaves nothing behind", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const good = { title: "Fine", html: "x" };
  const refused: [unknown, number][] = [
    ["{", 400],
    ["[]", 400],
    [{ ...good, title: " \n " }, 400],
    [{ ...good, title: "x".repeat(121) }, 400],
    [{ html: "x" }, 400],
    [{ title: "No page" }, 400],
    [{ ...good, html: " " }, 400],
    [{ ...good, js: 7 }, 400],
    [{ ...good, icon: "ab" }, 400],
    [{ ...good, icon: "🙂🙂" }, 400],
    [{ ...good, base: "1" }, 400],
    [{ ...good, requestId: "" }, 400],
    [{ ...good, css: "é".repeat(MAX_SOURCE / 2) }, 413],
    [{ ...good, id: "../../etc/passwd" }, 404],
    [{ ...good, id: "__proto__" }, 404],
    [{ ...good, id: 7 }, 404],
  ];
  for (const [body, status] of refused)
    assert.equal((await post(app, "save", body)).status, status, JSON.stringify(body).slice(0, 80));
  assert.deepEqual(blobs(), []);

  const { id } = await make(app);
  for (const bad of ["", "..%2F..%2Fetc", "__proto__", "constructor", "000000000000"])
    for (const route of ["item", "source", "open", "download"])
      assert.equal((await get(app, `/spaces/${route}?id=${bad}`)).status, 404, `${route} ${bad}`);
  for (const version of ["0", "2", "-1", "__proto__", ""])
    assert.equal((await get(app, `/spaces/open?id=${id}&version=${version}`)).status, 404, version);
  for (const token of ["", id, `${id}${"0".repeat(48)}`, "constructor"])
    assert.equal((await get(app, `/spaces/shared?token=${token}`)).status, 404, token);
  for (const action of ["update", "state", "restore", "publish", "revoke", "delete", "recover", "purge"])
    assert.equal((await post(app, action, { id: "__proto__", state: "1", version: 1 })).status, 404, action);
});

test("a Space only runs in a sandbox without network, and its frame serves none of it", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const attack = '</title></script><script>alert("hi")</script>';
  const { id } = await make(app, {
    title: `A${attack}`,
    html: "secret",
    css: "</style><b>",
    js: 'f("</script><b>")',
  });
  await change(app, "state", { id, state: JSON.stringify(attack) });

  const frame = await get(app, `/spaces/frame?id=${id}`);
  const policy = frame.headers.get("content-security-policy")!;
  assert.match(policy, /^sandbox allow-scripts;/);
  assert.doesNotMatch(policy, /allow-same-origin|allow-forms|allow-popups|allow-top|allow-modals|https?:|\*/);
  for (const name of ["default-src", "connect-src", "form-action", "base-uri"])
    assert.ok(policy.includes(`${name} 'none'`), name);
  assert.ok(policy.includes("frame-ancestors 'self'"));
  assert.doesNotMatch(await frame.text(), /secret/);

  // What was put in as text stays text: one script is Zorro's, the other is the Space's own.
  const { document, nonce } = await read(app, `/spaces/open?id=${id}`);
  assert.equal(document.match(/<\/script>/g).length, 2);
  assert.equal(document.match(/<\/style>/g).length, 1);
  assert.ok(document.includes(nonce));

  const download = await get(app, `/spaces/download?id=${id}`);
  assert.match(download.headers.get("content-disposition")!, /^attachment; filename="[^"]*\.html"/);
  assert.match(download.headers.get("content-security-policy")!, /^sandbox/);
  assert.match(await download.text(), /http-equiv="Content-Security-Policy" content="default-src 'none'/);
});

/** Runs the code Zorro puts in front of a Space, with a parent that records what it gets. */
function runtime(document: string) {
  const sent: Record<string, unknown>[] = [];
  const parent = { postMessage: (data: Record<string, unknown>) => sent.push(data) };
  let hear: (event: object) => void = () => {};
  const window: Record<string, unknown> = {};
  runInNewContext(document.split("<script>")[1]!.split("</script>")[0]!, {
    window,
    parent,
    addEventListener: (_: string, listener: typeof hear) => {
      hear = listener;
    },
  });
  const zorro = window.zorro as { state: unknown; readOnly: boolean; save(value: unknown): Promise<void> };
  return { zorro, sent, parent, hear: (event: object) => hear(event) };
}

test("a Space saves only by asking, and hears back whether it worked", async () => {
  const content = { html: "", css: "", js: "" };
  const { document, nonce } = openSpace(content, { title: "T", state: '{"a":"</script>"}' });
  const space = runtime(document);
  assert.equal(JSON.stringify(space.zorro.state), '{"a":"</script>"}');
  assert.equal(space.zorro.readOnly, false);
  assert.deepEqual(space.sent, []);

  const saved = space.zorro.save({ a: 1 });
  const failed = space.zorro.save({ a: 2 });
  assert.equal(
    JSON.stringify(space.sent[0]),
    JSON.stringify({ zorro: "space", type: "save", nonce, id: 1, state: '{"a":1}' }),
  );
  const answer = { zorro: "space", type: "saved", nonce };
  // Answers from elsewhere do not count.
  space.hear({ source: {}, data: { ...answer, id: 1, ok: false, error: "forged" } });
  space.hear({ source: space.parent, data: { ...answer, nonce: "old", id: 1, ok: false, error: "stale" } });
  space.hear({ source: space.parent, data: { ...answer, id: 2, ok: false, error: "too late" } });
  space.hear({ source: space.parent, data: { ...answer, id: 1, ok: true } });
  await saved;
  await assert.rejects(failed, /too late/);
  await assert.rejects(space.zorro.save(undefined), /Only JSON/);

  const copy = runtime(exportSpace(content, "T", "[1]"));
  assert.equal(copy.zorro.readOnly, true);
  await assert.rejects(copy.zorro.save(1), /downloaded copy/);
  assert.deepEqual(copy.sent, []);
});

test("the page only takes well-formed saves from the frame it opened", async () => {
  const replies: Record<string, unknown>[] = [];
  const saves: string[] = [];
  const contentWindow = { postMessage: (data: Record<string, unknown>) => replies.push(data) };
  const attributes: Record<string, string> = {};
  const frame = {
    contentWindow,
    onload: () => {},
    setAttribute: (name: string, value: string) => {
      attributes[name] = value;
    },
  };
  let hear: (event: object) => void = () => {};
  const page: Record<string, unknown> = {
    document: { createElement: () => frame },
    addEventListener: (_: string, listener: typeof hear) => {
      hear = listener;
    },
    removeEventListener: () => {},
  };
  runInNewContext(`${PLAYER}; start = play;`, page);
  const play = page.start as (...args: unknown[]) => void;
  const holder = { replaceChildren: () => {} };
  play(holder, "T", { document: "the page", nonce: "n" }, async (state: string) => {
    if (state === '"bad"') throw new Error("refused");
    saves.push(state);
  });
  assert.equal(attributes.sandbox, "allow-scripts");
  frame.onload();
  frame.onload();
  assert.equal(replies.length, 1, "The page is handed over once");
  assert.equal(replies.shift()!.document, "the page");

  const data = { zorro: "space", type: "save", nonce: "n", id: 1, state: "1" };
  const event = { source: contentWindow, origin: "null", data };
  for (const bad of [
    { ...event, source: {} },
    { ...event, origin: "http://localhost" },
    { ...event, data: null },
    { ...event, data: "save" },
    { ...event, data: { ...data, nonce: "other" } },
    { ...event, data: { ...data, type: "delete" } },
    { ...event, data: { ...data, id: "1" } },
    { ...event, data: { ...data, state: { a: 1 } } },
  ])
    hear(bad);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  await settled();
  assert.deepEqual([saves, replies], [[], []]);

  hear(event);
  hear({ ...event, data: { ...data, id: 2, state: '"bad"' } });
  hear({ ...event, data: { ...data, id: 3, state: "x".repeat(MAX_STATE + 1) } });
  await settled();
  assert.deepEqual(saves, ["1"]);
  const outcome = replies.map(({ id, ok, error }) => `${id} ${ok} ${error}`).sort();
  assert.deepEqual(outcome, ["1 true undefined", "2 false refused", "3 false The state is too large."]);
});

test("nothing is reachable without signing in, not even a published link", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await make(app, { title: "Private plans" });
  const { url } = (await change(app, "publish", { id })).published;
  const server = await serve(0, app.fetch);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "https://zorro.example.com";
  const key = "test-access-key-".repeat(3);
  const front = gateway(address.port, origin, key);
  const call = (path: string, init?: RequestInit) => front(new Request(origin + path, init));

  const paths = [
    "/spaces",
    "/spaces/list",
    "/spaces/frame",
    `/spaces?id=${id}`,
    `/spaces/open?id=${id}`,
    url,
  ];
  for (const path of paths) {
    const refused = await call(path);
    assert.equal(refused.status, 401, path);
    assert.doesNotMatch(await refused.text(), /Private plans/);
  }
  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  for (const path of paths) {
    const response = await call(path, { headers: { cookie } });
    assert.equal(response.status, 200, path);
    await response.body?.cancel();
  }
  // A sandboxed Space has the origin "null" and cannot write, even directly to the backend.
  const forged = await fetch(`http://127.0.0.1:${address.port}/spaces/delete`, {
    method: "POST",
    headers: { origin: "null", "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  assert.equal(forged.status, 403);
  assert.equal((await read(app, "/spaces/list")).spaces.length, 1);
});

test("both pages run only their own script and find everything they look for", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await make(app, { title: "<b>Bold</b>" });
  const { url } = (await change(app, "publish", { id })).published;
  for (const path of ["/spaces", url]) {
    const response = await get(app, path);
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.equal(page.split("<script>").length, 2);
    const script = page.split("<script>")[1]!.split("</script>")[0]!;
    new Script(script);
    const hash = createHash("sha256").update(script).digest("base64");
    const policy = response.headers.get("content-security-policy")!;
    assert.ok(policy.includes(`script-src 'sha256-${hash}'`));
    // Without this, a Space could carry data out by navigating its own frame.
    assert.ok(policy.includes("frame-src 'self'"));
    assert.doesNotMatch(page, /https?:\/\/|<b>Bold/);
    assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
    for (const [, name] of script.matchAll(/\$\("([\w-]+)"\)/g))
      assert.ok(page.includes(`id="${name}"`), `The page has no #${name}`);
  }
});
