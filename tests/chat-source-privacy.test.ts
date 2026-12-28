/** What Zorro still learns, through memory and commitments, about messages the owner deleted or hid from it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { createThreads } from "../plugins/chat/threads.ts";
import { Archive } from "../plugins/memory/archive.ts";
import memory from "../plugins/memory/index.ts";
import { chatOrigins, sourceForZorro } from "../plugins/memory/sources.ts";
import type { ShownFact } from "../plugins/memory/types.ts";
import { ownerQuote } from "../plugins/proactive/chat.ts";
import proactive from "../plugins/proactive/index.ts";
import { createPace } from "../plugins/proactive/pace.ts";
import { day, defaults } from "../plugins/proactive/policy.ts";
import { reviewMessage } from "../plugins/proactive/review.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Tracked = {
  id: string;
  title: string;
  status: string;
  nextAt?: number;
  evidence: { quote: string; href?: string }[];
};
type Feedback = { commitments: Tracked[]; pending: { id: string }[] };

const options = { timeout: 20_000 };
const GONE = "From messages that you can no longer see";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-source-privacy-"));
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
    // Paused, so that no review starts by itself and what is queued stays there.
    plugins: {
      proactive: { settings: { pausedUntil: Date.now() + day, afterChat: false, reviewTimes: [] } },
    },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** What the model was sent, one text per request. */
  const requests: string[] = [];
  return {
    home,
    requests,
    async open(plugins: Record<string, Plugin>) {
      const app = await openZorro({ config, home, models, persona: "test", plugins });
      apps.push(app);
      // The same function the chat plugin is to offer, for as long as it does not do so itself.
      app.zorro.services.chatTitleForAgent ??= createThreads(app.zorro).titleForZorro;
      return app;
    },
    /** The owner says this in the app. Returns the id of their message. */
    async say(app: App, thread: string, text: string, ...replies: Reply[]) {
      faux.setResponses(
        (replies.length ? replies : [fauxAssistantMessage("Noted.")]).map((reply) => (context: unknown) => {
          requests.push(JSON.stringify(context));
          return reply;
        }),
      );
      await call(app, "/send", { thread, text });
      const conversation = (await app.zorro.services.threads!()).find(
        ({ id }) => id === (thread === "main" ? app.zorro.main.id : Number(thread)),
      )!;
      await conversation.waitForIdle(app.zorro.ctx);
      const { messages } = (await call(app, `/history?thread=${thread}`)) as { messages: ChatItem[] };
      return messages.findLast((message) => message.role === "owner" && message.text === text)!.id;
    },
  };
}

const call = async (app: App, path: string, body?: object): Promise<unknown> => {
  const init = body && {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const createThread = async (app: App) => ((await call(app, "/threads", {})) as { id: string }).id;
type Listed = {
  id: string;
  title: string;
  source?: { thread: string; message: string; title: string };
  sourceUnavailable?: true;
};
/** The chats as the owner sees them listed. */
const listed = async (app: App) => ((await call(app, "/threads")) as { threads: Listed[] }).threads;
/** Makes a side chat that continues from this message. */
const branchFrom = async (app: App, thread: string, message: string) => {
  const body = { source: { thread, message }, requestId: `branch-${message}` };
  return ((await call(app, "/threads", body)) as { id: string }).id;
};
type Action = "delete" | "hide" | "show";
const change = (app: App, thread: string, id: string, action: Action, turn = false) =>
  call(app, "/messages/context", { thread, id, action, turn });

const useTool = (name: string, input: Record<string, string>) =>
  fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });

test("a source for Zorro goes by the messages behind the fact", options, async (t) => {
  const f = fixture(t);
  const app = await f.open({ chat });
  const { zorro } = app;
  const thread = await createThread(app);
  // The first message names the chat.
  const title = "Plan the surprise party for Ada";
  const first = await f.say(app, thread, title);
  const second = await f.say(app, thread, "The band starts at nine.");
  const document_id = `chat-${first}`;
  const source = (...evidence: string[]) => sourceForZorro(zorro, { document_id, evidence });
  const forOwner = async () => (await chatOrigins(zorro, [document_id])).get(document_id);
  const link = (id: string) => `/#thread/${thread}/message/${id}`;
  const from = (name: string, id: string) => ({
    label: `From one or more messages in ${name}`,
    href: link(id),
  });
  // It continues from the second message, so the link stays while the name of this chat may go.
  const branch = await branchFrom(app, thread, second);
  /** What the owner sees this chat called, in the list and at the branch, and what Zorro is told at the branch. */
  const names = async () => {
    const chats = await listed(app);
    return {
      chat: chats.find(({ id }) => id === thread)?.title,
      branch: chats.find(({ id }) => id === branch)?.source,
      forZorro: (await zorro.services.branchPoint!(Number(branch)))?.title,
    };
  };
  const named = (owner: string, forZorro: string) => ({
    chat: owner,
    branch: { thread, message: second, title: owner },
    forZorro,
  });
  assert.deepEqual(await names(), named(title, title));

  const seen = from(`“${title}”`, first);
  assert.deepEqual(await source(first, second), { origin: seen, quotable: true });
  // The document is named after the first message, but this fact rests on the second one.
  assert.deepEqual(await source(second), { origin: from(`“${title}”`, second), quotable: true });
  assert.deepEqual(await source(), { origin: seen, quotable: true }, "without evidence the document counts");
  // Without a safe name there is none, though the stored one is at hand.
  const nameless = { ...zorro, services: { threads: zorro.services.threads! } };
  assert.deepEqual(await sourceForZorro(nameless, { document_id, evidence: [first] }), {
    origin: from("an unnamed chat", first),
    quotable: true,
  });

  await change(app, thread, first, "hide");
  assert.deepEqual(await source(second), { origin: from("an unnamed chat", second), quotable: true });
  assert.deepEqual(await source(first, second), { origin: from("an unnamed chat", second), quotable: false });
  assert.deepEqual(await source(first), { origin: { label: GONE }, quotable: false });
  assert.deepEqual(await source(), { origin: { label: GONE }, quotable: false });
  assert.deepEqual(await forOwner(), seen, "the owner keeps the name and the link");
  assert.deepEqual(await names(), named(title, ""), "hiding takes the name from Zorro only");
  const page = await call(app, `/history?thread=${thread}&around=${first}`);
  const { messages } = page as { messages: ChatItem[] };
  assert.ok(messages.some(({ id, text }) => id === first && text === title));

  await change(app, thread, first, "show");
  assert.deepEqual(await source(first, second), { origin: seen, quotable: true });
  assert.deepEqual(await names(), named(title, title));

  await change(app, thread, first, "delete");
  assert.deepEqual(await source(first), { origin: { label: GONE }, quotable: false });
  assert.deepEqual(await source(second), { origin: from("an unnamed chat", second), quotable: true });
  assert.deepEqual(await forOwner(), {
    label: "From one or more messages in an unnamed chat, the first of which you deleted",
    href: `/#thread/${thread}`,
  });
  assert.deepEqual(await names(), named("", ""), "deleting takes the name from the owner too");
  assert.doesNotMatch(JSON.stringify(await listed(app)), /surprise|party|Ada/);
  // A name the owner gives is not taken from the message.
  await call(app, "/threads/update", { id: thread, title: "Music" });
  assert.deepEqual(await source(second), { origin: from("“Music”", second), quotable: true });
  assert.deepEqual(await names(), named("Music", "Music"));

  await call(app, "/threads/update", { id: thread, deleted: true });
  assert.deepEqual(await source(second), { origin: { label: GONE }, quotable: false });
  // What the owner typed at /knowledge rests on no message.
  const typed = { document_id: "owner-request-1", evidence: ["owner-request-1"] };
  assert.deepEqual(await sourceForZorro(zorro, typed), { quotable: true });
});

test("memory_get keeps a fact but not the words, name or link of a hidden message", options, async (t) => {
  const f = fixture(t);
  const before = await f.open({ chat });
  const thread = await createThread(before);
  const quote = "Plan the surprise party for Ada";
  const id = await f.say(before, thread, quote);
  await before.close();

  const text = "The owner organises something in March.";
  const archive = new Archive(f.home, "UTC");
  await archive.open();
  const claim = { text, kind: "fact", salience: "normal", confidence: 0.9, quote, evidence: [id] } as const;
  await archive.append(`chat-${id}`, [{ ...claim, evidence: [...claim.evidence] }], Date.now());
  const { uri } = (await archive.records())[0]!;
  await archive.close();

  let parts: PluginParts;
  const observed: Plugin = async (zorro, settings) => {
    parts = await memory(zorro, settings);
    return parts;
  };
  const app = await f.open({ chat, memory: observed });
  const { main, ctx } = app.zorro;
  const get = async () => {
    const tool = parts.extension!.tools!.find(({ name }) => name === "memory_get")!;
    const api = { conversationId: main.id } as ToolExecutionApi;
    return JSON.stringify(await tool.execute({ uri } as never, api, ctx));
  };
  const link = `/#thread/${thread}/message/${id}`;
  const branch = await branchFrom(app, thread, id);
  const branched = async () => (await listed(app)).find((item) => item.id === branch)!;

  const shown = await get();
  assert.ok(shown.includes(`In their words: \\"${quote}\\"`), shown);
  assert.ok(shown.includes(`“${quote}” (${link})`), shown);
  assert.deepEqual((await branched()).source, { thread, message: id, title: quote });

  for (const action of ["hide", "delete"] as const) {
    await change(app, thread, id, action);
    const answer = await get();
    assert.ok(answer.includes(`Fact: ${text}`), answer);
    assert.match(answer, /Status: active/);
    assert.match(answer, /In their words: left out/);
    assert.ok(answer.includes(`Source: ${GONE}`), answer);
    assert.doesNotMatch(answer, /surprise|party|Ada|#thread/);
    const { facts } = (await call(app, "/knowledge/facts")) as { facts: ShownFact[] };
    assert.deepEqual(
      facts.map((fact) => fact.text),
      [text],
    );
    const { origin } = facts[0]!;
    const { source, sourceUnavailable } = await branched();
    assert.deepEqual([source, sourceUnavailable], [undefined, true], "the branch has lost its message");
    const chats = await listed(app);
    const { title } = chats.find((item) => item.id === thread)!;
    if (action === "hide") {
      const label = `From one or more messages in “${quote}”`;
      assert.deepEqual(origin, { label, href: link }, "the owner still sees where it is from");
      assert.equal(title, quote);
      await change(app, thread, id, "show");
      assert.equal(await get(), shown);
      assert.deepEqual((await branched()).source, { thread, message: id, title: quote });
    } else {
      assert.deepEqual(origin, {
        label: "From one or more messages in an unnamed chat, the first of which you deleted",
        href: `/#thread/${thread}`,
      });
      assert.equal(title, "");
      assert.doesNotMatch(JSON.stringify([origin, chats]), /surprise|party|Ada/);
    }
  }
});

/** Commitments as the owner sees them, and all that a private review would be told. */
async function commitments(app: App) {
  // The page looks at the chat first, as each cycle does.
  const view = (await call(app, "/feedback/data")) as Feedback;
  const review = await reviewMessage(app.zorro, createPace("UTC"), {
    events: [],
    settings: defaults,
    chat: [],
    now: Date.now(),
  });
  return { ...view, review: JSON.stringify(review) };
}

test("a commitment on a hidden message is out of Zorro's sight until it is shown", options, async (t) => {
  const f = fixture(t);
  const app = await f.open({ chat, proactive });
  const quote = "waiting on a refund";
  const track = useTool("commitment_track", { title: "Money from Acme", quote });
  const id = await f.say(
    app,
    "main",
    "I'm still waiting on a refund from Acme.",
    track,
    fauxAssistantMessage("Noted."),
  );
  const before = await commitments(app);
  const [tracked] = before.commitments;
  const href = `/#thread/main/message/${id}`;
  assert.deepEqual([tracked!.status, tracked!.evidence.map((entry) => entry.href)], ["open", [href]]);
  assert.match(before.review, /Money from Acme.*waiting on a refund/);
  await app.zorro.services.initiative!.enqueue({
    id: `commitment:${tracked!.id}:1`,
    source: "tracked commitments",
    title: "Follow up: Money from Acme",
    detail: `Evidence: "${quote}"`,
  });
  assert.equal((await commitments(app)).pending.length, 1);

  await change(app, "main", id, "hide", true);
  const hidden = await commitments(app);
  assert.deepEqual(hidden.pending, [], "a follow-up that waited quoted the message");
  assert.doesNotMatch(hidden.review, /Acme|refund/);
  const [kept] = hidden.commitments;
  assert.equal(kept!.title, "Money from Acme", "the owner still has it on the page");
  assert.equal(kept!.status, "dropped");
  assert.deepEqual(
    kept!.evidence.map((entry) => entry.href),
    [href],
  );
  assert.doesNotMatch(kept!.evidence[0]!.quote, /refund/);
  await f.say(app, "main", "What else is there?");
  // The description of a tool has a refund as its example.
  assert.doesNotMatch(f.requests.at(-1)!, /Acme|waiting on a refund/);

  await change(app, "main", id, "show");
  const shown = await commitments(app);
  assert.deepEqual(shown.commitments, before.commitments, "as it was, with the same next follow-up");
  assert.match(shown.review, /Money from Acme.*waiting on a refund/);

  // What the owner decides meanwhile stays.
  await change(app, "main", id, "hide", true);
  await commitments(app);
  await call(app, "/feedback/commitments/update", { id: tracked!.id, status: "done" });
  await change(app, "main", id, "show");
  const [done] = (await commitments(app)).commitments;
  assert.equal(done!.status, "done");
  assert.equal(done!.evidence[0]!.quote, quote);

  // Deleting goes further than hiding: the quote does not come back.
  await change(app, "main", id, "hide", true);
  await commitments(app);
  await change(app, "main", id, "delete", true);
  const [last] = (await commitments(app)).commitments;
  assert.deepEqual([last!.status, last!.evidence.length], ["done", 1]);
  assert.equal(last!.evidence[0]!.href, undefined, "only what the owner did on the page is left");
});

const lists = (request: string) => request.split("<commitments>").length - 1;

test("a request has only the present list of commitments, also after a restart", options, async (t) => {
  const f = fixture(t);
  let app = await f.open({ chat, proactive });
  const restart = async () => {
    await app.close();
    app = await f.open({ chat, proactive });
  };
  /** What the model gets with this message. Nothing else looks at the chat before it, such as the feedback page. */
  const ask = async (text: string, ...replies: Reply[]) => {
    await f.say(app, "main", text, ...replies);
    return f.requests.at(-1)!;
  };
  const noted = fauxAssistantMessage("Noted.");
  const track = (title: string, quote: string) => useTool("commitment_track", { title, quote });
  const secret = /Acme|waiting on a refund/;

  const refund = "I'm still waiting on a refund from Acme.";
  const id = await f.say(app, "main", refund, track("Money from Acme", "waiting on a refund"), noted);
  assert.equal(lists(f.requests.at(-1)!), 1);
  // The list changes while the commitment is on it, so there were several with its title.
  const both = await ask("The courier owes me a call.", track("Courier call", "owes me a call"), noted);
  assert.equal(lists(both), 1);
  assert.match(both, /<commitments>.*Money from Acme.*Courier call.*<\/commitments>/);

  await change(app, "main", id, "hide", true);
  const hidden = await ask("What is open?");
  assert.doesNotMatch(hidden, secret);
  assert.match(hidden, /<commitments>.*Courier call.*<\/commitments>/);
  await restart();
  assert.doesNotMatch(await ask("And after a restart?"), secret);

  await change(app, "main", id, "show");
  const shown = await ask("And now?");
  assert.equal(lists(shown), 1);
  assert.match(shown, /<commitments>.*Money from Acme.*Courier call.*<\/commitments>/);

  await change(app, "main", id, "delete", true);
  assert.doesNotMatch(await ask("Is it gone?"), secret);
  await restart();
  assert.doesNotMatch(await ask("Still gone?"), secret);

  const { commitments: left } = (await call(app, "/feedback/data")) as Feedback;
  const courier = left.find(({ title }) => title === "Courier call")!;
  await call(app, "/feedback/commitments/update", { id: courier.id, status: "done" });
  assert.equal(lists(await ask("Is anything left?")), 0);
});

test("lists of commitments that an earlier version stored are not sent again", options, async (t) => {
  const f = fixture(t);
  let title = "Money from Acme";
  const earlier: Plugin = async (zorro, settings) => {
    const { extension, ...parts } = await proactive(zorro, settings);
    const sections = [section("commitments", () => `- c1: ${title}`)];
    return { ...parts, extension: { ...extension, hooks: [], sections } };
  };
  const before = await f.open({ chat, proactive: earlier });
  await f.say(before, "main", "Hello.");
  title = "Money from Acme and Sons";
  await f.say(before, "main", "Hello again.");
  // Pi sends the first list along with the second.
  assert.equal(lists(f.requests.at(-1)!), 2);
  await before.close();

  const app = await f.open({ chat, proactive });
  for (const text of ["Good morning.", "Good evening."]) {
    await f.say(app, "main", text);
    assert.doesNotMatch(f.requests.at(-1)!, /Acme|"commitments"|<commitments>/);
    assert.match(f.requests.at(-1)!, /<chat_format>/, "other sections stay");
  }
});

test("a commitment with another message stays open without the hidden words", options, async (t) => {
  const f = fixture(t);
  const app = await f.open({ chat, proactive });
  const noted = fauxAssistantMessage("Noted.");
  const track = useTool("commitment_track", { title: "Courier call", quote: "owes me a call" });
  const first = await f.say(app, "main", "The courier owes me a call.", track, noted);
  const [{ id }] = (await commitments(app)).commitments as [Tracked];
  const update = useTool("commitment_update", { id, quote: "about the violin" });
  await f.say(app, "main", "It is about the violin.", update, noted);

  await change(app, "main", first, "hide", true);
  const hidden = await commitments(app);
  assert.equal(hidden.commitments[0]!.status, "open");
  assert.match(hidden.review, /about the violin/);
  assert.doesNotMatch(hidden.review, /owes me a call/);

  await change(app, "main", first, "delete", true);
  const [left] = (await commitments(app)).commitments;
  assert.equal(left!.status, "open");
  assert.deepEqual(
    left!.evidence.map((entry) => entry.quote),
    ["about the violin"],
  );
});

test("a quote is tied to a message that Zorro can still see", options, async (t) => {
  const f = fixture(t);
  const app = await f.open({ chat, proactive });
  const { zorro } = app;
  const older = await f.say(app, "main", "I promised Sam a book.");
  const newer = await f.say(app, "main", "Yes, I promised Sam a book!");
  const quoted = async () => {
    const evidence = await ownerQuote(zorro, zorro.main.id, "promised Sam");
    assert.ok(evidence.kind === "chat");
    return String(evidence.entryId);
  };
  assert.equal(await quoted(), newer);
  await change(app, "main", newer, "hide");
  assert.equal(await quoted(), older);
  await change(app, "main", older, "delete");
  await assert.rejects(quoted(), /exact words from a recent message/);
});
