/** Public links: static pages for strangers, apart from the signed-in snapshots that spaces.test.ts covers. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import spaces, { MAX_SOURCE, MAX_VERSIONS } from "../plugins/spaces/index.ts";
import { publicOriginOf, staticPage } from "../plugins/spaces/static.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const ORIGIN = "https://pages.example.com";
const ON = { publicOrigin: ORIGIN };

function fixture(t: TestContext, plugin: Plugin = spaces) {
  const home = mkdtempSync(join(tmpdir(), "zorro-sharing-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (options: Record<string, unknown> = ON) => {
    await app?.close();
    app = undefined;
    const config: Config = {
      owner: "Owner",
      timezone: "UTC",
      port: 7800,
      model: `${model.provider}/${model.id}`,
      thinking: "off",
      providers: {},
      plugins: { spaces: options },
    };
    app = await openZorro({ config, home, models, persona: "test", plugins: { spaces: plugin } });
    return app;
  };
  const disk = join(home, "spaces");
  const blobs = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { open, disk, blobs };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const post = async (app: App, action: string, body: object) =>
  app.fetch(
    new Request(`http://localhost/spaces/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const change = async (app: App, action: string, body: object) => {
  const response = await post(app, action, body);
  assert.equal(response.status, 200, `${action}: ${await response.clone().text()}`);
  return (await response.json()).item;
};
const make = (app: App, more: object = {}) =>
  change(app, "save", { title: "Trip", html: "<h1>Oslo</h1>", ...more });
const draftOf = async (app: App, id: string) => {
  const response = await get(app, `/spaces/public/draft?id=${id}`);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
};
/** What the owner's page does once the owner has approved the preview. */
const approve = async (app: App, id: string) => {
  const { version, digest } = await draftOf(app, id);
  return change(app, "public/publish", { id, approve: true, version, digest });
};
const pathOf = (url: string) => {
  assert.ok(url.startsWith(`${ORIGIN}/published/space?token=`), url);
  return url.slice(ORIGIN.length);
};
const visit = async (app: App, url: string) => {
  const response = await get(app, pathOf(url));
  return { status: response.status, html: await response.text() };
};

test("without the option there is no public page, and the private snapshot works as before", async (t) => {
  const { open } = fixture(t);
  const app = await open({});
  const { id } = await make(app);
  const { published } = await change(app, "publish", { id });
  assert.equal((await get(app, published.url)).status, 200);

  assert.equal((await (await get(app, `/spaces/item?id=${id}`)).json()).publicLinks, false);
  const paths = ["/published/space", `/spaces/public/draft?id=${id}`, `/spaces/public/preview?id=${id}`];
  for (const path of paths) assert.equal((await get(app, path)).status, 404, path);
  for (const action of ["public/publish", "public/rotate"])
    assert.equal((await post(app, action, { id, approve: true, token: "x" })).status, 404, action);
});

test("only an exact HTTPS origin switches public links on", async (t) => {
  assert.equal(publicOriginOf({}), undefined);
  assert.equal(publicOriginOf({ publicOrigin: null }), undefined);
  assert.equal(publicOriginOf(ON), ORIGIN);
  const wrong = [
    "",
    true,
    "http://pages.example.com",
    "pages.example.com",
    `${ORIGIN}/`,
    `${ORIGIN}/spaces`,
    "https://user:secret@pages.example.com",
    "https://PAGES.example.com",
    "https://",
  ];
  for (const publicOrigin of wrong) {
    assert.throws(
      () => publicOriginOf({ publicOrigin }),
      (error: Error) => /exact HTTPS origin/.test(error.message) && !error.message.includes("secret"),
      String(publicOrigin),
    );
  }
  await assert.rejects(fixture(t).open({ publicOrigin: "http://pages.example.com" }));
});

test("a page becomes public only by approving exactly what was shown", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const { version, digest, title } = await draftOf(app, id);
  assert.deepEqual([version, title], [1, "Trip"]);
  assert.match(digest, /^[0-9a-f]{64}$/);

  const preview = await get(app, `/spaces/public/preview?id=${id}&digest=${digest}`);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-security-policy")!, /^sandbox;.*frame-ancestors 'self'$/);
  const shown = await preview.text();
  assert.match(shown, /<h1>Oslo<\/h1>/);

  const good = { id, approve: true, version, digest };
  const before = blobs().length;
  const refused: [object, number][] = [
    [{ ...good, approve: undefined }, 400],
    [{ ...good, approve: "true" }, 400],
    [{ ...good, version: 2 }, 409],
    [{ ...good, version: undefined }, 409],
    [{ ...good, digest: undefined }, 409],
    [{ ...good, digest: "0".repeat(64) }, 409],
    [{ ...good, id: "000000000000" }, 404],
    [{ ...good, id: "__proto__" }, 404],
  ];
  for (const [body, status] of refused)
    assert.equal((await post(app, "public/publish", body)).status, status, JSON.stringify(body));
  assert.equal(blobs().length, before);

  // An edit or a new title after the preview needs another look.
  await change(app, "save", { id, html: "<h1>Bergen</h1>" });
  assert.equal((await post(app, "public/publish", good)).status, 409);
  assert.equal((await get(app, `/spaces/public/preview?id=${id}&digest=${digest}`)).status, 409);
  const next = await draftOf(app, id);
  await change(app, "update", { id, title: "Fjords" });
  const late = { id, approve: true, version: next.version, digest: next.digest };
  assert.equal((await post(app, "public/publish", late)).status, 409);
  assert.equal("publicLink" in (await (await get(app, `/spaces/item?id=${id}`)).json()).item, false);

  const { publicLink } = await approve(app, id);
  assert.deepEqual([publicLink.version, publicLink.title, publicLink.current], [2, "Fjords", true]);
  assert.match((await visit(app, publicLink.url)).html, /<title>Fjords<\/title>[\s\S]*Bergen/);
});

test("the public page is what was previewed, without any of the owner's data", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await make(app, {
    html: "<!-- ask Kim about money --><p>Hello</p>",
    css: "/* internal */ p { color: teal }",
  });
  await change(app, "state", { id, state: '"saved secret"' });
  const { digest } = await draftOf(app, id);
  const shown = await (await get(app, `/spaces/public/preview?id=${id}&digest=${digest}`)).text();
  const { publicLink } = await approve(app, id);

  const response = await get(app, pathOf(publicLink.url));
  const html = await response.text();
  assert.equal(html, shown);
  assert.match(html, /color: teal/);
  assert.doesNotMatch(html, /Kim|internal|saved secret|Zorro|Owner|<script/);
  assert.ok(!html.includes(id) && !publicLink.url.includes(id), "Strangers do not learn the id");

  const policy = response.headers.get("content-security-policy")!;
  assert.match(policy, /^sandbox;/);
  assert.doesNotMatch(policy, /allow-|script-src|https?:|\*|'self'/);
  for (const name of ["default-src", "base-uri", "form-action", "frame-ancestors"])
    assert.ok(policy.includes(`${name} 'none'`), name);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("every address but the canonical one gets the same answer", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const { published } = await change(app, "publish", { id });
  const { publicLink } = await approve(app, id);
  const path = pathOf(publicLink.url);
  const token = path.split("=")[1]!;
  assert.match(token, /^[0-9a-f]{64}$/);
  const privateToken = published.url.split("=")[1]!;

  const wrong = [
    "",
    "?",
    "?token=",
    `?token=${"0".repeat(64)}`,
    `?token=${token.slice(1)}`,
    `?token=${token}0`,
    `?token=${token.toUpperCase()}A`,
    `?token=%${token.charCodeAt(0).toString(16)}${token.slice(1)}`,
    `?token=${token}&token=${token}`,
    `?token=${token}&x=1`,
    `?x=1&token=${token}`,
    `?token=${privateToken}`,
    `?token=${id}`,
    "?token=__proto__",
  ];
  const answers = new Set<string>();
  for (const query of wrong) {
    const response = await get(app, `/published/space${query}`);
    assert.equal(response.status, 404, query);
    assert.match(response.headers.get("content-security-policy")!, /^sandbox;/);
    answers.add(await response.text());
  }
  assert.equal(answers.size, 1);
  // Nor does a public token open anything that needs the sign-in.
  for (const route of ["shared", "shared/open"])
    assert.equal((await get(app, `/spaces/${route}?token=${token}`)).status, 404, route);
  assert.equal((await get(app, path)).status, 200);
});

test("the page stays as approved until an update is approved, also after a restart", async (t) => {
  const { open, blobs } = fixture(t);
  let app = await open();
  const { id } = await make(app, { html: "<p>first</p>" });
  const { url } = (await approve(app, id)).publicLink;
  for (let i = 0; i <= MAX_VERSIONS; i++) await change(app, "save", { id, html: `<p>draft ${i}</p>` });
  await change(app, "update", { id, title: "Renamed" });

  // The version it came from is no longer kept, but the page is.
  assert.equal((await get(app, `/spaces/source?id=${id}&version=1`)).status, 404);
  app = await open();
  const frozen = await visit(app, url);
  assert.equal(frozen.status, 200);
  assert.match(frozen.html, /<title>Trip<\/title>[\s\S]*first/);
  const { item } = await (await get(app, `/spaces/item?id=${id}`)).json();
  assert.deepEqual([item.publicLink.version, item.publicLink.current], [1, false]);
  assert.equal(blobs().length, MAX_VERSIONS + 1);

  const updated = (await approve(app, id)).publicLink;
  assert.equal(updated.url, url);
  assert.match((await visit(app, url)).html, /<title>Renamed<\/title>[\s\S]*draft/);
  // The old page's file went with it.
  assert.equal(blobs().length, MAX_VERSIONS + 1);

  // Restoring an older version is a change like any other.
  const restored = await change(app, "restore", { id, version: item.version - 1 });
  assert.equal(restored.publicLink.current, false);
  assert.match((await visit(app, url)).html, new RegExp(`draft ${MAX_VERSIONS}<`));
});

test("repeating an approval changes nothing, and none works again after the link ended", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const { version, digest } = await draftOf(app, id);
  const approval = { id, approve: true, version, digest };
  const all = await Promise.all([1, 2, 3].map(() => change(app, "public/publish", approval)));
  const [first] = all;
  for (const { publicLink } of all) assert.deepEqual(publicLink, first.publicLink);
  // The source and one page.
  assert.equal(blobs().length, 2);

  const ended = await change(app, "public/revoke", { id });
  assert.equal("publicLink" in ended, false);
  await change(app, "public/revoke", { id });
  assert.equal(blobs().length, 1);
  assert.equal((await visit(app, first.publicLink.url)).status, 404);
  // A request that was under way when the link ended must not bring the page back.
  assert.equal((await post(app, "public/publish", approval)).status, 409);
  assert.equal(blobs().length, 1);

  const renewed = (await approve(app, id)).publicLink;
  assert.notEqual(renewed.url, first.publicLink.url);
  assert.equal((await visit(app, first.publicLink.url)).status, 404);
  assert.equal((await visit(app, renewed.url)).status, 200);
});

test("replacing the link ends the old one and keeps the page", async (t) => {
  const { open, blobs } = fixture(t);
  let app = await open();
  const { id } = await make(app);
  assert.equal((await post(app, "public/rotate", { id, token: "x" })).status, 404);
  const old = (await approve(app, id)).publicLink;
  // A draft that nobody approved stays out of the new link too.
  await change(app, "save", { id, html: "<p>unapproved</p>" });
  const files = blobs().length;
  const token = old.url.split("=")[1];
  assert.equal((await post(app, "public/rotate", { id })).status, 400);

  const next = (await change(app, "public/rotate", { id, token })).publicLink;
  assert.notEqual(next.url, old.url);
  assert.equal(next.version, 1);
  // When the answer got lost and the request is repeated, the new link survives.
  assert.equal((await change(app, "public/rotate", { id, token })).publicLink.url, next.url);
  app = await open();
  assert.equal((await visit(app, old.url)).status, 404);
  const page = await visit(app, next.url);
  assert.equal(page.status, 200);
  assert.match(page.html, /Oslo/);
  assert.equal(blobs().length, files);
});

test("private and public links end apart, and deleting ends both for good", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const privateUrl = (await change(app, "publish", { id })).published.url;
  const { publicLink } = await approve(app, id);

  assert.equal((await change(app, "revoke", { id })).publicLink.url, publicLink.url);
  assert.equal((await get(app, privateUrl)).status, 404);
  assert.equal((await visit(app, publicLink.url)).status, 200);
  const again = (await change(app, "publish", { id })).published.url;
  await change(app, "public/revoke", { id });
  assert.equal((await visit(app, publicLink.url)).status, 404);
  assert.equal((await get(app, again)).status, 200);

  const last = (await approve(app, id)).publicLink;
  const approval = await draftOf(app, id);
  await change(app, "delete", { id });
  assert.equal((await visit(app, last.url)).status, 404);
  assert.equal((await get(app, again)).status, 404);
  assert.equal((await get(app, `/spaces/public/draft?id=${id}`)).status, 404);
  const recovered = await change(app, "recover", { id });
  assert.equal("publicLink" in recovered || "published" in recovered, false);
  assert.equal((await visit(app, last.url)).status, 404);
  const { version, digest } = approval;
  assert.equal((await post(app, "public/publish", { id, approve: true, version, digest })).status, 409);

  await approve(app, id);
  await change(app, "delete", { id });
  assert.equal((await post(app, "purge", { id })).status, 200);
  assert.deepEqual(blobs(), []);
});

test("switching the option off hides the page, and its link can still be ended", async (t) => {
  const { open } = fixture(t);
  let app = await open();
  const { id } = await make(app);
  const { url } = (await approve(app, id)).publicLink;
  app = await open({});
  assert.equal((await visit(app, url)).status, 404);
  const { item } = await (await get(app, `/spaces/item?id=${id}`)).json();
  assert.equal(item.publicLink.version, 1);
  assert.equal(item.publicLink.url, undefined);
  await change(app, "public/revoke", { id });
  app = await open();
  assert.equal((await visit(app, url)).status, 404);
});

test("a damaged page is not shown, and no token reaches the log", async (t) => {
  const lines: string[] = [];
  for (const name of ["log", "warn", "error"] as const)
    t.mock.method(console, name, (...args: unknown[]) => lines.push(args.join(" ")));
  const { open, disk, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const { publicLink } = await approve(app, id);
  assert.equal((await visit(app, publicLink.url)).status, 200);
  const page = blobs().find((name) => readFileSync(join(disk, name), "utf8").startsWith("<!doctype html>"));
  writeFileSync(join(disk, page!), "<script>changed</script>");
  const damaged = await visit(app, publicLink.url);
  assert.equal(damaged.status, 404);
  assert.doesNotMatch(damaged.html, /changed/);
  const log = lines.join("\n");
  assert.match(log, new RegExp(`${id} is damaged`));
  assert.ok(!log.includes(publicLink.url.split("=")[1]));
});

test("no tool can make a page public or see its link", async (t) => {
  let names: string[] = [];
  const looking: Plugin = async (zorro, options) => {
    const parts = await spaces(zorro, options);
    names = parts.extension?.tools?.map((tool) => tool.name) ?? [];
    return parts;
  };
  await fixture(t, looking).open();
  assert.ok(names.includes("space_save"));
  assert.deepEqual(
    names.filter((name) => /publi|share|link|approve|rotate|revoke/.test(name)),
    [],
  );
});

const PIXEL = "data:image/png;base64,iVBORw0KGgo=";
const built = (html: string, css = "", js = "") => staticPage({ html, css, js }, "T");

test("the static subset covers ordinary pages and is written out cleanly", () => {
  const html = `<H1 ID=top class='a "b"'>Tea &amp; cake > all</H1>
<p style="color: red">One<br/>two</p><a href="#top">Up</a><img src="${PIXEL}" alt="Dot" width=1>
<table><tr><td colspan="2">x</td></tr></table><details open><summary aria-label="More">m</summary>n</details>`;
  const css = "@media (max-width: 600px) { h1 { color: red } } /* note */ @keyframes a { to { opacity: 0 } }";
  const page = built(html, css);
  assert.ok(typeof page === "string", JSON.stringify(page));
  assert.ok(page.includes('<h1 id="top" class="a &quot;b&quot;">Tea &amp; cake &gt; all</h1>'));
  assert.ok(page.includes('<p style="color: red">One<br>two</p><a href="#top">Up</a>'));
  assert.ok(page.includes(`<img src="${PIXEL}" alt="Dot" width="1">`));
  assert.ok(page.includes('<details open="">'));
  assert.ok(page.includes("@media") && !page.includes("note"));

  const named = staticPage({ html: "x", css: "", js: "" }, "</title><script>alert(1)</script>");
  assert.ok(typeof named === "string" && !named.includes("<script"));
});

test("anything outside the static subset is refused, never quietly removed", () => {
  const html = [
    "<script>x</script>",
    "<SCRIPT src=x></SCRIPT>",
    "<style>p{}</style>",
    "<iframe></iframe>",
    "<object></object>",
    "<form><input></form>",
    "<button>x</button>",
    "<svg><script>x</script></svg>",
    "<math></math>",
    "<video></video>",
    "<template></template>",
    "<link rel=stylesheet>",
    '<meta http-equiv="refresh" content="0;url=x">',
    '<base href="/">',
    "<body></body>",
    "<my-element></my-element>",
    '<p onclick="x()">x</p>',
    "<img src=x onerror=x>",
    '<p data-note="x">x</p>',
    '<a href="https://example.com">x</a>',
    '<a href="javascript:x">x</a>',
    '<a href="&#35;x">x</a>',
    '<a href="//example.com">x</a>',
    '<a href="#x" target="_top">x</a>',
    '<img src="https://example.com/x.png">',
    '<img src="data:image/svg+xml;base64,AAAA">',
    '<img src="data:text/html;base64,AAAA">',
    '<p style="background: url(x)">x</p>',
    '<p style="background: u&#114;l(x)">x</p>',
    '<p id="a" id="b">x</p>',
    "<p>x",
    "x</p>",
    "<b><i>x</b></i>",
    "<div/>",
    "<p",
    '<p title="x>y</p>',
    "a < b",
    "<!doctype html>",
    "<![CDATA[x]]>",
    "<!-- x",
    "x\u0000y",
  ];
  const css = [
    "@import 'x';",
    "@font-face { font-family: x }",
    "p { background: url(https://example.com/x) }",
    "p { background: URL('x') }",
    "p { background: -webkit-image-set('x' 1x) }",
    "p { background: \\75rl(x) }",
    "p { } </style><script>x</script>",
    "p { } /* x",
  ];
  const attempts = [
    ...html.map((source) => ({ source, page: built(source) })),
    ...css.map((source) => ({ source, page: built("<p>x</p>", source) })),
    { source: "JavaScript", page: built("<p>x</p>", "", "x()") },
  ];
  for (const { source, page } of attempts) {
    assert.ok(typeof page !== "string", source);
    assert.equal(page.status, 422, source);
  }
  const large = built("&".repeat(MAX_SOURCE));
  assert.ok(typeof large !== "string" && large.status === 413);
});

test("an unsupported draft tells why, and leaves the public page as it was", async (t) => {
  const { open, blobs } = fixture(t);
  const app = await open();
  const { id } = await make(app);
  const { publicLink } = await approve(app, id);
  await change(app, "save", { id, js: "zorro.save(1)" });
  const files = blobs().length;
  const response = await get(app, `/spaces/public/draft?id=${id}`);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /uses JavaScript/);
  const approval = { id, approve: true, version: 2, digest: "0".repeat(64) };
  assert.equal((await post(app, "public/publish", approval)).status, 422);
  assert.equal(blobs().length, files);
  assert.match((await visit(app, publicLink.url)).html, /Oslo/);
});
