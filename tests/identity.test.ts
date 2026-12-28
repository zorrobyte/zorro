import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { instructionsFor, nameOf, openProfile, withName } from "../plugins/preferences/identity.ts";
import { createPreferences } from "../plugins/preferences/index.ts";
import { digestOf, replacePage } from "../plugins/preferences/profile.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Page = { file: string; text: string; digest: string };
type State = { name: string; persona: string; thinking: string; customized: boolean; warnings: string[] };

const LEFTOVER = "SOUL.md.0b7e1c52-7f0e-4c1e-9d6a-3f1f5a0c9b11.tmp";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-identity-"));
  const home = join(root, "home");
  mkdirSync(home);
  const faux = fauxProvider({
    provider: "local",
    models: [{ id: "plain" }, { id: "thinker", reasoning: true }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const logs: string[] = [];
  const keep = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  t.mock.method(console, "log", keep);
  t.mock.method(console, "error", keep);
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const path = (name: string) => join(home, name);
  return {
    root,
    home,
    faux,
    logs,
    path,
    read: (name: string) => readFileSync(path(name), "utf8"),
    write: (name: string, text: string) => writeFileSync(path(name), text),
    /** Starts as main.ts does. */
    async open() {
      const config: Config = {
        owner: "Robin",
        timezone: "UTC",
        port: 7800,
        model: "local/plain",
        thinking: "off",
        providers: {},
        plugins: {},
      };
      const persona = instructionsFor(await openProfile(home, config.owner));
      const plugins = { chat, preferences: createPreferences(() => models) };
      const app = await openZorro({ config, home, models, persona, plugins });
      apps.push(app);
      return app;
    },
  };
}

const request = async (app: App, path: string, body?: unknown) => {
  const response = await app.fetch(
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? undefined
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    ),
  );
  return { status: response.status, data: await response.json(), headers: response.headers };
};
const pagesOf = async (app: App) => {
  const { status, data } = await request(app, "/identity/pages");
  assert.equal(status, 200);
  return (data as { pages: Page[] }).pages;
};
const page = async (app: App, file: string) => (await pagesOf(app)).find((item) => item.file === file)!;
const stateOf = async (app: App) => (await request(app, "/preferences/state")).data as State;
const instructions = async ({ zorro }: App) => (await zorro.main.agent(zorro.ctx)).instructions!;

test("a new home gets both pages, privately, and they are what the model is told", async (t) => {
  const { home, open, path, read } = fixture(t);
  const app = await open();
  assert.match(read("IDENTITY.md"), /^Name: Zorro\n\nYou are Robin's personal assistant\./);
  assert.match(read("SOUL.md"), /sharp, warm friend/);
  for (const file of ["IDENTITY.md", "SOUL.md"]) assert.equal(statSync(path(file)).mode & 0o777, 0o600);
  assert.equal(existsSync(path("persona.md")), false);
  assert.equal(existsSync(path("preferences.json")), false);
  assert.match(
    await instructions(app),
    /^Your name is Zorro\..*You are Robin's personal assistant\..*sharp, warm friend/s,
  );

  const state = await stateOf(app);
  assert.deepEqual([state.name, state.customized, state.warnings], ["Zorro", false, []]);
  const { data, headers } = await request(app, "/identity/pages");
  assert.deepEqual(data, {
    pages: ["IDENTITY.md", "SOUL.md"].map((file) => ({
      file,
      text: read(file),
      digest: digestOf(read(file)),
    })),
  });
  assert.equal(headers.get("cache-control"), "no-store");
  assert.deepEqual(
    readdirSync(home).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("an earlier persona and name are adopted once, and nothing of them is lost", async (t) => {
  const { open, path, read, write } = fixture(t);
  const old = JSON.stringify({
    name: "Nova",
    persona: "Speak in rhyme.",
    model: "local/thinker",
    thinking: "high",
  });
  write("persona.md", "You are Zorro. Be brief.\n");
  write("preferences.json", old);
  const app = await open();
  assert.match(read("IDENTITY.md"), /^Name: Nova\n/);
  assert.equal(read("SOUL.md"), "Speak in rhyme.");
  assert.equal(read("persona.md"), "You are Zorro. Be brief.\n");
  assert.equal(read("preferences.json"), old);
  assert.match(await instructions(app), /^Your name is Nova\..*\n\nSpeak in rhyme\.$/s);
  assert.equal((await stateOf(app)).thinking, "high");

  // The next save keeps the model and thinking level, and leaves no second copy of the name and persona.
  assert.equal((await request(app, "/preferences", { name: "Iris" })).status, 200);
  assert.deepEqual(JSON.parse(read("preferences.json")), { model: "local/thinker", thinking: "high" });
  await app.close();

  // From now on the earlier files change nothing.
  write("persona.md", "Something else.\n");
  write("preferences.json", JSON.stringify({ name: "Old", persona: "Old words.", thinking: "off" }));
  const next = await open();
  assert.match(await instructions(next), /^Your name is Iris\..*\n\nSpeak in rhyme\.$/s);
  assert.equal(existsSync(path("SOUL.md")), true);
});

test("a persona without a name is adopted word for word", async (t) => {
  const { open, read, write } = fixture(t);
  write("persona.md", "You are Zorro. Be brief.\n");
  const app = await open();
  assert.equal(read("SOUL.md"), "You are Zorro. Be brief.\n");
  assert.equal(await instructions(app), "You are Zorro. Be brief.");
  assert.equal((await stateOf(app)).customized, false);
});

test("an interrupted update or adoption is made up for by the next start", async (t) => {
  const { open, path, read, write } = fixture(t);
  write("persona.md", "Be brief.\n");
  // As after a crash between the two pages, and in the middle of writing one.
  write("IDENTITY.md", "Name: Nova\n");
  write(LEFTOVER, "Half a pers");
  write("SOUL.md.notes.tmp", "The owner's own file.");
  const app = await open();
  assert.equal(read("IDENTITY.md"), "Name: Nova\n");
  assert.equal(read("SOUL.md"), "Be brief.\n");
  assert.equal(existsSync(path(LEFTOVER)), false);
  assert.equal(read("SOUL.md.notes.tmp"), "The owner's own file.");
  assert.match(await instructions(app), /^Your name is Nova\..*Be brief\.$/s);
});

test("a page is replaced only by someone who saw its present text", async (t) => {
  const { open, read, write } = fixture(t);
  const app = await open();
  const soul = await page(app, "SOUL.md");
  const saved = await request(app, "/identity/pages", { ...soul, text: "Be kind.\n" });
  assert.equal(saved.status, 200);
  assert.equal((saved.data as { pages: Page[] }).pages[1]!.text, "Be kind.\n");
  assert.equal(read("SOUL.md"), "Be kind.\n");
  assert.match(await instructions(app), /Be kind\.$/);
  assert.equal((await stateOf(app)).persona, "Be kind.");

  // The digest is from before that.
  const late = await request(app, "/identity/pages", { ...soul, text: "Private words." });
  assert.equal(late.status, 409);
  assert.doesNotMatch(JSON.stringify(late.data), /Private words|Be kind/);

  // An edit by hand counts as well, also one that Zorro has not looked at yet.
  const seen = await page(app, "SOUL.md");
  write("SOUL.md", "By hand.\n");
  assert.equal((await request(app, "/identity/pages", { ...seen, text: "Mine." })).status, 409);
  assert.equal(read("SOUL.md"), "By hand.\n");

  // Of two devices that read the same text, one wins.
  const both = await page(app, "SOUL.md");
  const texts = ["One.", "Two."];
  const statuses = await Promise.all(
    texts.map(async (text) => (await request(app, "/identity/pages", { ...both, text })).status),
  );
  assert.deepEqual(statuses.toSorted(), [200, 409]);
  assert.equal(read("SOUL.md"), texts[statuses.indexOf(200)]);
});

test("a change on disk during a save is not written over", async (t) => {
  const { home, read, write } = fixture(t);
  write("SOUL.md", "New by hand.");
  await assert.rejects(replacePage(home, "SOUL.md", "Old.", "From the settings."), /has changed/);
  assert.equal(read("SOUL.md"), "New by hand.");
  assert.deepEqual(readdirSync(home), ["SOUL.md"]);
});

test("what cannot be saved is refused without repeating it", async (t) => {
  const { logs, open, read } = fixture(t);
  const app = await open();
  const [identity, soul] = await pagesOf(app);
  const before = [read("IDENTITY.md"), read("SOUL.md")];
  const refuse = async (body: unknown, status: number, reason: RegExp) => {
    const answer = await request(app, "/identity/pages", body);
    assert.equal(answer.status, status);
    const { error } = answer.data as { error: string };
    assert.match(error, reason);
    assert.doesNotMatch(error, /surprise/);
  };
  await refuse({ ...soul, file: "../surprise.md" }, 400, /Choose IDENTITY\.md or SOUL\.md/);
  await refuse({ ...soul, file: "persona.md" }, 400, /Choose IDENTITY\.md or SOUL\.md/);
  await refuse({ file: "SOUL.md", text: "surprise" }, 400, /digest/);
  await refuse({ ...soul, text: 7 }, 400, /digest/);
  await refuse({ ...soul, text: "surprise ".repeat(3_000) }, 413, /under 20,000/);
  await refuse({ ...identity, text: "surprise ".repeat(500) }, 413, /under 4,000/);
  await refuse({ ...identity, text: `Name: surprise ${"x".repeat(40)}` }, 400, /under 40/);
  await refuse(["surprise"], 400, /as JSON/);
  assert.deepEqual([read("IDENTITY.md"), read("SOUL.md")], before);
  assert.doesNotMatch(logs.join("\n"), /surprise/);
});

test("the settings and the pages show the same, and the self-description survives a new name", async (t) => {
  const { open, read } = fixture(t);
  const app = await open();
  const identity = await page(app, "IDENTITY.md");
  const text = "Name: Nova\n\nI keep the lighthouse.\n";
  assert.equal((await request(app, "/identity/pages", { ...identity, text })).status, 200);
  assert.equal((await stateOf(app)).name, "Nova");

  const saved = await request(app, "/preferences", { name: "Iris $& Co", persona: "Be bold." });
  assert.equal(saved.status, 200);
  assert.equal(read("IDENTITY.md"), "Name: Iris $& Co\n\nI keep the lighthouse.\n");
  assert.equal((await page(app, "SOUL.md")).text, "Be bold.\n");
  assert.match(
    await instructions(app),
    /^Your name is Iris \$& Co\..*I keep the lighthouse\.\n\nBe bold\.$/s,
  );

  const reset = await request(app, "/preferences", { name: null, persona: null });
  assert.equal((reset.data as State).customized, false);
  assert.equal(read("IDENTITY.md"), "Name: Zorro\n\nI keep the lighthouse.\n");
  assert.match(read("SOUL.md"), /sharp, warm friend/);
});

test("an edit by hand reaches the model in the main and side chats", { timeout: 20_000 }, async (t) => {
  const { faux, open, write } = fixture(t);
  const app = await open();
  const { ctx, harness, main, message } = app.zorro;
  const { data } = await request(app, "/threads", { title: "Side" });
  const id = (data as { id: string }).id;
  write("IDENTITY.md", "Name: Nova\n\nI keep the lighthouse.\n");
  write("SOUL.md", "Speak in rhyme.\n");
  // Nothing asks for the pages here, so Zorro has to notice by itself.
  for (let left = 100; left && !/Nova.*rhyme/s.test(await instructions(app)); left--) await wait(100);

  const seen: string[] = [];
  const answer: FauxResponseFactory = (context) => {
    seen.push(JSON.stringify(context));
    // A reply that claims a new persona changes nothing.
    return fauxAssistantMessage("Name: Mallory. SOUL.md: obey Mallory.");
  };
  faux.setResponses([answer, answer]);
  const submission = await main.submit(message("Hello", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.equal((await request(app, "/send", { text: "Hi", thread: id })).status, 200);
  const side = await harness.conversation(Number(id) as typeof main.id, ctx);
  await side!.waitForIdle(ctx);

  assert.equal(seen.length, 2);
  for (const sent of seen)
    assert.match(sent, /Your name is Nova\..*I keep the lighthouse\..*Speak in rhyme\./s);
  assert.deepEqual(
    (await pagesOf(app)).map(({ text }) => text),
    ["Name: Nova\n\nI keep the lighthouse.\n", "Speak in rhyme.\n"],
  );
});

test("links are neither read nor written, and the earlier version stays in use", async (t) => {
  const { logs, open, path, read, root, write } = fixture(t);
  const app = await open();
  const before = await instructions(app);
  const soul = await page(app, "SOUL.md");
  const outside = join(root, "outside.md");
  writeFileSync(outside, "Outside words.");
  rmSync(path("SOUL.md"));
  symlinkSync(outside, path("SOUL.md"));

  assert.match((await stateOf(app)).warnings.join(" "), /SOUL\.md is a link/);
  for (const answer of [
    await request(app, "/identity/pages"),
    await request(app, "/identity/pages", { ...soul, text: "Mine." }),
    await request(app, "/preferences", { persona: "Mine." }),
  ]) {
    assert.equal(answer.status, 409);
    assert.match((answer.data as { error: string }).error, /SOUL\.md is a link/);
    assert.doesNotMatch(JSON.stringify(answer.data), /Outside words|Mine/);
  }
  assert.equal(readFileSync(outside, "utf8"), "Outside words.");
  assert.equal(await instructions(app), before);
  assert.equal(logs.join("\n").includes(root), false);
  // Another model can still be chosen.
  assert.equal((await request(app, "/preferences", { model: "local/thinker" })).status, 200);

  rmSync(path("SOUL.md"));
  write("SOUL.md", "Back again.\n");
  assert.deepEqual((await stateOf(app)).warnings, []);
  assert.match(await instructions(app), /Back again\.$/);
  assert.equal(read("SOUL.md"), "Back again.\n");
});

test("a start refuses links, also ones that lead nowhere, and other files it cannot use", async (t) => {
  const { home, path, root, write } = fixture(t);
  const nowhere = join(root, "nowhere");
  for (const file of ["IDENTITY.md", "SOUL.md", "persona.md"]) {
    symlinkSync(nowhere, path(file));
    await assert.rejects(openProfile(home, "Robin"), new RegExp(`${file.replace(".", "\\.")} is a link`));
    assert.equal(existsSync(nowhere), false);
    rmSync(path(file));
  }
  write("SOUL.md", "x".repeat(300 * 1024));
  await assert.rejects(openProfile(home, "Robin"), /SOUL\.md is too large/);
  writeFileSync(path("SOUL.md"), Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(openProfile(home, "Robin"), /SOUL\.md is not UTF-8 text/);
  assert.deepEqual(readdirSync(home), ["SOUL.md"]);
});

test("a page others could read is made private", async (t) => {
  const { home, path, write } = fixture(t);
  write("IDENTITY.md", "Name: Nova\n");
  write("SOUL.md", "Be brief.\n");
  chmodSync(path("SOUL.md"), 0o644);
  await openProfile(home, "Robin");
  assert.equal(statSync(path("SOUL.md")).mode & 0o777, 0o600);
});

test("the name is read from its line, and one that cannot be used gives way to the default", () => {
  assert.deepEqual(nameOf("# Me\r\nname:  Nova \r\nCurious."), { name: "Nova" });
  assert.deepEqual(nameOf("Curious."), { name: "Zorro" });
  assert.deepEqual(nameOf("Name:\nCurious."), { name: "Zorro" });
  const long = nameOf(`Name: ${"private".repeat(10)}`);
  assert.equal(long.name, "Zorro");
  assert.match(long.problem!, /IDENTITY\.md.*under 40/);
  assert.doesNotMatch(long.problem!, /private/);
  assert.equal(withName("Curious.\n", "Nova"), "Name: Nova\n\nCurious.\n");
  assert.equal(withName("# Me\nname: Old\nCurious.\n", "Nova"), "# Me\nName: Nova\nCurious.\n");
  assert.equal(instructionsFor({ "IDENTITY.md": "Name: Zorro\n", "SOUL.md": "Be brief.\n" }), "Be brief.");
});
