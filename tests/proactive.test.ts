import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, type EntryId } from "@earendil-works/pi-durable";
import { type Goal, viewGoals } from "../plugins/goals/model.ts";
import type { Mutes } from "../plugins/proactive/feedback.ts";
import { copiesSource, goalProblem } from "../plugins/proactive/guards.ts";
import proactive from "../plugins/proactive/index.ts";
import { createPace, usageToday } from "../plugins/proactive/pace.ts";
import { day, eventFrom, minute, paces } from "../plugins/proactive/policy.ts";
import { addEvent, type State, withdrawEvents } from "../plugins/proactive/state.ts";
import {
  choose,
  gather,
  mayGo,
  mayReview,
  openTurn,
  sentToday,
  stillChosen,
  takeProposal,
  tidy,
} from "../plugins/proactive/turn.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

const noon = Date.parse("2027-01-02T12:00Z");
const HEAD = 5 as EntryId;
const event = (id: string, change: object = {}, now = noon) =>
  eventFrom(
    { id, title: `Title ${id}`, detail: "Something changed.", source: `source ${id}`, ...change },
    now,
  );
const turnOf = (
  state: State,
  { now = noon, timezone = "UTC", mutes = {} as Mutes, settings = {} as Record<string, unknown> } = {},
) => openTurn(state, { nudges: [], mutes }, createPace(timezone, settings), now);
const outcomes = (state: State) =>
  Object.fromEntries((state.decisions ?? []).map(({ id, result }) => [id, result]));
const ids = (events: readonly { id: string }[] = []) => events.map(({ id }) => id);

test("quiet hours, days and review times follow the owner's clock, also in summer time", () => {
  const timezone = "America/New_York";
  const goes = (time: string, change: object = {}) => {
    const now = Date.parse(time);
    return mayGo(turnOf({ nextAt: 0 }, { now, timezone }), event("a", change, now));
  };
  // Quiet from 21:00 to 08:00. New York is five hours behind UTC in winter and four in summer.
  assert.equal(goes("2027-01-02T12:59Z"), false);
  assert.equal(goes("2027-01-02T13:00Z"), true);
  assert.equal(goes("2027-07-02T12:00Z"), true);
  assert.equal(goes("2027-01-03T01:59Z"), true);
  assert.equal(goes("2027-01-03T02:00Z"), false);
  assert.equal(goes("2027-01-03T02:00Z", { urgent: true }), true);

  // 23:30 and 00:30 there, though the same day in UTC.
  const sent = ["2027-01-03T04:30Z", "2027-01-03T05:30Z"].map((at) => ({ at: Date.parse(at), text: at }));
  const now = Date.parse("2027-01-03T15:00Z");
  assert.equal(sentToday(turnOf({ nextAt: 0, sent }, { now, timezone })), 1);

  const reviews = (time: string) => {
    const state: State = { nextAt: 0 };
    gather(turnOf(state, { now: Date.parse(time), timezone }), { commitments: [] });
    return state.queue ?? [];
  };
  const [morning, ...others] = reviews("2027-01-02T13:40Z");
  assert.equal(others.length, 0);
  assert.equal(morning!.id, "review:2027-01-02:08:30");
  assert.equal(morning!.expiresAt, Date.parse("2027-01-02T15:30Z"));
  assert.deepEqual(reviews("2027-01-02T15:30Z"), [], "a missed review is not made up for later");
});

test("a fresh Zorro home inherits the same schedule and limits as the plugin", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zorro-default-pace-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const phase of ["initial", "reopen"]) {
    const { config } = loadConfig(home);
    const options = config.plugins.proactive;
    assert.ok(options);
    const active = createPace(config.timezone, options.settings).settingsOf(undefined);
    for (const [field, expected] of Object.entries(paces.active))
      assert.deepEqual(active[field as keyof typeof paces.active], expected, `${phase} ${field}`);
  }
});

test("active pace makes room for six messages, eighteen private reviews and six separate review times", () => {
  const state: State = { nextAt: 0, sent: [], runs: [] };
  const turn = turnOf(state);
  assert.deepEqual(turn.settings.reviewTimes, ["08:30", "10:45", "13:00", "15:15", "17:30", "19:45"]);
  for (const time of turn.settings.reviewTimes) {
    const now = Date.parse(`2027-01-02T${time}Z`);
    const slot: State = { nextAt: 0 };
    const check = turnOf(slot, { now });
    gather(check, { commitments: [] });
    gather(check, { commitments: [] });
    assert.deepEqual(ids(slot.queue), [`review:2027-01-02:${time}`]);
  }
  const update = event("update");
  for (let i = 0; i < 5; i++) {
    state.sent!.push({ at: noon - (225 - i * 45) * minute, text: String(i) });
  }
  assert.equal(mayGo(turnOf(state, { now: noon - 1 }), update), false);
  assert.equal(mayGo(turn, update), true);
  state.sent!.push({ at: noon, text: "sixth" });
  assert.equal(mayGo(turnOf(state, { now: noon + 90 * minute }), event("urgent", { urgent: true })), false);
  state.runs = Array.from({ length: 17 }, (_, i) => noon - i * minute);
  assert.ok(mayReview(turn));
  state.runs.push(noon);
  assert.equal(mayReview(turn), false);
  assert.deepEqual(usageToday(state, turn.sameDay), { sent: 6, reviews: 18 });
  assert.deepEqual(usageToday(state, turn.pace.sameDay(noon + day)), { sent: 0, reviews: 0 });
});

test("a saved pace takes precedence over YAML and a repeated local clock hour creates one review", () => {
  const pace = createPace("America/Indiana/Indianapolis", { ...paces.light, quietStart: "20:25" });
  const settings = pace.settingsOf({ settings: { spacingMinutes: 70, pausedUntil: noon + day } });
  assert.equal(settings.dailyLimit, 2);
  assert.equal(settings.spacingMinutes, 70);
  assert.equal(settings.quietStart, "20:25");
  assert.equal(settings.pausedUntil, noon + day);
  const state: State = { nextAt: 0, settings: { reviewTimes: ["01:30"] } };
  for (const at of ["2027-11-07T05:30Z", "2027-11-07T06:30Z"])
    gather(openTurn(state, { nudges: [], mutes: {} }, pace, Date.parse(at)), { commitments: [] });
  assert.deepEqual(ids(state.queue), ["review:2027-11-07:01:30"]);
});

test("a proposed message is checked again before it is sent", () => {
  const goal = (change: Partial<Goal> = {}) =>
    viewGoals({ g: { id: "g", title: "Move house", status: "active", notes: [], updatedAt: 1, ...change } });
  const take = (
    change: object = {},
    {
      head = HEAD,
      goals = goal(),
      ...options
    }: Parameters<typeof turnOf>[1] & {
      head?: EntryId;
      goals?: ReturnType<typeof goal>;
    } = {},
  ) => {
    const state: State = {
      nextAt: 0,
      proposal: {
        id: "1",
        text: "A van to move house is free on Friday.",
        events: [event("a"), event("b")],
        head: HEAD,
        at: noon - minute,
        ...change,
      },
    };
    const proposal = takeProposal(turnOf(state, options), head, goals);
    assert.equal(state.proposal, undefined, "it never stays in the way");
    return { state, proposal };
  };

  assert.deepEqual(ids(take().proposal?.events), ["a", "b"]);
  // Proposals from before the time was recorded are still sent.
  assert.ok(take({ at: undefined }).proposal);

  const dropped = (result: ReturnType<typeof take>, reason: string) => {
    assert.equal(result.proposal, undefined);
    assert.deepEqual(outcomes(result.state), { a: reason, b: "not selected" });
    assert.deepEqual(result.state.queue ?? [], []);
  };
  dropped(take({}, { settings: { enabled: false } }), "disabled");
  dropped(take({}, { mutes: { "source-a": { at: noon } } }), "muted");
  dropped(take({}, { goals: goal({ muted: true }) }), "muted goal");
  const late = { events: [event("a", { expiresAt: noon + 1 }), event("b")] };
  dropped(take(late, { now: noon + 1 }), "expired");

  const again = (result: ReturnType<typeof take>, wait: number) => {
    assert.equal(result.proposal, undefined);
    assert.deepEqual(
      result.state.queue?.map(({ id, retryAt }) => [id, retryAt]),
      [
        ["a", noon + wait],
        ["b", noon + wait],
      ],
    );
    assert.deepEqual(outcomes(result.state), {});
  };
  again(take({}, { head: 6 as EntryId }), 20 * minute);
  again(take({}, { settings: { pausedUntil: noon + day } }), 0);
  again(take({}, { settings: { quietStart: "11:00", quietEnd: "13:00" } }), 0);
  again(take({}, { goals: goal({ status: "done", updatedAt: noon }) }), 0);
  again(take({ at: noon - 180 * minute }), 0);

  const second = { events: [{ ...event("a"), retryAt: noon }] };
  assert.deepEqual(outcomes(take(second, { head: 6 as EntryId }).state), { a: "stale" });
});

test("a withdrawn event is gone from the queue, a review and a message", () => {
  const review = (change: object = {}): State => ({
    nextAt: 0,
    active: {
      events: [event("watch:1:a"), event("mail:1")],
      head: HEAD,
      mindId: 1 as ConversationId,
      ...change,
    },
  });
  const running = review();
  withdrawEvents(running, "watch:1:", noon);
  assert.deepEqual(ids(running.active?.events), ["mail:1"]);
  assert.equal(running.active?.narrowed, true);

  const chosen = review({ text: "The page changed.", selected: "watch:1:a" });
  withdrawEvents(chosen, "watch:1:", noon);
  assert.equal(chosen.active?.text, undefined);
  assert.deepEqual(ids(chosen.active?.events), []);
  assert.deepEqual(ids(chosen.queue), ["mail:1"], "the other one gets a review of its own");

  const other = review({ text: "A mail came.", selected: "mail:1" });
  withdrawEvents(other, "watch:1:", noon);
  assert.equal(other.active?.text, "A mail came.");

  const waiting: State = {
    nextAt: 0,
    queue: [event("watch:1:b"), event("watch:10:b")],
    proposal: { id: "1", text: "The page changed.", events: [event("watch:1:a")], head: HEAD },
  };
  withdrawEvents(waiting, "watch:1:", noon);
  assert.deepEqual(ids(waiting.queue), ["watch:10:b"]);
  assert.equal(waiting.proposal, undefined);
});

test("what the owner switched off, or the chat has overtaken, is dropped", () => {
  const chat = (id: number) => event(`chat:${id}`, { source: "conversation" });
  const review = event("review:2027-01-02:08:30", { source: "scheduled review" });
  const off: State = { nextAt: 0, queue: [chat(3), review, event("a", { requested: true })] };
  tidy(turnOf(off, { settings: { afterChat: false, reviewTimes: ["13:00"], enabled: true } }));
  assert.deepEqual(outcomes(off), { "chat:3": "switched off", [review.id]: "switched off" });
  assert.deepEqual(ids(off.queue), ["a"]);

  const overtaken: State = { nextAt: 0, queue: [chat(3)] };
  const settings = { reviewTimes: [] };
  gather(turnOf(overtaken, { settings }), { lastOwner: { id: "9", at: noon - minute }, commitments: [] });
  assert.deepEqual(outcomes(overtaken), { "chat:3": "superseded" });
  assert.deepEqual(ids(overtaken.queue), [], "the chat is not quiet yet");
  const now = noon + 20 * minute;
  gather(turnOf(overtaken, { settings, now }), {
    lastOwner: { id: "9", at: noon - minute },
    commitments: [],
  });
  assert.deepEqual(ids(overtaken.queue), ["chat:9"]);
});

test("a review takes what is over soon first, and starts only if all of it still holds", () => {
  const state: State = {
    nextAt: 0,
    queue: [
      event("new"),
      event("soon", { observedAt: noon - minute, expiresAt: noon + 60 * minute }),
      event("later", { observedAt: noon - 2 * minute }),
      { ...event("retry"), retryAt: noon + 1 },
    ],
  };
  // A one-hour window affords another message at the active pace, but none at the light pace.
  assert.deepEqual(ids(choose(turnOf(state))), ["new", "soon", "later"]);
  const turn = turnOf(state, { settings: paces.light });
  const chosen = choose(turn);
  assert.deepEqual(ids(chosen), ["soon", "new", "later"]);
  assert.equal(stillChosen(turn, chosen), true);
  assert.equal(stillChosen(turnOf(state, { settings: { modelDailyLimit: 0 } }), chosen), false);
  assert.equal(stillChosen(turnOf(state, { now: noon + 60 * minute }), chosen), false);
  withdrawEvents(state, "later", noon);
  assert.equal(stillChosen(turn, chosen), false);
});

test("a full queue still takes what the owner asked for", () => {
  const state: State = { nextAt: 0 };
  for (let index = 0; index < 100; index++) assert.ok(addEvent(state, event(`feed:${index}`), noon));
  assert.throws(() => addEvent(state, event("feed:100"), noon), /queue is full/);
  assert.equal(addEvent(state, event("feed:5"), noon), false);
  assert.ok(addEvent(state, event("reminder", { requested: true }), noon));
  assert.equal(state.queue?.length, 100);
  assert.deepEqual(outcomes(state), { "feed:0": "queue full" });
  assert.equal(addEvent(state, event("feed:0"), noon), false);
});

test("a message neither repeats a source nor names a muted goal", () => {
  const words = Array.from({ length: 60 }, (_, index) => `word${index}`);
  const source = event("mail:1", { detail: `Ann wrote: ${words.join(" ")}` });
  assert.equal(copiesSource(`Look: ${words.slice(10, 35).join(", ").toUpperCase()}!`, [source]), true);
  assert.equal(copiesSource(`Look: ${words.slice(10, 34).join(" ")}.`, [source]), false);

  const goals = viewGoals({
    a: { id: "a", title: "Move house", status: "active", notes: [], muted: true },
    b: { id: "b", title: "Sell the flat", status: "active", notes: [], parent: "a" },
    c: { id: "c", title: "Run", status: "active", notes: [], updatedAt: noon },
  });
  assert.equal(goalProblem("How is the plan to MOVE HOUSE going?", goals), "muted goal");
  assert.equal(goalProblem("Two people want to sell the flat.", goals), "muted goal");
  assert.equal(goalProblem("Your brunch is at ten.", goals, 0), undefined, "only whole words count");
  assert.equal(goalProblem("Time for a run?", goals, noon - 1), "goal changed");
  assert.equal(goalProblem("Time for a run?", goals, noon), undefined);
});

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
    const overview = await app.fetch(new Request("http://localhost/api/initiative"));
    assert.equal(overview.headers.get("cache-control"), "no-store");
    const info = await overview.json();
    assert.deepEqual(info.today, { sent: 1, reviews: 1 });
    assert.equal(info.timezone, config.timezone);
    assert.equal(info.settings.dailyLimit, 1);
    assert.deepEqual(info.paces, paces);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
