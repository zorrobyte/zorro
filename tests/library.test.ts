import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Script } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import library, { fileName, MAX_CONTENT, MAX_VERSIONS, renderMarkdown } from "../plugins/library/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

function fixture(t: TestContext, plugin: Plugin = library) {
  const home = mkdtempSync(join(tmpdir(), "zorro-library-"));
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
    app = await openZorro({ config, home, models, persona: "test", plugins: { library: plugin } });
    return app;
  };
  return { faux, open };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const post = async (app: App, path: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const save = async (app: App, body: Record<string, unknown>) => {
  const response = await post(app, "/library/save", body);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).item;
};
const items = async (app: App) => (await (await get(app, "/library")).json()).items;
const versionsOf = async (app: App, id: string) =>
  (await (await get(app, `/library/history?id=${id}`)).json()).versions;

test("Zorro's saves replay once, keep history and survive reopen", { timeout: 10_000 }, async (t) => {
  let replayed = 0;
  let id = "";
  const replaying: Plugin = async (zorro, options) => {
    const original = await library(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        assert.deepEqual(await tool.execute(...args), first);
        replayed++;
        const text = first.output?.[0];
        assert.ok(text?.type === "text");
        id ||= /id ([0-9a-f]{12})/.exec(text.text)?.[1] ?? "";
        return first;
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };
  const { faux, open } = fixture(t, replaying);
  let app = await open();
  const call = (name: string, input: Record<string, string>) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  faux.setResponses([
    call("library_save", { title: "Trip plan", type: "markdown", content: "# One" }),
    () => {
      assert.ok(id);
      return call("library_save", { id, title: "Trip plan", type: "markdown", content: "# Two" });
    },
    () => call("library_read", { id }),
    call("library_save", { id: "000000000000", title: "Nope", type: "text", content: "x" }),
    fauxAssistantMessage("Saved."),
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Write a trip plan.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.equal(replayed, 4);

  app = await open();
  const saved = await items(app);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, id);
  assert.equal(saved[0].title, "Trip plan");
  assert.equal(saved[0].type, "markdown");
  assert.equal(typeof saved[0].at, "number");
  assert.equal(saved[0].by, "zorro");
  assert.deepEqual(
    (await versionsOf(app, id)).map((entry: { version: number }) => entry.version),
    [2, 1],
  );
  assert.equal(await (await get(app, `/library/file?id=${id}&version=1`)).text(), "# One");
  assert.equal(await (await get(app, `/library/file?id=${id}`)).text(), "# Two");
});

test("the owner can save, rename, retry and delete", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  assert.deepEqual(await items(app), []);

  const draft = { title: "  Notes\n2027 ", type: "text", content: "first", requestId: "once" };
  const created = await save(app, draft);
  assert.equal(created.title, "Notes 2027");
  assert.equal(created.version, 1);
  assert.equal(created.by, "owner");
  assert.equal("requestId" in created, false);
  // A lost response is retried with the same request id, perhaps after another edit.
  assert.equal((await save(app, draft)).version, 1);
  const edited = await save(app, { ...draft, content: "second" });
  assert.equal(edited.id, created.id);
  assert.equal(edited.version, 2);
  assert.equal((await items(app)).length, 1);

  const { id } = created;
  const renamed = await post(app, "/library/rename", { id, title: "Better" });
  assert.equal((await renamed.json()).item.title, "Better");
  assert.equal((await versionsOf(app, id)).length, 2);
  const restored = await save(app, { id, title: "Better", type: "text", content: "first" });
  assert.equal(restored.version, 3);

  const other = await save(app, { title: "Other", type: "text", content: "keep me" });
  assert.equal((await post(app, "/library/delete", { id })).status, 200);
  assert.equal((await post(app, "/library/delete", { id })).status, 404);
  assert.equal((await post(app, "/library/save", { ...draft, id })).status, 404);
  for (const route of ["file", "view", "history"])
    assert.equal((await get(app, `/library/${route}?id=${id}`)).status, 404);
  assert.deepEqual(
    (await items(app)).map((item: { id: string }) => item.id),
    [other.id],
  );
});

test("concurrent saves each keep their version, and old versions are trimmed", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await save(app, { title: "Log", type: "text", content: "0" });
  await Promise.all(
    Array.from({ length: MAX_VERSIONS + 4 }, (_, i) =>
      save(app, { id, title: "Log", type: "text", content: `entry ${i + 1}` }),
    ),
  );
  const versions = await versionsOf(app, id);
  assert.equal(versions.length, MAX_VERSIONS);
  assert.equal(versions[0].version, MAX_VERSIONS + 5);
  assert.equal((await get(app, `/library/file?id=${id}&version=1`)).status, 404);

  const large = "x".repeat(MAX_CONTENT);
  for (const mark of ["a", "b", "c", "d", "e"])
    await save(app, { id, title: "Log", type: "text", content: mark + large.slice(1) });
  assert.equal((await versionsOf(app, id)).length, 4);
  assert.equal((await (await get(app, `/library/file?id=${id}`)).text()).length, MAX_CONTENT);
});

test("malformed input is refused and ids never reach a path or prototype", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const good = { title: "Fine", type: "text", content: "text" };
  const refused: [unknown, number][] = [
    ["{", 400],
    ["[]", 400],
    ["null", 400],
    [{ ...good, title: " \n " }, 400],
    [{ ...good, title: "x".repeat(201) }, 400],
    [{ ...good, type: "exe" }, 400],
    [{ ...good, content: "" }, 400],
    [{ ...good, content: 7 }, 400],
    [{ ...good, content: "é".repeat(MAX_CONTENT / 2 + 1) }, 413],
    ["x".repeat(7 * MAX_CONTENT), 413],
    [{ ...good, id: "../../etc/passwd" }, 404],
    [{ ...good, id: "__proto__" }, 404],
  ];
  for (const [body, status] of refused)
    assert.equal((await post(app, "/library/save", body)).status, status, JSON.stringify(body).slice(0, 80));
  assert.deepEqual(await items(app), []);

  const { id } = await save(app, good);
  for (const bad of ["", "..%2F..%2Fetc%2Fpasswd", "__proto__", "constructor", "000000000000"])
    for (const route of ["file", "view", "history"])
      assert.equal((await get(app, `/library/${route}?id=${bad}`)).status, 404, `${route} ${bad}`);
  for (const version of ["0", "2", "-1", "__proto__", "constructor", ""])
    assert.equal((await get(app, `/library/file?id=${id}&version=${version}`)).status, 404, version);
  assert.equal((await post(app, "/library/delete", { id: "__proto__" })).status, 404);
  assert.equal((await post(app, "/library/rename", { id: "constructor", title: "x" })).status, 404);
  assert.equal((await post(app, "/library/rename", { id, title: "" })).status, 400);
});

test("previews are sandboxed, and only HTML artifacts are served as HTML markup", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const attack = "<script>alert(1)</script><img src=x onerror=alert(2)>";
  for (const type of ["text", "markdown", "html"]) {
    const { id } = await save(app, { title: `</title>${attack}`, type, content: attack });
    const view = await get(app, `/library/view?id=${id}`);
    const policy = view.headers.get("content-security-policy") ?? "";
    assert.match(policy, /^sandbox/);
    assert.match(policy, /default-src 'none'/);
    assert.doesNotMatch(
      policy,
      /allow-scripts|allow-same-origin|allow-top-navigation|allow-forms|script-src/,
    );
    assert.equal(view.headers.get("x-content-type-options"), "nosniff");
    const body = await view.text();
    if (type === "html") assert.equal(body, attack);
    else assert.doesNotMatch(body, /<script|<img/);

    const file = await get(app, `/library/file?id=${id}`);
    assert.match(file.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(file.headers.get("content-security-policy") ?? "", /^sandbox;/);
    assert.equal(await file.text(), attack);
  }
});

test("downloads get a safe name that also works over HTTP", async (t) => {
  assert.equal(fileName("../../etc/passwd", "text"), "-..-etc-passwd.txt");
  assert.equal(fileName("Report.md", "markdown"), "Report.md");
  assert.equal(fileName(" ... ", "html"), "artifact.html");
  assert.equal(fileName('a"b\\c:d', "text"), "a-b-c-d.txt");

  const { open } = fixture(t);
  const app = await open();
  const { id } = await save(app, { title: "Café 🦊 100%", type: "text", content: "héllo 🦊" });
  const server = await serve(0, app.fetch);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/library`;
  const file = await fetch(`${url}/file?id=${id}`);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), "héllo 🦊");
  const header = file.headers.get("content-disposition") ?? "";
  assert.equal(decodeURIComponent(header.split("filename*=UTF-8''")[1]!), "Café 🦊 100%.txt");
  // A sandboxed document has the origin "null" and must not be able to write.
  const forged = await fetch(`${url}/delete`, {
    method: "POST",
    headers: { origin: "null" },
    body: JSON.stringify({ id }),
  });
  assert.equal(forged.status, 403);
  assert.equal((await items(app)).length, 1);
});

test("Markdown renders everyday formatting and escapes everything else", () => {
  assert.equal(renderMarkdown("# Hi **you**"), "<h1>Hi <strong>you</strong></h1>");
  assert.equal(renderMarkdown("one *two*\nthree"), "<p>one <em>two</em><br>three</p>");
  assert.equal(renderMarkdown("2. a\n3. `<b>*x*`"), renderMarkdown("2. a\r\n3. `<b>*x*`"));
  assert.match(renderMarkdown("2. a\n3. `<b>*x*`"), /^<ol start="2">.*<code>&lt;b&gt;\*x\*<\/code>/);
  assert.match(renderMarkdown("- [x] done\n  - sub"), /☑ done.*class="in1">sub/);
  assert.match(renderMarkdown("| a | b |\n|---|:-:|\n| 1 | 2 |"), /<th>a<\/th>.*<td>2<\/td>/);
  assert.equal(renderMarkdown("```js\n<b>\n```\nafter"), "<pre><code>&lt;b&gt;</code></pre>\n<p>after</p>");
  assert.match(
    renderMarkdown("> quoted\n> # deep"),
    /<blockquote><p>quoted<\/p>\n<h1>deep<\/h1><\/blockquote>/,
  );

  assert.match(
    renderMarkdown('[ok](https://example.com/?a=1&b="x")'),
    /<a href="https:\/\/example\.com\/\?a=1&amp;b=&quot;x&quot;" target="_blank" rel="noopener noreferrer">ok<\/a>/,
  );
  for (const link of ["[x](javascript:alert(1))", "[x](data:text/html,hi)", "<a href='https://e.com'>x</a>"])
    assert.doesNotMatch(renderMarkdown(link), /<a/);
});

test("Markdown stays fast on hostile input", { timeout: 10_000 }, () => {
  for (const piece of [
    ">",
    "[",
    "`",
    "*",
    "**a",
    "[a](https://",
    "- ",
    "|",
    "# ",
    " \u2028",
    "~~~\n",
    "> \n",
  ])
    renderMarkdown(piece.repeat(200_000));
});

test("the owner page runs only its own script and links back to the chat", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const response = await get(app, "/library/ui");
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.equal(page.split("<script>").length, 2);
  const script = page.split("<script>")[1]!.split("</script>")[0]!;
  new Script(script);
  const hash = createHash("sha256").update(script).digest("base64");
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.ok(policy.includes(`script-src 'sha256-${hash}'`));
  assert.match(page, /<a href="\/">/);
  assert.doesNotMatch(page, /https?:\/\//);
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
  for (const [, id] of script.matchAll(/\$\("(\w+)"\)/g))
    assert.ok(page.includes(`id="${id}"`), `The page has no #${id}`);
});
