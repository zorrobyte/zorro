import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai";
import { readCalendar } from "../plugins/channels/calendar.ts";
import { diff, type Reading, type Seen } from "../plugins/channels/compare.ts";
import channels from "../plugins/channels/index.ts";
import { holdsCode, isSignIn, LEFT_OUT, screened } from "../plugins/channels/private.ts";
import { Channels } from "../plugins/channels/state.ts";
import { eventFrom, type InitiativeEvent } from "../plugins/proactive/policy.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2027-01-02T12:00:00Z");
const LIST = "GOOGLECALENDAR_EVENTS_LIST";

type Raw = Record<string, unknown>;
type Args = Record<string, unknown>;

/** An event as Google lists it. */
const event = (id: string, summary: string, start: string, end: string, more: Raw = {}): Raw => ({
  kind: "calendar#event",
  etag: '"3595720000000000"',
  id,
  status: "confirmed",
  htmlLink: `https://www.google.com/calendar/event?eid=${id}`,
  created: "2026-12-01T08:00:00.000Z",
  updated: "2026-12-01T08:00:00.000Z",
  summary,
  creator: { email: "owner@example.com", self: true },
  organizer: { email: "owner@example.com", self: true },
  start: { dateTime: start, timeZone: "UTC" },
  end: { dateTime: end, timeZone: "UTC" },
  iCalUID: `${id}@google.com`,
  sequence: 0,
  eventType: "default",
  ...more,
});
/** The same, by hours after the start of the simulated clock. */
const at = (id: string, summary: string, from: number, to: number, more: Raw = {}) => {
  const time = (hours: number) => new Date(START + hours * HOUR).toISOString();
  return event(id, summary, time(from), time(to), more);
};
const wrap = (items: Raw[], more: Raw = {}) => ({
  successful: true,
  error: null,
  data: { kind: "calendar#events", summary: "owner@example.com", timeZone: "UTC", items, ...more },
});
const read = (items: Raw[], timezone = "UTC", more: Raw = {}) =>
  readCalendar(async () => wrap(items, more), START, timezone);
const noteOf = (reading: Reading, id: string) => reading.items.find((item) => item.id === id)?.note;
const texts = (previous: Seen[], reading: Reading, since = START, told?: ReadonlySet<string>) =>
  diff(previous, reading, since, START, told).changes.map(({ text }) => text);

test("only events that take up the same time overlap", async () => {
  const guest = (responseStatus: string) => ({
    attendees: [
      { email: "ann@example.com", organizer: true, responseStatus: "accepted" },
      { email: "owner@example.com", self: true, responseStatus },
    ],
  });
  const reading = await read([
    at("standup", "Standup", 3, 4),
    at("next", "Right after", 4, 5),
    at("dentist", "Dentist", 3.5, 4),
    at("free", "Hold", 3, 5, { transparency: "transparent" }),
    at("office", "Office", 0, 9, { eventType: "workingLocation" }),
    at("declined", "Sales call", 3, 4, guest("declined")),
    at("invited", "Interview", 4.5, 5, guest("needsAction")),
    { id: "gone", status: "cancelled" },
    { ...at("trip", "Trip", 0, 0), start: { date: "2027-01-02" }, end: { date: "2027-01-03" } },
  ]);
  assert.equal(reading.complete, true);
  assert.equal(noteOf(reading, "standup"), "Overlaps Dentist");
  assert.equal(noteOf(reading, "dentist"), "Overlaps Standup");
  assert.equal(noteOf(reading, "next"), "Overlaps Interview");
  for (const id of ["free", "office", "trip"]) assert.equal(noteOf(reading, id), undefined, id);
  assert.deepEqual(
    [...reading.ended!],
    [
      ["declined", "declined"],
      ["gone", "cancelled"],
    ],
  );
  assert.ok(!reading.items.some(({ id }) => id === "declined" || id === "gone"));

  const crowd = await read([0, 1, 2, 3].map((index) => at(`e${index}`, `Event ${index}`, 1, 2)));
  assert.equal(noteOf(crowd, "e0"), "Overlaps Event 1 and Event 2 and 1 more");
});

test("times follow the owner's time zone across daylight saving changes", async () => {
  // Berlin moves from +01:00 to +02:00 at 01:00 UTC on 28 March 2027, and back on 31 October.
  const spring = await read(
    [
      event("before", "Before", "2027-03-28T01:30:00+01:00", "2027-03-28T03:00:00+02:00"),
      event("after", "After", "2027-03-28T01:00:00Z", "2027-03-28T02:00:00Z"),
      event("local", "Local", "2027-03-28T09:00:00", "2027-03-28T10:00:00", {
        start: { dateTime: "2027-03-28T09:00:00", timeZone: "Europe/Berlin" },
        end: { dateTime: "2027-03-28T10:00:00", timeZone: "Europe/Berlin" },
      }),
      event("york", "New York", "2027-03-28T03:00:00-04:00", "2027-03-28T04:00:00-04:00"),
    ],
    "Europe/Berlin",
    { timeZone: "Europe/Berlin" },
  );
  const label = (id: string) => spring.items.find((item) => item.id === id)!.label;
  assert.equal(label("before"), "Before · 2027-03-28 01:30 until 2027-03-28 03:00");
  assert.equal(label("after"), "After · 2027-03-28 03:00 until 2027-03-28 04:00");
  assert.equal(label("local"), "Local · 2027-03-28 09:00 until 2027-03-28 10:00");
  assert.equal(noteOf(spring, "before"), undefined, "one ends at the moment the other starts");
  assert.equal(noteOf(spring, "local"), "Overlaps New York");

  // The clock shows 02:15 twice that night, an hour apart.
  const first = event("first", "First", "2027-10-31T02:15:00+02:00", "2027-10-31T02:45:00+02:00");
  const second = event("second", "Second", "2027-10-31T02:15:00+01:00", "2027-10-31T02:45:00+01:00");
  const autumn = await read([first, second], "Europe/Berlin");
  assert.equal(noteOf(autumn, "first"), undefined);
  const { seen } = diff(undefined, autumn, START, START);
  const moved = await read([{ ...first, start: second.start, end: second.end }, second], "Europe/Berlin");
  assert.match(texts(seen, moved)[0]!, /^Changed: First/, "a move by an hour that looks the same");

  // A whole day ends at midnight where the calendar is.
  const days = { start: { date: "2027-03-28" }, end: { date: "2027-03-29" } };
  const whole = await read([event("day", "Holiday", "", "", days)], "UTC", { timeZone: "Europe/Berlin" });
  assert.equal(whole.items[0]!.until, Date.parse("2027-03-28T22:00:00Z"));
  assert.equal(whole.items[0]!.label, "Holiday · all day 2027-03-28 until 2027-03-29");
});

test("showing times in another zone is not a change to the events", async () => {
  const items = [at("standup", "Standup", 3, 4)];
  const { seen } = diff(undefined, await read(items), START, START);
  const moved = await read(items, "America/New_York");
  assert.notEqual(moved.items[0]!.label, seen[0]!.label);
  assert.deepEqual(texts(seen, moved), []);
});

test("an overlap is news only when an event was changed to make it", async () => {
  const now = new Date(START).toISOString();
  const standup = at("standup", "Standup", 3, 4);
  const hold = at("hold", "Hold", 3, 4, { transparency: "transparent" });
  const { seen } = diff(undefined, await read([standup, hold]), START, START);

  const busy = await read([standup, at("hold", "Hold", 3, 4, { updated: now })]);
  const [overlap, ...more] = texts(seen, busy);
  assert.match(overlap!, /^Overlap: Hold · .*\n {2}With: Standup · /);
  assert.equal(more.length, 0, "each pair once");
  assert.deepEqual(texts(diff(seen, busy, START, START).seen, busy), [], "and only the first time");

  // Two old events that merely came into view, and events stored before overlaps were recorded.
  const old = await read([standup, at("old", "Old", 3, 4)]);
  assert.deepEqual(texts([], old), []);
  const legacy = seen.map(({ id, label, until }) => ({ id, label, until }));
  assert.deepEqual(texts(legacy, busy), []);
});

test("cancelled is news, declined is not", async () => {
  const listed = await read([at("a", "Lunch", 3, 4), at("b", "Call", 5, 6)]);
  const { seen } = diff(undefined, listed, START, START);
  const declined = { attendees: [{ email: "owner@example.com", self: true, responseStatus: "declined" }] };
  const later = await read([{ id: "a", status: "cancelled" }, at("b", "Call", 5, 6, declined)]);
  const result = diff(seen, later, START, START);
  assert.deepEqual(
    result.changes.map(({ text }) => text),
    ["Cancelled: Lunch · 2027-01-02 15:00 until 2027-01-02 16:00"],
  );
  assert.ok(result.outdated.has("b"));
  assert.deepEqual(result.seen, []);
});

test("pages are read to the end, within a limit", async () => {
  const tokens: unknown[] = [];
  const pages: Record<string, Raw> = {
    "": wrap([], { nextPageToken: "second" }),
    second: wrap([at("a", "Lunch", 3, 4)]),
  };
  const reading = await readCalendar(
    async (slug, args) => {
      assert.equal(slug, LIST);
      tokens.push(args.pageToken);
      return pages[String(args.pageToken ?? "")];
    },
    START,
    "UTC",
  );
  assert.deepEqual(tokens, [undefined, "second"]);
  assert.equal(reading.complete, true);
  assert.equal(reading.items.length, 1);

  let calls = 0;
  const endless = await readCalendar(
    async () => {
      calls++;
      return wrap([at("a", "Lunch", 3, 4)], { nextPageToken: "again" });
    },
    START,
    "UTC",
  );
  assert.equal(calls, 4);
  assert.equal(endless.complete, false);

  const unreadable = await read([at("a", "Lunch", 3, 4), { id: "b", summary: "No times" }]);
  assert.equal(unreadable.complete, false, "an entry that cannot be read is not a cancelled event");
});

test("codes, passwords and links are recognized without hiding ordinary text", () => {
  for (const text of [
    "Your code is 482913",
    "G-482913 is your Google code",
    "Code: 482 913",
    "Use 482913 to sign in",
    "Door code 4821",
    "Zoom passcode: x7Kp2",
  ])
    assert.ok(holdsCode(text), text);
  for (const text of [
    "Reset your password",
    "Your sign-in link",
    "Your one-time passcode",
    "Verify your email",
  ])
    assert.ok(isSignIn(text), text);
  for (const text of [
    "Code review",
    "Q3 numbers for 2027",
    "Contract to sign",
    "Status code 5000",
    "Lunch at 12:30",
  ])
    assert.ok(!holdsCode(text) && !isSignIn(text) && screened(text) === text, text);

  const link = screened("Join https://zoom.us/j/123?pwd=s3cr3t or shop.example/reset/abc");
  assert.equal(link, "Join (link to zoom.us) or (link to shop.example)");
  for (const text of [link, LEFT_OUT]) assert.equal(screened(text), text);
});

type Pending = InitiativeEvent[];

/** Zorro with a clock the test moves, a fake Composio, and a queue in place of the proactive plugin. */
function fixture(t: TestContext) {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const home = mkdtempSync(join(tmpdir(), "zorro-calendar-"));
  const calls: { slug: string; args: Args }[] = [];
  const world = {
    events: [] as Raw[],
    more: {} as Raw,
    emails: [] as Raw[],
    failure: "",
    enabled: true,
    /** Runs while an app is being read. */
    during: undefined as (() => Promise<unknown>) | undefined,
  };
  const queue: Pending = [];
  const composio: Plugin = (zorro) => {
    zorro.services.composio = {
      connected: async () => true,
      execute: async (slug, args) => {
        calls.push({ slug, args });
        const { during } = world;
        world.during = undefined;
        await during?.();
        if (world.failure) return { successful: false, error: world.failure, data: {} };
        return slug === LIST ? wrap(world.events, world.more) : wrap([], { messages: world.emails });
      },
    };
    return {};
  };
  const initiative: Plugin = (zorro) => {
    zorro.services.initiative = {
      enabled: async () => world.enabled,
      enqueue: async (input) => {
        // The real plugin's checks: an invalid observation throws.
        queue.push(eventFrom(input, now));
        return true;
      },
      withdraw: async (prefix) => {
        const kept = queue.filter(({ id }) => !id.startsWith(prefix));
        queue.splice(0, queue.length, ...kept);
      },
    };
    return {};
  };
  const { config } = loadConfig(home);
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    app = await openZorro({
      home,
      models: createModels(),
      persona: "test",
      plugins: { composio, initiative, channels },
      config: { ...config, timezone: "UTC", plugins: { channels: { minutes: 5 } } },
    });
  };
  /** Waits until nothing runs, so that something which must not happen has had its chance. */
  const settle = async () => {
    await sleep(20);
    for (let i = 0; app!.zorro.harness.wake().active && i < 300; i++) await sleep(10);
    assert.equal(app!.zorro.harness.wake().active, false);
  };
  return {
    home,
    queue,
    world,
    open,
    settle,
    close: () => app!.close(),
    calls: () => calls.length,
    wake: (name: "gmail" | "calendar") => app!.zorro.services.wakeChannel!(name),
    state: () => app!.zorro.harness.snapshot(Channels, app!.zorro.ctx),
    async turn(channel: string, enabled: boolean) {
      const response = await app!.fetch(
        new Request("http://localhost/api/channels", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel, enabled }),
        }),
      );
      assert.equal(response.status, 200, await response.clone().text());
      await settle();
    },
    async row(name: string) {
      const response = await app!.fetch(new Request("http://localhost/api/channels"));
      const { channels: rows } = (await response.json()) as { channels: Raw[] };
      return rows.find((entry) => entry.name === name)!;
    },
    /** Moves the clock and lets everything that is due by then run. */
    async tick(milliseconds: number) {
      now += milliseconds;
      app!.zorro.harness.resume();
      await settle();
    },
    /** Moves the clock while Zorro is closed. */
    skip(milliseconds: number) {
      now += milliseconds;
    },
    updated: () => ({ updated: new Date(now).toISOString() }),
  };
}

test("a calendar notice is replaced once a later check proves it wrong", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const standup = at("standup", "Standup", 3, 4);
  f.world.events = [standup];
  await f.turn("calendar", true);
  assert.equal(f.queue.length, 0);

  f.world.events = [standup, at("dentist", "Dentist", 3.5, 4.5, f.updated())];
  await f.tick(5 * MINUTE);
  assert.equal(f.queue.length, 1);
  assert.match(f.queue[0]!.detail, /^New: Dentist .*\n {2}Overlaps Standup\n/);
  assert.match(f.queue[0]!.detail, /\nCalendar as of 2027-01-02 12:05 \(UTC\)\.$/);
  assert.equal(f.queue[0]!.expiresAt, START + 4.5 * HOUR, "useless once the event is over");

  // The other event moves away: the notice said something that is no longer true.
  const moved = at("standup", "Standup", 6, 7, f.updated());
  f.world.events = [moved, at("dentist", "Dentist", 3.5, 4.5)];
  await f.tick(5 * MINUTE);
  assert.equal(f.queue.length, 1);
  assert.match(f.queue[0]!.detail, /Changed: Standup .*18:00/);
  assert.match(f.queue[0]!.detail, /No longer overlapping: Dentist/);

  // Declining both leaves nothing to say.
  const declined = { attendees: [{ email: "owner@example.com", self: true, responseStatus: "declined" }] };
  f.world.events = [{ ...moved, ...declined }, at("dentist", "Dentist", 3.5, 4.5, declined)];
  await f.tick(5 * MINUTE);
  assert.equal(f.queue.length, 0);
});

test("a partial list neither cancels events nor hides later changes", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const lunch = at("lunch", "Lunch", 3, 4);
  const call = at("call", "Call", 5, 6);
  f.world.events = [lunch, call];
  await f.turn("calendar", true);
  assert.equal((await f.row("calendar")).partial, false);

  const added = at("late", "Late addition", 8, 9, f.updated());
  f.world.events = [lunch];
  f.world.more = { nextPageToken: "more" };
  await f.tick(20 * MINUTE);
  await f.tick(5 * MINUTE);
  assert.equal(f.queue.length, 0, "the missing event may be on a page that was not read");
  const partial = await f.row("calendar");
  assert.equal(partial.partial, true);
  assert.equal(partial.syncedAt, START);

  // It was added before the partial checks, which did not show it.
  f.world.events = [lunch, call, added];
  f.world.more = {};
  await f.tick(5 * MINUTE);
  assert.equal(f.queue.length, 1);
  assert.match(f.queue[0]!.detail, /^New: Late addition/);
  assert.doesNotMatch(f.queue[0]!.detail, /Lunch|Call/);
  assert.equal((await f.row("calendar")).partial, false);
});

test("a request for a check runs one now, and a flood of them few", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  assert.equal(await f.wake("calendar"), false, "off");
  await f.settle();
  assert.equal(f.calls(), 0);
  assert.equal((await f.row("calendar")).enabled, false);

  await f.turn("calendar", true);
  assert.equal(f.calls(), 1);
  assert.equal(await f.wake("gmail"), false, "another channel being on changes nothing");
  assert.equal(await f.wake("telegram" as never), false);

  await f.tick(2 * MINUTE);
  assert.equal(f.calls(), 1);
  assert.equal(await f.wake("calendar"), true);
  await f.settle();
  assert.equal(f.calls(), 2, "without waiting for the next regular check");

  // Many requests right after a check share one, a minute after it began.
  const answers = await Promise.all(Array.from({ length: 200 }, () => f.wake("calendar")));
  assert.ok(answers.every(Boolean));
  for (let i = 0; i < 20; i++) assert.equal(await f.wake("calendar"), true);
  await f.settle();
  assert.equal(f.calls(), 2);
  await f.tick(MINUTE);
  assert.equal(f.calls(), 3);

  // The regular check follows five minutes after the last one, not in addition to it.
  await f.tick(4 * MINUTE);
  assert.equal(f.calls(), 3);
  await f.tick(MINUTE);
  assert.equal(f.calls(), 4);

  await f.turn("calendar", false);
  assert.equal(await f.wake("calendar"), false);
  await f.tick(HOUR);
  assert.equal(f.calls(), 4);
});

test("a request during a check or before a restart is not lost", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.turn("calendar", true);
  f.world.during = async () => assert.equal(await f.wake("calendar"), true);
  await f.tick(5 * MINUTE);
  assert.equal(f.calls(), 2);
  await f.tick(MINUTE);
  assert.equal(f.calls(), 3, "that check may have read the calendar before the change");

  assert.equal(await f.wake("calendar"), true);
  await f.settle();
  await f.close();
  f.skip(MINUTE);
  await f.open();
  await f.settle();
  assert.equal(f.calls(), 4);
  await f.close();
  await f.open();
  await f.settle();
  assert.equal(f.calls(), 4, "a restart alone checks nothing");
});

test("requests respect a pause and the wait after failures", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.turn("calendar", true);
  f.world.enabled = false;
  await f.tick(2 * MINUTE);
  assert.equal(await f.wake("calendar"), false);
  await f.settle();
  assert.equal(f.calls(), 1);

  f.world.enabled = true;
  f.world.failure = "Rate limited. See https://api.example.com/errors?key=abc";
  await f.tick(3 * MINUTE);
  await f.tick(5 * MINUTE);
  assert.equal(f.calls(), 3);
  assert.equal(
    (await f.row("calendar")).lastError,
    "The app reported an error. Rate limited. See (link to api.example.com)",
  );
  await f.tick(2 * MINUTE);
  assert.equal(await f.wake("calendar"), true);
  await f.settle();
  assert.equal(f.calls(), 3, "the next check is ten minutes after the second failure");
  f.world.failure = "";
  await f.tick(8 * MINUTE);
  assert.equal(f.calls(), 4);
  assert.equal((await f.row("calendar")).lastError, undefined);
});

test("codes and links never reach observations or storage", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.turn("gmail", true);
  await f.turn("calendar", true);
  const mail = (messageId: string, sender: string, subject: string, body: string) => ({
    messageId,
    threadId: messageId,
    sender,
    subject,
    preview: { subject, body },
    messageText: body,
    labelIds: ["UNREAD", "IMPORTANT", "INBOX"],
  });
  f.world.emails = [
    mail(
      "m1",
      "Bank <no-reply@bank.example>",
      "Your one-time passcode",
      "Enter 91827364 within ten minutes.",
    ),
    mail("m2", "Shop <help@shop.example>", "Reset your password", "https://shop.example/reset?token=tok918"),
    mail(
      "m3",
      "Ann <ann@example.com>",
      "Keys for the flat",
      `${"The usual place. ".repeat(8)}The door code is 73915462.`,
    ),
    mail(
      "m4",
      "Bob <bob@example.com>",
      "Plans",
      "See https://docs.example.com/d/doc918?usp=sharing for the draft",
    ),
  ];
  f.world.events = [
    at("e1", "Garage PIN 60417285", 3, 4, f.updated()),
    at("e2", "Review", 5, 6, { ...f.updated(), location: "https://zoom.us/j/555?pwd=pwd918" }),
  ];
  await f.tick(5 * MINUTE);

  assert.equal(f.queue.length, 2);
  const mails = f.queue.find(({ source }) => source === "Gmail")!.detail;
  assert.doesNotMatch(mails, /Bank|Shop/);
  assert.match(mails, /New: Ann <ann@example\.com>: Keys for the flat/);
  assert.doesNotMatch(mails, /usual place/, "a preview is left out whole");
  assert.match(mails, /See \(link to docs\.example\.com\) for the draft/);
  const events = f.queue.find(({ source }) => source === "Google Calendar")!.detail;
  assert.match(events, /New: \(left out: private\) · 2027-01-02 15:00/);
  assert.match(events, /New: Review · .* · \(link to zoom\.us\)/);

  const privates = ["91827364", "tok918", "73915462", "doc918", "60417285", "pwd918"];
  const stored = JSON.stringify(await f.state());
  assert.match(stored, /Keys for the flat/);
  await f.close();
  const files = readdirSync(f.home, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ name }) => readFileSync(join(f.home, name)).toString("latin1"));
  assert.ok(files.length > 0);
  for (const text of [JSON.stringify(f.queue), stored, ...files])
    for (const value of privates) assert.ok(!text.includes(value), value);
});
