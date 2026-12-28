import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import { clientRoutes } from "../app/assets.ts";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionAdapter } from "../plugins/actions/local.ts";
import {
  type ActionRecord,
  authorize,
  DAY,
  HOUR,
  type Mode,
  type Permission,
} from "../plugins/actions/state.ts";
import type { Action, ActionKind } from "../plugins/actions/types.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type Shown = ActionRecord & { scope: string };
type View = {
  actions: Shown[];
  settled: number;
  permissions: Array<Permission & { active: boolean }>;
  capabilities: Array<{ kind: ActionKind; attended: Mode; unattended: Mode }>;
  settings: { pendingHours: number };
  changes: Array<{ at: number; text: string }>;
  error?: string;
};

const call = (name: ActionKind | "action_status", args: Record<string, string>) =>
  fauxToolCall(name, name === "action_status" ? args : { why: "It is part of the request.", ...args });
const uses = (...calls: ReturnType<typeof call>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

/** A real harness with a scripted model, a clock the test moves, and an adapter that only takes notes. */
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-permissions-"));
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
  const effects: Action[] = [];
  const adapter: ActionAdapter = {
    available: () => true,
    execute: async (action) => {
      effects.push(action);
      return { status: "succeeded", result: "Simulated action." };
    },
  };
  const clock = { now: Date.UTC(2027, 0, 4, 12) };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const opened = () => {
    assert.ok(app);
    return app;
  };

  const open = async () => {
    await app?.close();
    app = await openZorro({
      home,
      config,
      models,
      persona: "test",
      plugins: { actions: createActionsPlugin(adapter, () => clock.now) },
    });
  };
  const request = async (path: string, body?: unknown): Promise<{ status: number; data: View }> => {
    const response = await opened().fetch(
      new Request(
        `http://localhost${path}`,
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      ),
    );
    return { status: response.status, data: await response.json() };
  };
  const view = async () => (await request("/actions")).data;

  /** One finished run started by `source`. Returns the actions it proposed, oldest first. */
  const run = async (source: string, steps: FauxResponseStep[], text = "Please take care of this.") => {
    const known = new Set((await view()).actions.map((action) => action.id));
    faux.setResponses([...steps, fauxAssistantMessage("Done.")]);
    const { main, ctx, message } = opened().zorro;
    const submission = await main.submit(message(text, source), ctx);
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, "done", JSON.stringify(settled));
    return (await view()).actions.filter((action) => !known.has(action.id)).reverse();
  };
  const visit = async (source: string, url = "https://example.com/page") =>
    (await run(source, [uses(call("browser_open", { url }))]))[0]!;

  /** Approves, and scripts the run that reports the outcome to the conversation. */
  const approve = (id: string, options: object = {}, followUp: FauxResponseStep[] = []) => {
    faux.setResponses([...followUp, fauxAssistantMessage("Noted.")]);
    return request("/actions/decide", { id, decision: "approve", ...options });
  };
  const until = async (match: (action: Shown) => boolean): Promise<Shown> => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const found = (await view()).actions.find(match);
      if (found) {
        await opened().zorro.main.waitForIdle(opened().zorro.ctx);
        return found;
      }
      await delay(10);
    }
    assert.fail(`Nothing matched: ${JSON.stringify(await view())}`);
  };
  const reaches = (id: string, status: string) =>
    until((action) => action.id === id && action.status === status);
  const rule = (kind: ActionKind, attended: Mode, unattended: Mode, connector = "local") =>
    request("/actions/rule", { kind, connector, attended, unattended });

  return { adapter, approve, clock, effects, open, opened, reaches, request, rule, run, until, view, visit };
}

test("a request keeps its reason and evidence, and cannot be approved once it expired", async (t) => {
  const f = setup(t);
  await f.open();
  const [action] = await f.run(
    "owner",
    [uses(call("browser_open", { url: "https://example.com/page", why: "To show you the page." }))],
    "Open the example page.",
  );
  assert.ok(action);
  assert.equal(action.status, "pending");
  assert.equal(action.why, "To show you the page.");
  assert.deepEqual(action.args, { url: "https://example.com/page" });
  assert.equal(action.origin?.attended, true);
  assert.equal(action.origin?.text, "Open the example page.");
  assert.equal(action.expiresAt, f.clock.now + 24 * HOUR);

  const waiting = () => f.opened().zorro.services.pendingApprovals?.();
  assert.deepEqual(await waiting(), [{ id: action.id, createdAt: action.createdAt }]);
  f.clock.now += 24 * HOUR;
  assert.deepEqual(await waiting(), []);
  assert.equal((await f.approve(action.id)).status, 409);
  assert.equal((await f.view()).actions[0]?.status, "expired");
  assert.equal(f.effects.length, 0);
});

test("an approval lapses when the action cannot start within the hour", async (t) => {
  const f = setup(t);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { execute } = f.adapter;
  f.adapter.execute = async (action, signal, id) => {
    if (action.kind === "browser_open") await held;
    return execute(action, signal, id);
  };
  await f.open();
  const slow = await f.visit("owner", "https://example.com/slow");
  const [late] = await f.run("owner", [uses(call("app_open", { app: "Finder" }))]);
  await f.approve(slow.id);
  await f.reaches(slow.id, "running");
  await f.approve(late!.id);
  f.clock.now += HOUR;
  release();
  await f.reaches(slow.id, "succeeded");
  await f.reaches(late!.id, "expired");
  assert.deepEqual(
    f.effects.map(({ kind }) => kind),
    ["browser_open"],
  );
});

test("every email send needs its own approval", async (t) => {
  const f = setup(t);
  await f.open();
  const mail = { to: "test@example.com", subject: "Hello", body: "Only simulated." };
  const send = async () => (await f.run("owner", [uses(call("email_send", mail))]))[0]!;
  assert.equal((await f.rule("email_send", "allow", "allow")).status, 400);
  const first = await send();
  assert.equal(first.status, "pending");
  assert.equal((await f.approve(first.id, { standing: true })).status, 400);
  assert.equal((await f.approve(first.id, { task: true })).status, 400);
  assert.equal((await f.approve(first.id)).status, 200);
  await f.reaches(first.id, "succeeded");
  assert.equal((await send()).status, "pending");
  assert.equal(f.effects.length, 1);

  // Not even stored state that says otherwise lets a send through.
  const verdict = authorize(
    {
      actions: [],
      permissions: [
        {
          id: "forged",
          kind: "email_send",
          scope: mail.to,
          connector: "local",
          createdAt: 0,
          unattended: true,
        },
      ],
      rules: [{ kind: "email_send", connector: "local", attended: "allow", unattended: "allow" }],
    },
    {
      action: { kind: "email_send", args: mail },
      connector: "local",
      origin: { attended: true, task: "any" },
    },
    1,
  );
  assert.equal(verdict.status, "pending");
});

test("connector rules allow, ask and refuse without the model having a say", async (t) => {
  const f = setup(t);
  await f.open();
  assert.equal((await f.rule("browser_open", "allow", "ask", "https://elsewhere.example")).status, 409);
  assert.equal((await f.rule("browser_open", "allow", "ask")).status, 200);
  const allowed = await f.reaches((await f.visit("owner")).id, "succeeded");
  assert.equal(allowed.approvedBy, "policy");
  assert.equal((await f.visit("schedule")).status, "pending");

  const finder = async () => (await f.run("owner", [uses(call("app_open", { app: "Finder" }))]))[0]!;
  const waiting = await finder();
  assert.equal(waiting.status, "pending");
  assert.equal((await f.rule("app_open", "deny", "ask")).status, 200);
  const { actions, capabilities, changes } = await f.view();
  assert.equal(actions.find(({ id }) => id === waiting.id)?.status, "blocked");
  // Unattended work is never freer than the owner's own requests.
  assert.equal(capabilities.find(({ kind }) => kind === "app_open")?.unattended, "deny");
  assert.match(changes[0]!.text, /app open/);
  assert.equal((await f.approve(waiting.id)).status, 409);
  assert.equal((await finder()).status, "blocked");
  assert.equal(f.effects.length, 1);
});

test("a task permission covers matching requests of that task, including its continuation", async (t) => {
  const f = setup(t);
  await f.open();
  const remind = (list: string, title: string) => call("reminder_create", { list, title });
  const proposed = await f.run("owner", [
    uses(remind("Personal", "First"), remind("Personal", "Second"), remind("Work", "Other")),
  ]);
  // Calls of one round run at once, so their order is not fixed.
  const [first, second, other] = ["First", "Second", "Other"].map((title) =>
    proposed.find((action) => action.kind === "reminder_create" && action.args.title === title),
  );
  const approved = await f.approve(first!.id, { task: true }, [uses(remind("Personal", "Third"))]);
  assert.equal(approved.status, 200);
  await f.reaches(first!.id, "succeeded");
  assert.equal((await f.reaches(second!.id, "succeeded")).approvedBy, "task");
  const third = await f.until(
    (action) =>
      action.kind === "reminder_create" && action.args.title === "Third" && action.status === "succeeded",
  );
  assert.equal(third.approvedBy, "task");
  assert.equal(third.origin?.task, first!.origin?.task);
  assert.equal((await f.view()).actions.find(({ id }) => id === other!.id)?.status, "pending");

  const [later] = await f.run("owner", [uses(remind("Personal", "Another day"))]);
  assert.equal(later?.status, "pending");
  assert.equal(f.effects.length, 3);
});

test("work the owner did not start cannot use the owner's permissions", async (t) => {
  const f = setup(t);
  await f.open();
  const granted = await f.visit("owner");
  await f.approve(granted.id, { standing: true, days: 30 });
  await f.reaches(granted.id, "succeeded");
  await f.reaches((await f.visit("owner")).id, "succeeded");

  const scheduled = await f.visit("schedule");
  assert.equal(scheduled.status, "pending");
  assert.equal(scheduled.origin?.attended, false);
  assert.equal(scheduled.origin?.source, "schedule");

  // A run stops counting as the owner's as soon as other input joins it.
  const [mixed] = await f.run("owner", [
    async () => {
      const { main, ctx, message } = f.opened().zorro;
      await main.submit({ ...message("Also open the page.", "watch"), whenBusy: "steer" }, ctx);
      return uses(call("action_status", { id: "none" }));
    },
    uses(call("browser_open", { url: "https://example.com/page" })),
  ]);
  assert.equal(mixed?.status, "pending");
  assert.equal(mixed?.origin?.source, "watch");

  await f.approve(scheduled.id, { standing: true, days: 30, unattended: true });
  await f.reaches(scheduled.id, "succeeded");
  await f.reaches((await f.visit("schedule")).id, "succeeded");
  assert.equal((await f.view()).permissions.filter(({ active }) => active).length, 1);

  await f.rule("browser_open", "ask", "deny");
  assert.equal((await f.visit("schedule")).status, "blocked");
  await f.reaches((await f.visit("owner")).id, "succeeded");

  f.clock.now += 30 * DAY;
  assert.equal((await f.visit("owner")).status, "pending");
  assert.equal((await f.view()).permissions[0]?.active, false);
});

test("invalid decisions and settings are refused, and settings survive a restart", async (t) => {
  const f = setup(t);
  await f.open();
  const { id } = await f.visit("owner");
  for (const options of [
    { standing: true, task: true },
    { standing: true, days: 0 },
    { standing: true, days: 366 },
    { standing: true, days: "7" },
    { standing: "yes" },
  ])
    assert.equal((await f.approve(id, options)).status, 400, JSON.stringify(options));
  assert.equal((await f.request("/actions/decide", { id, decision: "deny", task: true })).status, 400);
  assert.equal((await f.request("/actions/decide", { id, decision: "deny" })).status, 200);

  for (const pendingHours of [0, 169, 1.5, "2", null])
    assert.equal((await f.request("/actions/settings", { pendingHours })).status, 400);
  assert.equal((await f.request("/actions/settings", { pendingHours: 2 })).status, 200);
  await f.open();
  assert.equal((await f.view()).settings.pendingHours, 2);
  assert.equal((await f.visit("owner")).expiresAt, f.clock.now + 2 * HOUR);

  const page = await f.request("/actions/history");
  assert.equal(page.data.actions.length, 1);
  assert.deepEqual(
    page.data.actions[0]?.events?.map(({ what }) => what),
    ["Requested", "Declined by you"],
  );
  assert.equal((await f.request("/actions/history?offset=1")).data.actions.length, 0);
  assert.equal((await f.request("/actions/history?offset=-1")).status, 400);
  assert.equal(f.effects.length, 0);
});

test("records saved by the previous version keep working, for the owner's requests only", async (t) => {
  const f = setup(t);
  await f.open();
  const Saved = defineDoc<{ actions: ActionRecord[]; permissions: Permission[] }>({
    kind: "zorro.actions",
    version: 1,
    scope: "session",
    initial: () => ({ actions: [], permissions: [] }),
    checkpointWhen: () => true,
  });
  const { harness, ctx } = f.opened().zorro;
  await harness.commit(async (tx) => {
    const saved = await tx.doc(Saved);
    saved.actions.push({
      kind: "app_open",
      args: { app: "Finder" },
      id: "old-action",
      summary: "Open Finder",
      status: "pending",
      connector: "local",
      createdAt: f.clock.now,
      updatedAt: f.clock.now,
    });
    saved.permissions.push({
      id: "old-permission",
      kind: "browser_open",
      scope: "https://example.com",
      connector: "local",
      createdAt: f.clock.now,
    });
  }, ctx);
  await f.open();
  assert.equal((await f.approve("old-action")).status, 200);
  await f.reaches("old-action", "succeeded");
  assert.equal((await f.visit("schedule")).status, "pending");
  assert.equal((await f.reaches((await f.visit("owner")).id, "succeeded")).approvedBy, "permission");
});

test("the desk links to every page and its script parses", async () => {
  const routes = clientRoutes();
  const html = await routes["GET /desk"]!().text();
  for (const path of [
    "/",
    "/tasks",
    "/connections",
    "/channels",
    "/preferences",
    "/computer",
    "/workspace",
    "/knowledge",
    "/files",
  ])
    assert.ok(html.includes(`href="${path}"`), path);
  new Script(await routes["GET /desk.js"]!().text());
});
