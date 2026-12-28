/** What the model is told about goals and jobs, in the real requests: only how they are now, also after a restart. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { section } from "@earendil-works/pi-durable";
import type { Plan } from "../plugins/goals/deletion.ts";
import goals from "../plugins/goals/index.ts";
import type { GoalView } from "../plugins/goals/model.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const options = { timeout: 30_000 };
const RULE = "Take off your shoes.";

/** A plugin that has one section stored by Pi, as goals and schedule had in earlier versions. */
const stored =
  (key: string, text: string): Plugin =>
  () => ({ extension: { sections: [section(key, () => text)] } });
const current: Record<string, Plugin> = { goals, schedule, house: stored("house", RULE) };

/** Every text the system messages of a request have for a section, removals too. */
const all = (request: readonly Message[], key: string) =>
  request.flatMap((message) =>
    message.role === "system" && message.sections?.[key] !== undefined ? [message.sections[key]] : [],
  );
/** The text of a section that has to be in the request exactly once, in its own tag. */
function only(request: readonly Message[], key: string): string {
  const texts = all(request, key);
  assert.equal(texts.length, 1, `${key} is there ${texts.length} times`);
  const text = texts[0];
  assert.ok(typeof text === "string", `${key} is removed instead of given`);
  assert.ok(text.startsWith(`<${key}>\n`) && text.endsWith(`\n</${key}>`), text);
  return text;
}
const system = (request: readonly Message[]) =>
  JSON.stringify(request.filter(({ role }) => role === "system"));
const spoken = (request: readonly Message[]) => request.filter(({ role }) => role !== "system");

const uses = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** The real kernel in a home of its own, with a scripted model that keeps what it was sent. */
async function fixture(t: TestContext, first = current) {
  t.mock.method(Date, "now", () => Date.parse("2027-01-02T12:00Z"));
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
  const home = mkdtempSync(join(tmpdir(), "zorro-current-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const open = (plugins: Record<string, Plugin>) =>
    openZorro({ config, home, models, persona: "test", plugins });
  app = await open(first);

  const answered = async (response: Response) => {
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const post = async (path: string, body: object) =>
    answered(
      await app!.fetch(
        new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
      ),
    );
  const get = async (path: string) => answered(await app!.fetch(new Request(`http://localhost${path}`)));

  /** Sends a message of the owner and gives the messages of each request the answer took. */
  async function ask(text: string, ...tools: ReturnType<typeof uses>[]): Promise<Message[][]> {
    const requests: Message[][] = [];
    faux.setResponses(
      [...tools, fauxAssistantMessage("All right.")].map(
        (answer): FauxResponseStep =>
          (context) => {
            requests.push(JSON.parse(JSON.stringify(context.messages)) as Message[]);
            return answer;
          },
      ),
    );
    const { main, ctx, message } = app!.zorro;
    const submission = await main.submit(message(text, "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    assert.equal(requests.length, tools.length + 1);
    return requests;
  }

  return {
    ask,
    post,
    /** The one request of an answer without tools. */
    request: async (text: string) => (await ask(text))[0]!,
    goal: async (body: object, path = "/goals") => ((await post(path, body)) as { goal: GoalView }).goal,
    job: async (title: string) => {
      const { tasks } = (await get("/tasks/data")) as { tasks: { id: string; title: string }[] };
      const found = tasks.find((task) => task.title === title);
      assert.ok(found, `no job ${title}`);
      return found.id;
    },
    reopen: async (plugins = current) => {
      await app!.close();
      app = await open(plugins);
    },
  };
}

test("a goal that is changed, completed or deleted leaves no old text behind", options, async (t) => {
  const f = await fixture(t);
  const empty = only(await f.request("Hello"), "goals");
  assert.match(empty, /^<goals>\nOwner's goals\. Keep them current with goal_save: /);
  assert.match(empty, /saving one schedules nothing, so set a reminder or recurring job only when they ask/);
  assert.match(empty, /\n\(none yet\)\n/);

  const { id } = await f.goal({ title: "Learn to sail", why: "Freedom", next: "Find a school" });
  const piano = await f.goal({ title: "Play the piano", next: "Tune it" });
  const before = await f.request("I want to learn to sail, at the school in Kiel");
  assert.match(
    only(before, "goals"),
    /- Learn to sail \(id \w+\)\n {2}why: Freedom\n {2}next step: Find a school/,
  );
  assert.match(only(before, "goals"), /- Play the piano/);

  await f.goal({ id, title: "Cross the Atlantic", next: "Buy a boat" });
  const edited = await f.request("And now?");
  assert.match(
    only(edited, "goals"),
    /- Cross the Atlantic \(id \w+\)\n {2}why: Freedom\n {2}next step: Buy a boat/,
  );
  assert.match(only(edited, "goals"), /- Play the piano/);
  assert.doesNotMatch(system(edited), /Learn to sail|Find a school/);
  // What was said stays as it was, also where it names what has changed since.
  assert.deepEqual(spoken(edited).slice(0, spoken(before).length), spoken(before));
  assert.match(JSON.stringify(spoken(edited)), /learn to sail, at the school in Kiel/);

  await f.goal({ id: piano.id, status: "done" });
  await f.reopen();
  const completed = await f.request("After a restart?");
  assert.match(only(completed, "goals"), /- Cross the Atlantic/);
  assert.doesNotMatch(system(completed), /Play the piano|Tune it|Learn to sail|Find a school/);

  const { token } = (await f.post("/goals/delete/preview", { id })) as Plan;
  await f.post("/goals/delete", { id, confirm: token });
  const deleted = await f.request("Anything left?");
  assert.equal(only(deleted, "goals"), empty);
  await f.reopen();
  const restarted = await f.request("And after another restart?");
  assert.equal(only(restarted, "goals"), empty);
  for (const request of [deleted, restarted]) {
    assert.doesNotMatch(system(request), /Atlantic|Freedom|Buy a boat|piano|sail/i);
    assert.match(only(request, "house"), /Take off your shoes\./);
    assert.match(JSON.stringify(spoken(request)), /learn to sail, at the school in Kiel/);
  }
});

test("the rule about muted goals comes and goes with them", options, async (t) => {
  const f = await fixture(t);
  const { id } = await f.goal({ title: "Move house", why: "More room" });
  const heard = only(await f.request("Hello"), "goals");
  assert.match(heard, /why: More room/);
  assert.doesNotMatch(heard, /muted/);

  await f.goal({ id, muted: true }, "/goals/mute");
  const request = await f.request("And now?");
  assert.match(
    only(request, "goals"),
    /Do not bring up muted goals yourself; .*\n- Move house \(id \w+, muted\)\n/,
  );
  assert.doesNotMatch(system(request), /More room/);

  await f.goal({ id, muted: false }, "/goals/mute");
  assert.equal(only(await f.request("And again?"), "goals"), heard);
});

test("a job that is changed, cancelled or deleted leaves no old text behind", options, async (t) => {
  const f = await fixture(t);
  const empty = only(await f.request("Hello"), "schedule");
  assert.match(empty, /^<schedule>\nReminders and recurring jobs, which you set with schedule_add\. /);
  assert.match(empty, /Times are UTC\. Owner can edit, pause, resume and run them at \/tasks\.\n\(none\)\n/);

  const briefing = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };
  await f.post("/tasks/create", { ...briefing, requestId: "create-briefing" });
  await f.post("/tasks/create", {
    title: "Water plants",
    task: "Remind me of the ferns",
    at: "2027-01-05T09:00",
    requestId: "create-plants",
  });
  const id = await f.job("Briefing");
  const plants = await f.job("Water plants");
  const before = only(await f.request("What is planned?"), "schedule");
  assert.ok(before.includes(`- ${id}: Briefing (cron 0 8 * * *): Write the briefing`), before);
  assert.match(before, new RegExp(`- ${plants}: Water plants \\(.+\\): Remind me of the ferns`));

  await f.post("/tasks/edit", { id, title: "Digest", task: "Sum up the news", cron: "0 9 * * *" });
  await f.post("/tasks/pause", { id });
  const edited = await f.request("And now?");
  const text = only(edited, "schedule");
  assert.ok(text.includes(`- ${id}: Digest (paused, cron 0 9 * * *): Sum up the news`), text);
  assert.match(text, /Water plants/);
  assert.doesNotMatch(system(edited), /Briefing|Write the briefing|cron 0 8/);

  await f.post("/tasks/delete", { id });
  await f.reopen();
  const deleted = await f.request("After a restart?");
  assert.match(only(deleted, "schedule"), /Water plants/);
  assert.doesNotMatch(system(deleted), /Digest|Sum up the news|Briefing/);

  // Within one answer too: the request after the tool call has no trace of the job, and the call itself stays.
  const [asked, cancelled] = await f.ask("Cancel the plants", uses("schedule_cancel", { id: plants }));
  assert.match(only(asked!, "schedule"), /Water plants/);
  assert.equal(only(cancelled!, "schedule"), empty);
  await f.reopen();
  const restarted = await f.request("And after another restart?");
  assert.equal(only(restarted, "schedule"), empty);
  for (const request of [cancelled!, restarted]) {
    assert.doesNotMatch(system(request), /Water plants|ferns/);
    assert.match(JSON.stringify(spoken(request)), /schedule_cancel/);
    assert.match(only(request, "house"), /Take off your shoes\./);
  }
});

test("what Zorro saves itself shows in its next request, once", options, async (t) => {
  const f = await fixture(t);
  const [, added] = await f.ask(
    "I want to sail",
    uses("goal_save", { title: "Learn to sail", next: "Find a school" }),
  );
  assert.match(only(added!, "goals"), /- Learn to sail \(id \w+\)\n {2}next step: Find a school/);
  const [open, done] = await f.ask(
    "I can sail now",
    uses("goal_save", { title: "Learn to sail", status: "done" }),
  );
  assert.match(only(open!, "goals"), /Learn to sail/);
  assert.match(only(done!, "goals"), /\(none yet\)/);
  assert.doesNotMatch(system(done!), /Learn to sail|Find a school/);
  assert.match(JSON.stringify(spoken(done!)), /Learn to sail/);
});

test("sections stored by an earlier version are taken out of old chats", options, async (t) => {
  const earlier = (when: string): Record<string, Plugin> => ({
    goals: stored("goals", `${when} goal`),
    schedule: stored("schedule", `${when} job`),
    house: stored("house", RULE),
  });
  const f = await fixture(t, earlier("Ancient"));
  await f.request("Hello");
  await f.reopen(earlier("Former"));
  // Pi sends the replaced text again, which is why these are not sections any more.
  const old = await f.request("Still there?");
  for (const key of ["goals", "schedule"]) assert.equal(all(old, key).length, 2);

  await f.reopen();
  const { id } = await f.goal({ title: "Read more" });
  for (const text of ["After the upgrade?", "And the next time?"]) {
    const request = await f.request(text);
    assert.match(only(request, "goals"), new RegExp(`- Read more \\(id ${id}\\)`));
    assert.match(only(request, "schedule"), /\n\(none\)\n/);
    assert.doesNotMatch(system(request), /Ancient|Former/);
    assert.match(only(request, "house"), /Take off your shoes\./);
    assert.deepEqual(spoken(request).slice(0, spoken(old).length), spoken(old));
  }
});
