/** What proactive messages do when things change, or the process stops, between noticing something and telling about it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId, SubmissionId } from "@earendil-works/pi-durable";
import goals from "../plugins/goals/index.ts";
import { FIRST_FOLLOW_UP } from "../plugins/proactive/commitments.ts";
import proactive from "../plugins/proactive/index.ts";
import { day, type InitiativeEvent, minute } from "../plugins/proactive/policy.ts";
import { Proactive, type State } from "../plugins/proactive/state.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const options = { timeout: 20_000 };
const START = Date.parse("2027-01-02T12:00Z");
const mail: InitiativeEvent = {
  id: "mail:1",
  source: "mail",
  title: "Two calls overlap",
  detail: "The dentist and the call with Ada are at the same time.",
  urgent: false,
  requested: false,
  observedAt: START,
  expiresAt: START + day,
};
const proposing = (text: string) =>
  fauxAssistantMessage(fauxToolCall("message_owner", { text }), { stopReason: "toolUse" });
/** Long enough for several more looks at the queue. */
const several = () => sleep(150);

function fixture(t: TestContext, settings: Record<string, unknown> = {}) {
  const clock = Date.now.bind(Date);
  let offset = START - clock();
  t.mock.method(Date, "now", () => clock() + offset);
  const home = mkdtempSync(join(tmpdir(), "zorro-recovery-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const { config } = loadConfig(home);
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  const close = async () => {
    await app?.close();
    app = undefined;
  };
  t.after(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
  });

  const open = async (plugins: Record<string, Plugin> = { proactive }) => {
    app = await openZorro({
      home,
      models,
      persona: "test",
      plugins,
      config: {
        ...config,
        timezone: "UTC",
        model: `${model.provider}/${model.id}`,
        plugins: {
          proactive: {
            pollMilliseconds: 25,
            settings: {
              afterChat: false,
              reviewTimes: [],
              quietStart: "00:00",
              quietEnd: "00:00",
              spacingMinutes: 0,
              sourceCooldownMinutes: 0,
              ...settings,
            },
          },
        },
      },
    });
  };
  const state = async () =>
    (await app!.zorro.harness.snapshot(Proactive, app!.zorro.ctx)) as State | undefined;
  return {
    faux,
    open,
    close,
    state,
    zorro: () => app!.zorro,
    later: (milliseconds: number) => {
      offset += milliseconds;
    },
    /** Leaves behind what a process that stopped had stored, without a cycle that runs meanwhile. */
    async leave(change: (state: State, head: EntryId | null) => void) {
      await open({});
      const { harness, main, ctx } = app!.zorro;
      await harness.commit(async (tx) => {
        const head = (await tx.latestEntryId(main.id)) ?? null;
        change(await tx.doc(Proactive), head);
      }, ctx);
      await close();
    },
    async post(path: string, body: object) {
      const response = await app!.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    },
    async until(check: (state: State) => boolean) {
      for (let tries = 0; tries < 500; tries++) {
        const current = await state();
        if (current && check(current)) return current;
        await sleep(10);
      }
      assert.fail(`Timed out: ${JSON.stringify(await state())}`);
    },
    texts: async () => (await history(app!.zorro.main, app!.zorro.ctx, 20)).map(({ text }) => text),
  };
}

const isSent = (state: State) => (state.sent?.length ?? 0) > 0;
const isIdle = (state: State) => state.active === undefined && state.submissionId === undefined;

test(
  "a message that waited over a restart is sent once, however often Zorro restarts",
  options,
  async (t) => {
    const f = fixture(t);
    await f.leave((state, head) => {
      state.proposal = { id: "7", text: "Two calls overlap at three.", events: [mail], head, at: START };
    });
    await f.open();
    await f.until(isSent);
    for (let restart = 0; restart < 2; restart++) {
      await f.close();
      await f.open();
      await several();
    }
    assert.deepEqual(await f.texts(), ["Two calls overlap at three."]);
    assert.equal((await f.state())?.decisions?.[0]?.result, "sent");
    assert.equal(await f.zorro().services.initiative!.enqueue(mail), false, "it is known from now on");
    assert.equal(f.faux.state.callCount, 0);
  },
);

test("a message that is hours old after a downtime is written anew", options, async (t) => {
  const f = fixture(t);
  await f.leave((state, head) => {
    state.proposal = { id: "7", text: "Your call starts in ten minutes.", events: [mail], head, at: START };
  });
  f.later(180 * minute);
  f.faux.setResponses([proposing("The dentist moved to Friday.")]);
  await f.open();
  await f.until(isSent);
  assert.deepEqual(await f.texts(), ["The dentist moved to Friday."]);
  assert.equal(f.faux.state.callCount, 1);
});

test("a review that is no longer stored does not stop later ones", options, async (t) => {
  const f = fixture(t);
  await f.leave((state, head) => {
    state.submissionId = 999_999_999 as SubmissionId;
    state.active = { events: [mail], head, mindId: 999_999_998 as ConversationId, at: START };
  });
  await f.open();
  const freed = await f.until(isIdle);
  assert.deepEqual(
    freed.queue?.map(({ id }) => id),
    ["mail:1"],
  );
  assert.ok(freed.queue![0]!.retryAt! >= START + 15 * minute);
  await several();
  assert.equal(f.faux.state.callCount, 0, "the other review waits a while");

  await f.close();
  f.later(16 * minute);
  f.faux.setResponses([proposing("Two calls overlap.")]);
  await f.open();
  await f.until(isSent);
  assert.deepEqual(await f.texts(), ["Two calls overlap."]);
});

test("an event withdrawn during its review is not told", options, async (t) => {
  const f = fixture(t);
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ReturnType<typeof proposing>>();
  f.faux.setResponses([
    () => {
      started.resolve();
      return answer.promise;
    },
    fauxAssistantMessage("nothing"),
  ]);
  await f.open();
  const { harness, services, ctx } = f.zorro();
  await services.initiative!.enqueue(mail);
  await started.promise;
  await harness.commit((tx) => services.initiative!.withdraw("mail:1", tx), ctx);
  answer.resolve(proposing("Two calls overlap."));
  await f.until(isIdle);
  await several();
  assert.deepEqual(await f.texts(), []);
  assert.equal((await f.state())?.proposal, undefined);
  assert.equal(f.faux.state.callCount, 2);
});

test("an event withdrawn while its review is prepared costs no model call", options, async (t) => {
  const f = fixture(t);
  let prepared = 0;
  const memory: Plugin = (zorro) => {
    zorro.services.recall = async () => {
      prepared++;
      await zorro.harness.commit((tx) => zorro.services.initiative!.withdraw("mail:", tx), zorro.ctx);
      return "";
    };
    return {};
  };
  await f.open({ proactive, memory });
  await f.zorro().services.initiative!.enqueue(mail);
  await f.until((state) => prepared > 0 && state.queue?.length === 0);
  await several();
  assert.equal(prepared, 1);
  assert.equal((await f.state())?.active, undefined);
  assert.equal(f.faux.state.callCount, 0);
});

test("a review knows the goals, and cannot write about a muted one", options, async (t) => {
  const f = fixture(t);
  await f.open({ goals, proactive });
  const create = async (title: string, next: string) =>
    (await f.post("/goals", { title, next, create: true })).goal.id as string;
  const muted = await create("Move house", "Call the estate agent");
  await create("Learn Spanish", "Find a tutor");
  await f.post("/goals/mute", { id: muted, muted: true });

  let prompt = "";
  f.faux.setResponses([
    ({ messages }) => {
      prompt = JSON.stringify(messages);
      return proposing("Any news on your plan to move house?");
    },
    proposing("Two tutors nearby have time on Friday."),
  ]);
  await f.zorro().services.initiative!.enqueue(mail);
  await f.until(isSent);
  assert.deepEqual(await f.texts(), ["Two tutors nearby have time on Friday."]);
  assert.match(prompt, /Find a tutor/);
  assert.match(prompt, /never bring these up\): \[\\"Move house\\"\]/);
  assert.doesNotMatch(prompt, /estate agent/);
});

test("closing a commitment on the page takes back the follow-up that waits", options, async (t) => {
  // It is always a quiet hour here, so the follow-up waits.
  const f = fixture(t, { quietStart: "00:00", quietEnd: "23:59" });
  await f.open();
  const { id } = await f.post("/feedback/commitments", {
    title: "Refund from Acme",
    quote: "I am waiting on a refund",
  });
  await f.close();
  f.later(FIRST_FOLLOW_UP + minute);
  await f.open();
  await f.until(({ queue }) => queue?.some((event) => event.id.startsWith(`commitment:${id}:`)) ?? false);
  await f.post("/feedback/commitments/update", { id, status: "done" });
  assert.deepEqual((await f.state())?.queue, []);
  await several();
  assert.deepEqual((await f.state())?.queue, []);
  assert.equal(f.faux.state.callCount, 0);
});
