import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Script } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createNetwork } from "../plugins/network/index.ts";
import { fingerprint, MAX_PACKAGE, newId, newKeys, pack, unpack } from "../plugins/network/package.ts";
import { MAX_ATTEMPTS, MAX_CONTENT, Network, type View } from "../plugins/network/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Zorro } from "../src/plugin.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CODE = /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

type Person = Awaited<ReturnType<ReturnType<typeof world>["person"]>>;

/** Separate Zorros with a common clock. Any network request fails the test. */
function world(t: TestContext) {
  const time = { now: Date.UTC(2030, 0, 1) };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    requests.push(String(input));
    throw new Error("There is no network here");
  });
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    assert.deepEqual(requests, []);
  });

  const person = async () => {
    const home = mkdtempSync(join(tmpdir(), "zorro-network-"));
    const faux = fauxProvider({ provider: "local", models: [{ id: "plain", input: ["text"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const config: Config = {
      owner: "Unshared Owner",
      timezone: "UTC",
      port: 7800,
      model: "local/plain",
      thinking: "off",
      providers: {},
      plugins: {},
    };
    const start = () =>
      openZorro({
        config,
        home,
        models,
        persona: "test",
        plugins: { network: createNetwork(() => time.now) },
      });
    let app = await start();
    cleanups.push(async () => {
      await app.close();
      rmSync(home, { recursive: true, force: true });
    });
    const get = (path: string) => app.fetch(new Request(`http://localhost${path}`));
    const post = (path: string, body: unknown, type = "application/json") =>
      app.fetch(
        new Request(`http://localhost/network/${path}`, {
          method: "POST",
          headers: { "content-type": type },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      );
    return {
      get,
      post,
      /** A change that must succeed. Returns the id of what it was about. */
      async change(path: string, body: object): Promise<string> {
        const response = await post(path, body);
        const text = await response.text();
        assert.equal(response.status, 200, `${path}: ${text}`);
        return (JSON.parse(text) as { id: string }).id;
      },
      /** A change that must be refused in words. */
      async refused(path: string, body: unknown, reason: RegExp, status = 400) {
        const response = await post(path, body);
        const { error } = (await response.json()) as { error: string };
        assert.match(error, reason);
        assert.equal(response.status, status, error);
      },
      async view(query = ""): Promise<View> {
        return (await (await get(`/network/state?q=${encodeURIComponent(query)}`)).json()) as View;
      },
      /** Everything the plugin has stored. */
      stored: async () => JSON.stringify(await app.zorro.harness.snapshot(Network, app.zorro.ctx)),
      async restart() {
        await app.close();
        app = await start();
      },
    };
  };
  return { time, person };
}

const pendingLink = async (person: Person, id: string) => {
  const link = (await person.view()).connecting.find((each) => each.id === id);
  assert.ok(link, "The connection is not pending");
  return link;
};
const inviteFrom = async (person: Person, name: string, hours = 24) => {
  const id = await person.change("invite", { name, note: "", hours });
  return { id, invitation: (await pendingLink(person, id)).package! };
};
const replyFrom = async (person: Person, name: string, invitation: string) => {
  const id = await person.change("import", { package: invitation });
  await person.change("accept", { id, name, note: "" });
  return (await pendingLink(person, id)).package!;
};
/** Goes through the whole exchange. */
async function connect(inviter: Person, inviterName: string, guest: Person, guestName: string) {
  const { id, invitation } = await inviteFrom(inviter, inviterName);
  await inviter.change("import", { package: await replyFrom(guest, guestName, invitation) });
  await guest.change("confirm", { id, code: (await pendingLink(inviter, id)).say });
  await inviter.change("confirm", { id, code: (await pendingLink(guest, id)).say });
  const contact = (await inviter.view()).contacts.find((each) => each.id === id);
  await guest.change("confirm", { id, code: contact!.say });
  return id;
}
/** Drafts and approves an item, and returns its package. */
async function share(from: Person, link: string, item: { title: string; content: string; days?: number }) {
  const id = await from.change("share", { id: link, use: "read", days: 7, ...item });
  await from.change("share/approve", { id });
  return { id, package: (await from.view()).shared.find((each) => each.id === id)!.package! };
}

test("two owners are connected only after all three codes, whatever restarts in between", async (t) => {
  const { person } = world(t);
  const [ada, ben, eve] = [await person(), await person(), await person()];

  const id = await ada.change("invite", { name: "Ada", note: "Climbing friend", hours: 24 });
  const invitation = (await pendingLink(ada, id)).package!;
  // Only what was typed for the other side is inside.
  assert.deepEqual(Object.keys(unpack(invitation).payload).sort(), [
    "box",
    "expiresAt",
    "id",
    "name",
    "sign",
  ]);
  assert.equal(unpack(invitation).payload.name, "Ada");
  assert.doesNotMatch(JSON.stringify(unpack(invitation).payload), /Unshared|Climbing/);
  await ada.restart();

  // Mail programs wrap long lines.
  await ben.change("import", { package: `\n ${invitation.replace(/(.{70})/g, "$1\r\n")} \n` });
  const received = await pendingLink(ben, id);
  assert.deepEqual([received.status, received.name, received.package], ["received", "Ada", undefined]);
  await ben.restart();
  await ben.change("accept", { id, name: "Ben", note: "" });
  const reply = (await pendingLink(ben, id)).package!;
  assert.deepEqual(Object.keys(unpack(reply).payload).sort(), ["box", "id", "invite", "name", "sign"]);

  await ada.change("import", { package: reply });
  await ada.restart();
  const first = (await pendingLink(ada, id)).say!;
  assert.match(first, CODE);
  // Ben is not told any code before he entered the first one.
  assert.equal((await pendingLink(ben, id)).say, undefined);
  await ben.refused(
    "share",
    { id, title: "Early", content: "x", use: "read", days: 1 },
    /no longer open/,
    409,
  );

  await ben.change("confirm", { id, code: ` ${first.toLowerCase().replaceAll("-", " ")} ` });
  await ben.restart();
  const second = (await pendingLink(ben, id)).say!;
  assert.match(second, CODE);
  assert.equal((await ben.view()).total, 0);

  await ada.change("confirm", { id, code: second });
  await ada.restart();
  const last = (await ada.view()).contacts[0]!.say!;
  assert.equal(new Set([first, second, last]).size, 3);
  assert.equal((await ben.view()).total, 0);
  await ben.change("confirm", { id, code: last });
  await ben.restart();
  const [atAda, atBen] = [(await ada.view()).contacts, (await ben.view()).contacts];
  assert.deepEqual([atAda[0]!.name, atAda[0]!.note, atBen[0]!.name], ["Ben", "Climbing friend", "Ada"]);

  // The invitation is used up on every side, also for someone who kept a copy.
  await ada.refused("import", { package: reply }, /only once/, 409);
  await ada.refused("import", { package: invitation }, /your own/, 409);
  await ben.refused("import", { package: invitation }, /already used/, 409);
  await ada.refused("import", { package: await replyFrom(eve, "Ben", invitation) }, /only once/, 409);
});

test("someone in between cannot make the codes match, and guessing stops the connection", async (t) => {
  const { person } = world(t);
  const [ada, ben, eve] = [await person(), await person(), await person()];
  // Eve answers Ada as Ben, and invites Ben as Ada.
  const fromAda = await inviteFrom(ada, "Ada");
  await ada.change("import", { package: await replyFrom(eve, "Ben", fromAda.invitation) });
  const fromEve = await inviteFrom(eve, "Ada");
  await eve.change("import", { package: await replyFrom(ben, "Ben", fromEve.invitation) });

  const code = (await pendingLink(ada, fromAda.id)).say;
  await ben.refused("confirm", { id: fromEve.id, code }, /does not match/);
  await ben.restart();
  for (let tries = 2; tries < MAX_ATTEMPTS; tries++)
    await ben.refused("confirm", { id: fromEve.id, code: "0000-0000-0000" }, /does not match/);
  assert.match(await ben.stored(), /Secret/);
  await ben.refused("confirm", { id: fromEve.id, code: 7 }, /Too many wrong codes/);
  assert.deepEqual((await ben.view()).connecting, []);
  assert.doesNotMatch(await ben.stored(), /Secret/);
  // Even the right code comes too late.
  const right = (await pendingLink(eve, fromEve.id)).say;
  await ben.refused("confirm", { id: fromEve.id, code: right }, /no longer open/, 409);
});

test("changed and forged packages are refused", async (t) => {
  const { person } = world(t);
  const [ada, ben] = [await person(), await person()];
  const { id, invitation } = await inviteFrom(ada, "Ada");
  const [prefix, type, body, signature] = invitation.split(".");
  const payload = unpack(invitation).payload;
  const renamed = Buffer.from(JSON.stringify({ ...payload, name: "Someone else" })).toString("base64url");
  for (const text of [
    "hello",
    `${prefix}.${type}.${body}`,
    `${prefix}.${type}.${renamed}.${signature}`,
    `${prefix}.reply.${body}.${signature}`,
    `${prefix}.${type}.bnVsbA.${signature}`,
    invitation.slice(0, -20),
  ])
    await ben.refused("import", { package: text }, /not a complete|does not belong/);

  const keys = newKeys();
  const own = { sign: keys.sign, box: keys.box };
  const reply = { id, name: "Ben", ...own, invite: "another copy" };
  await ada.refused("import", { package: pack("reply", reply, keys) }, /different copy/);
  // A box key for which every secret is the same.
  const weak = { ...reply, box: "A".repeat(43), invite: fingerprint(invitation) };
  await ada.refused("import", { package: pack("reply", weak, keys) }, /not a complete/);
  const lasting = { id: newId(), name: "Eve", ...own, expiresAt: Date.UTC(2090, 0, 1) };
  await ben.refused("import", { package: pack("invite", lasting, keys) }, /dates/);
  const disguised = { ...lasting, name: "Eve\u202eadA", expiresAt: payload.expiresAt };
  await ben.refused("import", { package: pack("invite", disguised, keys) }, /control characters/);

  // None of it used up the real invitation.
  await ada.change("import", { package: await replyFrom(ben, "Ben", invitation) });
});

test("invitations expire, and can be cancelled or rejected, for good", async (t) => {
  const { time, person } = world(t);
  const [ada, ben] = [await person(), await person()];

  const short = await inviteFrom(ada, "Ada", 1);
  const late = await replyFrom(ben, "Ben", short.invitation);
  time.now += HOUR;
  await ada.refused("import", { package: late }, /expired/, 409);
  await ada.restart();
  assert.deepEqual([(await ada.view()).connecting, (await ben.view()).connecting], [[], []]);
  for (const each of [ada, ben]) assert.doesNotMatch(await each.stored(), /Secret/);
  assert.match((await ada.view()).history[0]!.text, /expired/);

  const cancelled = await inviteFrom(ada, "Ada");
  const answer = await replyFrom(ben, "Ben", cancelled.invitation);
  await ada.change("end", { id: cancelled.id });
  await ada.refused("import", { package: answer }, /cancelled/, 409);
  await ada.refused("end", { id: cancelled.id }, /no longer open/, 409);

  const unwanted = await inviteFrom(ada, "Ada");
  await ben.change("import", { package: unwanted.invitation });
  await ben.change("end", { id: unwanted.id });
  await ben.restart();
  await ben.refused("import", { package: unwanted.invitation }, /already used/, 409);
  await ben.refused("accept", { id: unwanted.id, name: "Ben" }, /no longer open/, 409);

  // The memory of an invitation outlives the invitation, and is then cleared.
  time.now += 8 * DAY;
  await ben.refused("import", { package: unwanted.invitation }, /already used/, 409);
  time.now += 100 * DAY;
  await ben.refused("import", { package: unwanted.invitation }, /expired/);
  await ben.view();
  assert.equal(JSON.parse(await ben.stored()).links[unwanted.id], undefined);
});

test("an item reaches one contact, only after approval and with exactly its terms", async (t) => {
  const { time, person } = world(t);
  const [ada, ben, cleo] = [await person(), await person(), await person()];
  const withBen = await connect(ada, "Ada", ben, "Ben");
  await connect(ada, "Ada", cleo, "Cleo");

  const id = await ada.change("share", {
    id: withBen,
    title: "Hut list",
    content: "First hut\nSecond hut",
    use: "assist",
    days: 7,
  });
  const [drafted] = (await ada.view()).waiting;
  assert.deepEqual([drafted!.status, drafted!.with, drafted!.package], ["draft", "Ben", undefined]);
  await ada.restart();
  await ada.change("share/approve", { id });
  await ada.refused("share/approve", { id }, /no longer open/, 409);
  const text = (await ada.view()).shared[0]!.package!;
  // The package shows neither the text nor its title to anyone else.
  assert.deepEqual(Object.keys(unpack(text).payload).sort(), ["data", "id", "iv", "key"]);
  assert.doesNotMatch(JSON.stringify(unpack(text).payload), /hut/i);
  await cleo.refused("import", { package: text }, /not from anyone/);
  await ada.refused("import", { package: text }, /not made by/);

  await ben.change("import", { package: text });
  const [offered] = (await ben.view()).waiting;
  assert.deepEqual(
    [offered!.title, offered!.content, offered!.use, offered!.expiresAt, offered!.with],
    ["Hut list", "First hut\nSecond hut", "assist", time.now + 7 * DAY, "Ada"],
  );
  assert.deepEqual((await ben.view()).received, []);
  await ben.change("share/accept", { id });
  await ben.restart();
  assert.equal((await ben.view()).received[0]!.content, "First hut\nSecond hut");
  await ben.refused("import", { package: text }, /already imported/, 409);

  // A rejected item is erased and stays out. A cancelled draft never becomes a package.
  const second = await share(ada, withBen, { title: "Unwanted", content: "Reject me" });
  await ben.change("import", { package: second.package });
  await ben.change("share/end", { id: second.id });
  assert.doesNotMatch(await ben.stored(), /Reject me/);
  await ben.refused("import", { package: second.package }, /already imported/, 409);
  const third = await ada.change("share", {
    id: withBen,
    title: "No",
    content: "Never",
    use: "read",
    days: 1,
  });
  await ada.change("share/end", { id: third });
  await ada.refused("share/approve", { id: third }, /no longer open/, 409);
  assert.doesNotMatch(await ada.stored(), /Never/);

  // At the end of its time an item is gone on both sides.
  time.now += 7 * DAY;
  await ben.restart();
  for (const each of [ada, ben]) {
    const { shared, received } = await each.view();
    assert.deepEqual([shared, received], [[], []]);
    assert.doesNotMatch(await each.stored(), /First hut/);
  }
});

test("revoking an item needs the notice to reach the other side, in either order", async (t) => {
  const { time, person } = world(t);
  const [ada, ben] = [await person(), await person()];
  const link = await connect(ada, "Ada", ben, "Ben");

  const known = await share(ada, link, { title: "Plan", content: "Old plan" });
  await ben.change("import", { package: known.package });
  await ben.change("share/accept", { id: known.id });
  await ada.change("share/end", { id: known.id });
  assert.doesNotMatch(await ada.stored(), /Old plan/);
  // Ben has not heard of it yet, and the page must not pretend otherwise.
  assert.equal((await ben.view()).received.length, 1);
  await ada.restart();
  const [notice] = (await ada.view()).notices;
  assert.equal(notice!.with, "Ben");
  await ben.change("import", { package: notice!.package });
  assert.deepEqual((await ben.view()).received, []);
  assert.doesNotMatch(await ben.stored(), /Old plan/);
  await ada.change("dismiss", { id: known.id });
  assert.deepEqual((await ada.view()).notices, []);

  const early = await share(ada, link, { title: "Late", content: "Arrives after its notice" });
  await ada.change("share/end", { id: early.id });
  await ben.change("import", { package: (await ada.view()).notices[0]!.package });
  await ben.refused("import", { package: early.package }, /withdrawn/, 409);

  const old = await share(ada, link, { title: "Old", content: "Too late", days: 1 });
  time.now += DAY;
  await ben.refused("import", { package: old.package }, /expired/);
});

test("ending a connection erases its keys and stops everything open", async (t) => {
  const { person } = world(t);
  const [ada, ben] = [await person(), await person()];
  const link = await connect(ada, "Ada", ben, "Ben");
  const kept = await share(ada, link, { title: "Kept", content: "Accepted before" });
  await ben.change("import", { package: kept.package });
  await ben.change("share/accept", { id: kept.id });
  const open = await share(ada, link, { title: "Open", content: "Never opened" });
  const back = await share(ben, link, { title: "Back", content: "From Ben" });

  await ada.change("end", { id: link });
  await ada.restart();
  const { total, shared, notices } = await ada.view();
  assert.deepEqual([total, shared, notices.length], [0, [], 1]);
  assert.doesNotMatch(await ada.stored(), /Secret|Never opened/);
  await ada.refused("import", { package: back.package }, /not from anyone/);
  await ada.refused("share", { id: link, title: "x", content: "x", use: "read", days: 1 }, /no longer/, 409);

  assert.equal((await ben.view()).total, 1);
  await ben.change("import", { package: notices[0]!.package });
  const after = await ben.view();
  assert.deepEqual([after.total, after.received, after.shared], [0, [], []]);
  assert.doesNotMatch(await ben.stored(), /Secret|Accepted before|From Ben/);
  await ben.refused("import", { package: open.package }, /not from anyone/);
});

test("contacts are found by name and private note", async (t) => {
  const { person } = world(t);
  const [ada, ben, cleo] = [await person(), await person(), await person()];
  await connect(ben, "Ben", ada, "Ada");
  const { id, invitation } = await inviteFrom(cleo, "Cleo");
  await ada.change("import", { package: invitation });
  await ada.change("accept", { id, name: "Ada", note: "Book club" });
  await cleo.change("import", { package: (await pendingLink(ada, id)).package });
  await ada.change("confirm", { id, code: (await pendingLink(cleo, id)).say });
  await cleo.change("confirm", { id, code: (await pendingLink(ada, id)).say });
  await ada.change("confirm", { id, code: (await cleo.view()).contacts[0]!.say });

  const names = async (query: string) => (await ada.view(query)).contacts.map(({ name }) => name);
  assert.deepEqual(await names(""), ["Ben", "Cleo"]);
  assert.deepEqual(await names(" be"), ["Ben"]);
  assert.deepEqual(await names("CLUB cleo"), ["Cleo"]);
  assert.deepEqual(await names("club ben"), []);
  assert.equal((await ada.view("nobody")).total, 2);
});

test("input is checked and refusals change nothing", async (t) => {
  const { person } = world(t);
  const [ada, ben] = [await person(), await person()];
  const link = await connect(ada, "Ada", ben, "Ben");
  const before = await ada.stored();
  const invitation = { name: "Ada", note: "", hours: 24 };
  const item = { id: link, title: "Title", content: "Text", use: "read", days: 7 };

  assert.equal((await ada.post("invite", invitation, "text/plain")).status, 400);
  assert.equal((await ada.post("invite", "[]")).status, 400);
  assert.equal((await ada.post("import", { package: "x".repeat(MAX_PACKAGE * 2) })).status, 400);
  await ada.refused("invite", { ...invitation, name: " " }, /Enter the name/);
  await ada.refused("invite", { ...invitation, name: "two\nlines" }, /one line/);
  await ada.refused("invite", { ...invitation, name: "x".repeat(61) }, /under 60/);
  await ada.refused("invite", { ...invitation, hours: 100_000 }, /how long/);
  await ada.refused("share", { ...item, use: "anything" }, /what they may do/);
  await ada.refused("share", { ...item, days: "7" }, /how long/);
  await ada.refused("share", { ...item, content: "x".repeat(MAX_CONTENT + 1) }, /under 10,000/);
  for (const id of ["__proto__", "constructor", undefined, 5, newId()])
    await ada.refused("share", { ...item, id }, /no longer open/, 409);
  assert.equal(await ada.stored(), before);

  // The longest text fits into a package, also in a script that takes three bytes per character.
  const longest = await share(ada, link, { title: "Long", content: "語".repeat(MAX_CONTENT) });
  await ben.change("import", { package: longest.package });
  assert.equal((await ben.view()).waiting[0]!.content.length, MAX_CONTENT);
});

test("the page is self-contained and the model gets nothing", async (t) => {
  const { person } = world(t);
  const response = await (await person()).get("/network");
  const page = await response.text();
  assert.match(response.headers.get("content-type")!, /^text\/html/);
  assert.match(page, /name="viewport"/);
  assert.doesNotMatch(page, /https?:|<script src|<link/);
  for (const id of [
    "invite",
    "import",
    "pending",
    "contacts",
    "search",
    "shared",
    "received",
    "history",
    "sheet",
  ])
    assert.match(page, new RegExp(`id="${id}"`));
  assert.match(page, /Zorro sends nothing/);
  const script = page.match(/<script>(.*)<\/script>/s)![1]!;
  new Script(script);
  const hash = createHash("sha256").update(script).digest("base64");
  const policy = response.headers.get("content-security-policy")!;
  assert.ok(policy.includes(`'sha256-${hash}'`));
  assert.match(policy, /default-src 'none'.*connect-src 'self'/);

  const parts = await createNetwork()({} as Zorro, {});
  assert.deepEqual([parts.extension, parts.privateExtension], [undefined, undefined]);
});
