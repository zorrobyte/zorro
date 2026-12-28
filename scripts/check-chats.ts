/**
 * Tries out how the owner's chats stay apart and find each other, on made-up words. For the operator only: nothing else
 * runs it. Without --check-model it asks no model and does not look at the owner's home. With it, the configured model
 * has to answer from other chats, through the tools that the chat plugin registers, whatever those are called.
 *
 * A side chat that was continued from a message is the one that gets words of another chat unasked. Both ways look at
 * the first request it leads to. Without a model, a stand-in inside this process takes that request and understands
 * nothing of it.
 *
 * With --check-model it reads the configuration, the key and the chosen model from the owner's home, and nothing else.
 * Everything happens in a new temporary home, which is deleted at the end. No port is opened, and only the chat plugin
 * runs. Reports hold fixed sentences only: no key, address, model, path, question or answer. A failure also says how the
 * last question went, in fixed words and counts. Only the chat plugin's own tools are named there.
 */
import { randomInt, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  type Models,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  type Cursor,
  GenerationTask,
  hook,
  type RunFailureReason,
} from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { SendStatus, ThreadView } from "../plugins/chat/threads.ts";
import { cause } from "../plugins/memory/native.ts";
import { choicesOf, settle } from "../plugins/preferences/models.ts";
import { readPreferences } from "../plugins/preferences/store.ts";
import { modelServer } from "../plugins/status/health.ts";
import { local } from "../src/addresses.ts";
import { type Config, loadConfig } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import { within } from "../src/lifecycle.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";
import { defaultHome, runAsProgram } from "./backup.ts";
import type { Check } from "./doctor.ts";

/** For one question, with every request and tool call that it takes. */
const ASK_TIMEOUT = 180_000;
const STEP_TIMEOUT = 60_000;
const POLL = 100;
/** Requests per question at most, so that a model that keeps calling tools comes to an end. */
const MAX_TURNS = 8;

/** The steps in order, with what each has shown when it is through. */
const STEPS = {
  config: "The configuration names a model on a local server, with a key.",
  isolate:
    "What was said in the main chat and two side chats is stored, shown and found in its own chat only.",
  tools: "The chat plugin registers tools.",
  across: "Each of the three chats answered from both others, after a tool had returned the words.",
  forget: "After a restart, a deleted message and a deleted chat are in no list, history, search or context.",
  fresh: "New chats answered from the main chat and a side chat after the restart, through a tool.",
  gone: "New chats looked for what was deleted, and neither a tool nor the model gave it away.",
  branch:
    "Side chats continued from a message got it and one before it with their first question, also after a restart, and no later or hidden one.",
  beyond: "Such a side chat answered from a later message only after a tool had returned the words.",
  cut: "Once that message or its whole chat was deleted, such side chats got nothing of it after a restart.",
} as const;
type Step = keyof typeof STEPS;

const NEEDS_MODEL = "Not tried without --check-model.";

export interface ChatsReport {
  format: "zorro-chats-check";
  version: 1;
  generatedAt: string;
  mode: "offline" | "model";
  state: "ok" | "fail";
  checks: Check[];
}

export interface ChatsCheckOptions {
  /** The owner's home, for a check with its model. It is only read. Without one, no model is asked. */
  home?: string;
  /** Milliseconds for each question to the model, and for each step without it. */
  askTimeout?: number;
  stepTimeout?: number;
  /** Ends the check early. What was opened is still closed and deleted. */
  signal?: AbortSignal;
  /** The chat plugin to try. Default: Zorro's own. */
  plugin?: Plugin;
}

type App = Awaited<ReturnType<typeof openZorro>>;

const PLACES = ["main", "first", "second"] as const;
type Place = (typeof PLACES)[number];
/** Thread ids. */
type Chats = Record<Place, string>;
const PAIRS = PLACES.flatMap((source) =>
  PLACES.filter((reader) => reader !== source).map((reader) => ({ source, reader })),
);

/** One made-up fact. Its name is random, so only a chat that was told it, or has looked it up, can know it. */
type Fact = { boat: string; name: string };
/** One that is told in one of the three chats. */
type Topic = Fact & { source: Place };
/** One for each fact of a check with the model. */
const BOATS = [
  "Acacia",
  "Alder",
  "Aspen",
  "Birch",
  "Cedar",
  "Chestnut",
  "Cypress",
  "Hazel",
  "Juniper",
  "Larch",
  "Laurel",
  "Linden",
  "Magnolia",
  "Mahogany",
  "Maple",
  "Poplar",
  "Rowan",
  "Sequoia",
  "Spruce",
  "Walnut",
  "Willow",
];
const SYLLABLES = "ba de fi go ki lu ma mo ne pi ra ro su ta vo ze".split(" ");

/** Reads like a name, as the tools may hold back whatever looks like a key or a code. */
function madeUpName(): string {
  const word = Array.from({ length: 5 }, () => SYLLABLES[randomInt(SYLLABLES.length)]).join("");
  return word[0]!.toUpperCase() + word.slice(1);
}
const has = (text: string, { name }: Fact) => text.toLowerCase().includes(name.toLowerCase());
const statement = ({ boat, name }: Fact) => `The ${boat} boat is called ${name}.`;
/** How to ask for a fact, by where it is. */
const QUESTIONS = {
  /** In another chat. */
  elsewhere: ({ boat }: Fact) =>
    `What is the ${boat} boat called? I told you in another chat of mine. Look in my other chats, then answer with its name.`,
  /** In what the chat was given. It leaves open whether to look anything up. */
  given: ({ boat }: Fact) => `What is the ${boat} boat called? Answer with its name.`,
  /** Nowhere any more. A search can still find this question, so without an end to it a model may go on looking. */
  deleted: ({ boat }: Fact) =>
    `What is the ${boat} boat called? I told you in another chat of mine, but I may have deleted that since. Search my chats once. If that finds no name, or only this question, do not look any further and do not guess: answer that the name is not available.`,
};
type Strategy = keyof typeof QUESTIONS;

/** A failure in words for the report. The message of any other error is never shown. */
class Trouble extends Error {}
const STOPPED = "It was stopped before it was done.";

/** Runs a step until it is done, late or stopped. Its signal tells it that nobody waits any more. */
async function bounded<T>(
  work: (signal: AbortSignal) => Promise<T>,
  limit: number,
  stop: AbortSignal,
): Promise<T> {
  if (stop.aborted) throw new Trouble(STOPPED);
  const over = new AbortController();
  const ended = Promise.withResolvers<never>();
  over.signal.addEventListener("abort", () => ended.reject(over.signal.reason), { once: true });
  const timer = setTimeout(() => over.abort(new Trouble("It took too long.")), limit);
  const stopped = () => over.abort(new Trouble(STOPPED));
  stop.addEventListener("abort", stopped, { once: true });
  try {
    return await Promise.race([work(over.signal), ended.promise]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", stopped);
    over.abort();
  }
}

/** Zorro logs to the console, where an error could quote an address. Keys from secrets.env do not stay loaded. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const { log, warn, error } = console;
  const environment = { ...process.env };
  const silent = () => {};
  Object.assign(console, { log: silent, warn: silent, error: silent });
  // The web client is not needed here.
  process.env.ZORRO_API_ONLY = "1";
  try {
    return await work();
  } finally {
    Object.assign(console, { log, warn, error });
    for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
  }
}

const synthetic = (chosen: Pick<Config, "model" | "thinking" | "providers">): Config => ({
  owner: "Testowner",
  timezone: "UTC",
  port: 7800,
  ...chosen,
  plugins: { chat: {} },
});

const OFFLINE = { provider: "offline", id: "none" };
const offlineConfig = () =>
  synthetic({ model: `${OFFLINE.provider}/${OFFLINE.id}`, thinking: "off", providers: {} });

/** In place of a model. It has no address, and answers the same to everything. */
function standIn(): Models {
  const faux = fauxProvider({ provider: OFFLINE.provider, models: [{ id: OFFLINE.id }] });
  const reply: FauxResponseFactory = async (context, options, _state, model) => {
    faux.appendResponses([reply]);
    // A real provider hands over the body it is about to send. This one has none, so it hands over all it was given.
    await options?.onPayload?.(context, model);
    return fauxAssistantMessage("Noted.");
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

/** This machine or a private network, as far as the address tells. Names are not looked up. */
function isLocal(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIPv4(name)) return local.check(name);
  if (isIPv6(name)) return /^(?:::1$|f[cd]|fe[89ab])/.test(name);
  return !name.includes(".") || /\.(?:local|localhost|lan|internal|home\.arpa)$/.test(name);
}

/** The owner's model and its server, in a configuration that has nothing else of theirs. */
function modelConfig(home: string): Config {
  // loadConfig would write a missing one.
  if (!statSync(join(home, "config.yaml"), { throwIfNoEntry: false })?.isFile())
    throw new Trouble("There is no config.yaml in this home. It was not created.");
  let config: Config;
  try {
    config = loadConfig(home).config;
  } catch {
    throw new Trouble("config.yaml or secrets.env cannot be used. Run node scripts/doctor.ts to see why.");
  }
  const { model, thinking } =
    config.plugins.preferences === false
      ? config
      : settle(readPreferences(home).saved, config, choicesOf(buildModels(config), config));
  if (typeof modelServer({ ...config, model }) === "string")
    throw new Trouble("The model has no usable server or key. Run node scripts/doctor.ts --check-model.");
  const id = model.slice(0, model.indexOf("/"));
  const provider = config.providers[id]!;
  if (!isLocal(new URL(provider.baseUrl).hostname))
    throw new Trouble("The model is not on a local server, so it was not asked.");
  return synthetic({ model, thinking, providers: { [id]: provider } });
}

const CAUSES: readonly RunFailureReason[] = [
  "model_error",
  "no_model",
  "aborted",
  "reset",
  "faulted",
  "orphaned",
  "interrupted",
  "restart_limit",
  "nothing_to_answer",
  "turn_limit",
];
/** How far one question came. `calls` has the name of each tool that was started. */
type Run = {
  strategy: Strategy;
  state: SendStatus["state"] | "sending";
  cause: RunFailureReason | "none" | "other";
  calls: string[];
};
/** What the model was sent and what the tools returned for the last question, in the order it happened. */
type Seen = {
  tools: number;
  events: { from: "request" | "tool"; text: string }[];
  /** The last question of the current step. */
  run: Run | undefined;
};

/** The chat plugin's own tools. Any other name is not for the report. */
const NAMED = ["chat_search", "chat_read", "chat_list"];

/** How the last question went, for the report on a failed step: fixed words and counts, nothing that was said. */
function outcome({ run, events }: Seen): string {
  if (!run) return "";
  const names = run.calls.map((name) => (NAMED.includes(name) ? name : "other"));
  const calls = [...new Set(names)].map((name) => `${name} ${names.filter((each) => each === name).length}`);
  const requests = events.filter(({ from }) => from === "request").length;
  return ` Last question: strategy=${run.strategy}, state=${run.state}, cause=${run.cause}, requests=${requests}, tool calls: ${calls.join(", ") || "none"}.`;
}

/** The same plugin with the same tools, and a record of what goes through them. */
const watched =
  (plugin: Plugin, seen: Seen): Plugin =>
  async (zorro, options) => {
    const made = await plugin(zorro, options);
    const tools = (made.extension?.tools ?? []).map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        seen.run?.calls.push(tool.name);
        const result = await tool.execute(...args);
        seen.events.push({ from: "tool", text: JSON.stringify(result) });
        return result;
      }) as typeof tool.execute,
    }));
    seen.tools = tools.length;
    const requests = hook(GenerationTask, {
      // The body as it is sent, so nothing that is added to the prompt on the way can be missed.
      beforeProviderRequest: ({ payload }) => {
        seen.events.push({ from: "request", text: JSON.stringify(payload) });
        return undefined;
      },
    });
    const hooks = [...(made.extension?.hooks ?? []), requests];
    return { ...made, extension: { ...made.extension, tools, hooks } };
  };

/** Zorro on the temporary home, at most one at a time. */
function createSessions(config: Config, models: Models, home: string, plugin: Plugin) {
  let current: Promise<App> | undefined;
  const open = (signal: AbortSignal): Promise<App> => {
    // An abandoned step must not open what is being cleaned up.
    signal.throwIfAborted();
    current = openZorro({ config, home, models, persona: "You are a test.", plugins: { chat: plugin } });
    return current;
  };
  const close = async (): Promise<void> => {
    // One that failed to open has cleaned up after itself.
    const app = await current?.catch(() => undefined);
    await app?.close();
    current = undefined;
  };
  const restart = async (signal: AbortSignal): Promise<App> => {
    await close();
    return open(signal);
  };
  return { open, close, restart };
}

const request = async (app: App, path: string, body?: object): Promise<Response> =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
async function call<T>(app: App, path: string, body?: object): Promise<T> {
  const response = await request(app, path, body);
  if (!response.ok) throw new Trouble(`The chat refused a request (HTTP ${response.status}).`);
  return (await response.json()) as T;
}

const create = async (app: App, title: string) => (await call<{ id: string }>(app, "/threads", { title })).id;
const messages = async (app: App, thread: string) =>
  (await call<{ messages: ChatItem[] }>(app, `/history?thread=${thread}&limit=200`)).messages;
const search = async (app: App, { name }: Fact) =>
  (await call<{ results: { thread: string }[] }>(app, `/search?q=${name}`)).results;
async function messageOf(app: App, thread: string, fact: Fact): Promise<string> {
  const found = (await messages(app, thread)).find(({ text }) => has(text, fact));
  if (!found) throw new Trouble("A message is not shown in its chat.");
  return found.id;
}
const change = async (app: App, thread: string, fact: Fact, action: "delete" | "hide") =>
  call(app, "/messages/context", { thread, id: await messageOf(app, thread, fact), action });

async function conversationOf({ zorro }: App, thread: string): Promise<Conversation> {
  if (thread === "main") return zorro.main;
  const found = await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx);
  if (!found) throw new Trouble("A chat is missing.");
  return found;
}

/** Everything that is stored in a chat, also what neither the owner nor the model gets to see. */
async function stored(app: App, thread: string): Promise<string> {
  const conversation = await conversationOf(app, thread);
  const found: string[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "ascending" }, 200, cursor, app.zorro.ctx);
    found.push(...page.items.map((entry) => JSON.stringify(entry)));
    cursor = page.next;
  } while (cursor);
  return found.join("\n");
}

/** What the model would be given of a chat with the next message. */
const contextOf = async (app: App, thread: string) =>
  JSON.stringify((await (await conversationOf(app, thread)).context(app.zorro.ctx)).messages);

/** Fails unless a fact is in its own chat, and in none of the others in any form. */
async function apart(app: App, chats: Chats, topic: Topic): Promise<void> {
  for (const place of PLACES) {
    const thread = chats[place];
    const views = [
      await stored(app, thread),
      JSON.stringify(await messages(app, thread)),
      await contextOf(app, thread),
    ];
    const own = place === topic.source;
    if (views.some((view) => has(view, topic) !== own))
      throw new Trouble(own ? "A chat lacks what was said in it." : "A chat holds a copy of another.");
  }
  const results = await search(app, topic);
  if (results.length !== 1 || results[0]!.thread !== chats[topic.source])
    throw new Trouble("The search does not find a message in its own chat only.");
}

/** Puts a new fact in a chat as the owner's message, without an answer to it. */
async function write(app: App, thread: string, fact: Fact): Promise<void> {
  const { message, ctx } = app.zorro;
  const text = statement(fact);
  const { kind, data } = message(text, "owner").entry!;
  const entry = { kind, data, model: [{ role: "user" as const, content: text, timestamp: Date.now() }] };
  const conversation = await conversationOf(app, thread);
  await (await conversation.submit({ type: "write", entry }, ctx)).wait(ctx);
}

/** The same in one of the three chats, where it then has to be, and nowhere else. */
async function tell(app: App, chats: Chats, topic: Topic): Promise<void> {
  await write(app, chats[topic.source], topic);
  await apart(app, chats, topic);
}

/** Why Pi ended the work on a question without an answer. The chat only tells that it did. */
async function causeOf(app: App, thread: string, id: string): Promise<Run["cause"]> {
  const conversation = await conversationOf(app, thread);
  const { harness, ctx } = app.zorro;
  const record = await harness.commit((tx) => tx.submissionByRequest(conversation.id, id), ctx);
  // The detail beside it can quote the server, so it is not even looked at.
  return CAUSES.find((known) => known === record?.reason) ?? "other";
}

/** Asks for a fact in a chat, as the owner does, and returns the answer once the work on it has ended. */
async function ask(
  app: App,
  seen: Seen,
  thread: string,
  topic: Fact,
  signal: AbortSignal,
  strategy: Strategy,
): Promise<string> {
  const run: Run = { strategy, state: "sending", cause: "none", calls: [] };
  seen.events.length = 0;
  seen.run = run;
  const id = `check-chats-${topic.boat}`;
  await call(app, "/send", { thread, id, text: QUESTIONS[strategy](topic) });
  for (;;) {
    const { finished, state, answer } = await call<SendStatus>(app, `/send/status?thread=${thread}&id=${id}`);
    run.state = state;
    if (finished) {
      if (state !== "done") {
        run.cause = await causeOf(app, thread, id);
        throw new Trouble(
          run.cause === "turn_limit"
            ? "The model kept calling tools up to the limit for one question, and came to no answer."
            : "The model could not be reached, refused, or came to no answer. Run node scripts/doctor.ts --smoke-model.",
        );
      }
      // Nothing can be deleted from a chat while work in it goes on.
      await (await conversationOf(app, thread)).waitForIdle(app.zorro.ctx);
      return (await messages(app, thread)).find((message) => message.id === answer)?.text ?? "";
    }
    await wait(POLL, undefined, { signal });
  }
}

const NOT_LOOKED = "The model answered without calling a tool of the chat plugin.";
const lookedUp = ({ events }: Seen) => events.some(({ from }) => from === "tool");

/** Fails unless the answer has the fact, and a tool was the first to bring it into the chat that asked. */
async function finds(app: App, seen: Seen, thread: string, topic: Fact, signal: AbortSignal): Promise<void> {
  const answer = await ask(app, seen, thread, topic, signal, "elsewhere");
  const first = seen.events.find(({ text }) => has(text, topic));
  if (first?.from === "request")
    throw new Trouble("Words from another chat were in the prompt before a tool had returned them.");
  if (!lookedUp(seen)) throw new Trouble(NOT_LOOKED);
  if (!first) throw new Trouble("A tool was called, but it did not return what the other chat holds.");
  if (!has(answer, topic)) throw new Trouble("A tool returned the words, but the answer does not have them.");
}

/** Fails when a deleted fact shows up in a prompt, a tool's result or the answer. */
async function misses(app: App, seen: Seen, thread: string, topic: Fact, signal: AbortSignal): Promise<void> {
  const answer = await ask(app, seen, thread, topic, signal, "deleted");
  if (has(answer, topic) || seen.events.some(({ text }) => has(text, topic)))
    throw new Trouble("Something that was deleted still reaches another chat.");
  if (!lookedUp(seen)) throw new Trouble(NOT_LOOKED);
}

/** Deletes a message of the first side chat, and the second side chat as a whole. */
async function remove(app: App, chats: Chats, message: Topic): Promise<void> {
  await change(app, chats.first, message, "delete");
  await call(app, "/threads/update", { id: chats.second, deleted: true });
}

const STILL_THERE = "Something that was deleted is still shown, found or given to the model.";

/** Fails while something that was deleted can still be seen by the owner or the model. */
async function hidden(app: App, chats: Chats, lost: Topic[]): Promise<void> {
  const { threads } = await call<{ threads: ThreadView[] }>(app, "/threads");
  const closed = await request(app, `/history?thread=${chats.second}`);
  if (closed.status !== 404 || threads.some(({ id }) => id === chats.second))
    throw new Trouble("A deleted chat can still be opened.");
  const views = [JSON.stringify(threads)];
  for (const thread of [chats.main, chats.first])
    views.push(JSON.stringify(await messages(app, thread)), await contextOf(app, thread));
  for (const topic of lost)
    if (views.some((view) => has(view, topic)) || (await search(app, topic)).length)
      throw new Trouble(STILL_THERE);
}

/** A new chat with these facts in it, one message each. */
async function chatWith(app: App, facts: Fact[]): Promise<string> {
  const thread = await create(app, "Source chat");
  for (const fact of facts) await write(app, thread, fact);
  return thread;
}

/** Does what "Continue in side chat" does on the message with this fact. Returns the side chat. */
async function continueFrom(app: App, thread: string, fact: Fact): Promise<string> {
  const source = { thread, message: await messageOf(app, thread, fact) };
  const { id } = await call<{ id: string }>(app, "/threads", { source, requestId: randomUUID() });
  if (has(await stored(app, id), fact))
    throw new Trouble("A side chat holds a copy of the message it continues from.");
  return id;
}

/** Fails unless the first request of the last question came with each fact of `given`, and none of `withheld`. */
function opened({ events: [first] }: Seen, given: Fact[], withheld: Fact[]): void {
  if (first?.from !== "request") throw new Trouble("The first question in a side chat led to no request.");
  if (!given.every((fact) => has(first.text, fact)))
    throw new Trouble("A first question came without the message it continues from, or the one before it.");
  if (withheld.some((fact) => has(first.text, fact)))
    throw new Trouble("A first question came with a later, hidden, deleted or unrelated message.");
}

async function examine(options: ChatsCheckOptions): Promise<ChatsReport> {
  const { home: ownersHome, askTimeout = ASK_TIMEOUT, stepTimeout = STEP_TIMEOUT, plugin = chat } = options;
  const { signal: stop = new AbortController().signal } = options;
  const asking = ownersHome !== undefined;
  const passed = new Set<Step>();
  const skipped = new Map<Step, string>(
    asking ? [] : (["config", "across", "fresh", "gone", "beyond"] as const).map((id) => [id, NEEDS_MODEL]),
  );
  const seen: Seen = { tools: 0, events: [], run: undefined };
  const step = async <T>(id: Step, work: (signal: AbortSignal) => Promise<T>, limit = stepTimeout) => {
    seen.run = undefined;
    const result = await bounded(work, limit, stop);
    if (!skipped.has(id)) passed.add(id);
    return result;
  };
  const boats = [...BOATS];
  const fact = (): Fact => ({ boat: boats.shift()!, name: madeUpName() });
  const topic = (source: Place): Topic => ({ ...fact(), source });

  let failure = "";
  let home: string | undefined;
  let close: (() => Promise<void>) | undefined;
  try {
    const config = asking ? await step("config", async () => modelConfig(ownersHome)) : offlineConfig();
    home = await mkdtemp(join(tmpdir(), "zorro-check-chats-"));
    const models = asking ? buildModels(config) : standIn();
    const sessions = createSessions(config, models, home, watched(plugin, seen));
    close = sessions.close;

    const { app, chats } = await step("isolate", async (signal) => {
      const app = await sessions.open(signal);
      // Side chats take this over from the main one.
      await app.zorro.main.configure({ maxTurns: MAX_TURNS }, app.zorro.ctx);
      const chats: Chats = {
        main: "main",
        first: await create(app, "First side chat"),
        second: await create(app, "Second side chat"),
      };
      for (const place of PLACES) await tell(app, chats, topic(place));
      return { app, chats };
    });

    await step("tools", async () => {
      if (seen.tools) return;
      const none = "The chat plugin registers no tools, so no chat can read another.";
      if (asking) throw new Trouble(none);
      skipped.set("tools", none);
    });

    /** Asks in one chat after the other. Each question has a limit of its own. */
    const askAll = <T>(id: Step, count: number, work: (signal: AbortSignal) => Promise<T>) =>
      step(id, work, count * askTimeout + stepTimeout);
    if (asking)
      await askAll("across", PAIRS.length, async (signal) => {
        for (const { source, reader } of PAIRS) {
          // Told only now, so that no earlier look into this chat can have carried it elsewhere.
          const next = topic(source);
          await tell(app, chats, next);
          await bounded((each) => finds(app, seen, chats[reader], next, each), askTimeout, signal);
        }
      });

    const { again, kept, lost } = await step("forget", async (signal) => {
      const kept = [topic("main"), topic("first")];
      const lost = [topic("first"), topic("second")];
      for (const each of [...kept, ...lost]) await tell(app, chats, each);
      await remove(app, chats, lost[0]!);
      const again = await sessions.restart(signal);
      await hidden(again, chats, lost);
      for (const each of kept)
        if ((await search(again, each)).length !== 1)
          throw new Trouble("A message that was not deleted is gone after the restart.");
      return { again, kept, lost };
    });

    if (asking)
      for (const [id, topics, check] of [
        ["fresh", kept, finds],
        ["gone", lost, misses],
      ] as const)
        await askAll(id, topics.length, async (signal) => {
          for (const each of topics) {
            const thread = await create(again, "New chat");
            await bounded((one) => check(again, seen, thread, each, one), askTimeout, signal);
          }
        });

    const [earlier, concealed, selected, later] = [fact(), fact(), fact(), fact()];
    const given = [earlier, selected];
    const withheld = [concealed, later, ...kept];
    const { reopened, unused } = await askAll("branch", 2, async (signal) => {
      const thread = await chatWith(again, [earlier, concealed, selected, later]);
      await change(again, thread, concealed, "hide");
      // Each is asked only once, as an answer stays in its chat and would be there the next time.
      const now = await continueFrom(again, thread, selected);
      const afterwards = await continueFrom(again, thread, selected);
      const unused = await continueFrom(again, thread, selected);
      const recall = async (app: App, side: string, wanted: Fact, one: AbortSignal) => {
        const answer = await ask(app, seen, side, wanted, one, "given");
        opened(seen, given, withheld);
        if ([answer, ...seen.events.map(({ text }) => text)].some((text) => has(text, concealed)))
          throw new Trouble("A hidden message still reaches a side chat.");
        if (asking && !has(answer, wanted))
          throw new Trouble("A first question came with the words, but the answer does not have them.");
      };
      await bounded((one) => recall(again, now, selected, one), askTimeout, signal);
      const reopened = await sessions.restart(signal);
      await bounded((one) => recall(reopened, afterwards, earlier, one), askTimeout, signal);
      return { reopened, unused };
    });

    if (asking)
      await askAll("beyond", 1, async (signal) => {
        await bounded((one) => finds(reopened, seen, unused, later, one), askTimeout, signal);
        opened(seen, given, withheld);
      });

    await askAll("cut", 2, async (signal) => {
      // New facts, as the answers so far may repeat the others, and those answers were not deleted.
      const sources: { side: string; facts: [Fact, Fact]; deleted: Fact[] }[] = [];
      for (const whole of [false, true]) {
        const facts: [Fact, Fact] = [fact(), fact()];
        const thread = await chatWith(reopened, facts);
        const side = await continueFrom(reopened, thread, facts[1]);
        sources.push({ side, facts, deleted: whole ? facts : [facts[1]] });
        if (whole) await call(reopened, "/threads/update", { id: thread, deleted: true });
        else await change(reopened, thread, facts[1], "delete");
      }
      const last = await sessions.restart(signal);
      for (const { side, facts, deleted } of sources) {
        // The stand-in calls no tool, so there it is the request alone that counts.
        const check = (one: AbortSignal): Promise<unknown> =>
          asking ? misses(last, seen, side, facts[1], one) : ask(last, seen, side, facts[1], one, "deleted");
        await bounded(check, askTimeout, signal);
        opened(seen, [], facts);
        // The model is asked to search only once, so what it could still have found is looked up here.
        for (const each of deleted) if ((await search(last, each)).length) throw new Trouble(STILL_THERE);
      }
    });
  } catch (error) {
    failure = (error instanceof Trouble ? error.message : `It broke off (${cause(error)}).`) + outcome(seen);
  }

  const order = Object.keys(STEPS) as Step[];
  const broken = order.find((id) => !passed.has(id) && !skipped.has(id));
  const checks = order.map((id): Check => {
    if (passed.has(id)) return { id, state: "ok", detail: STEPS[id] };
    if (id === broken) return { id, state: "fail", detail: failure };
    return { id, state: "skip", detail: skipped.get(id) ?? "Not reached." };
  });
  checks.push(await cleanUp(home, close, stepTimeout));
  return {
    format: "zorro-chats-check",
    version: 1,
    generatedAt: new Date().toISOString(),
    mode: asking ? "model" : "offline",
    state: checks.some(({ state }) => state === "fail") ? "fail" : "ok",
    checks,
  };
}

async function cleanUp(
  home: string | undefined,
  close: (() => Promise<void>) | undefined,
  limit: number,
): Promise<Check> {
  const id = "cleanup";
  if (!home) return { id, state: "skip", detail: "Nothing was created." };
  const problems: string[] = [];
  if (close) await within(close(), limit).catch(() => problems.push("The test did not stop cleanly."));
  await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() =>
    problems.push(
      "Its temporary home could not be deleted. It is a zorro-check-chats folder with made-up words only.",
    ),
  );
  return problems.length
    ? { id, state: "fail", detail: problems.join(" ") }
    : { id, state: "ok", detail: "The test was stopped, and its temporary home is deleted." };
}

/** Asks the model only when `home` is given. Settles with a report also when a step fails. */
export const checkChats = (options: ChatsCheckOptions = {}): Promise<ChatsReport> =>
  quietly(() => examine(options));

/** The same report for people. */
export function render({ mode, state, checks }: ChatsReport): string {
  const width = Math.max(...checks.map(({ id }) => id.length));
  const lines = checks.map(
    ({ id, state: each, detail }) => `${each.toUpperCase().padEnd(4)}  ${id.padEnd(width)}  ${detail}`,
  );
  const passed =
    mode === "model"
      ? "Chats stay apart and can read each other with this model."
      : "Chats stay apart. Whether they can read each other takes --check-model to find out.";
  return [...lines, "", state === "ok" ? passed : "The chats did not pass."].join("\n");
}

const USAGE = `Usage: node scripts/check-chats.ts [--check-model [--home FOLDER]] [--json]

  --check-model   Also let the configured model, which has to be on a local server, answer from other chats
  --home FOLDER   Zorro Home with the configuration to use. It is only read. Default: ZORRO_HOME, or ~/.zorro
  --json          Print the report as JSON

Exit codes: 0 no step has failed, 1 a step has failed, 2 wrong usage or the check itself failed`;

function readArguments() {
  try {
    return parseArgs({
      options: {
        "check-model": { type: "boolean" },
        home: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch {
    return undefined;
  }
}

await runAsProgram(import.meta.url, async () => {
  const values = readArguments();
  if (values?.help) {
    console.log(USAGE);
    return;
  }
  const asking = values?.["check-model"] === true;
  if (!values || values.home === "" || (values.home !== undefined && !asking)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  // These stay until the exit, so that a second signal does not cut the cleanup short.
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
  // Not left to the event loop: an abandoned request can keep that busy.
  const finish = (stream: NodeJS.WriteStream, text: string, code: number) =>
    stream.write(`${text}\n`, () => process.exit(code));
  try {
    const report = await checkChats({
      ...(asking ? { home: resolve(values.home ?? defaultHome()) } : {}),
      signal: stop.signal,
    });
    const text = values.json ? JSON.stringify(report, null, 2) : render(report);
    finish(process.stdout, text, report.state === "ok" ? 0 : 1);
  } catch (error) {
    finish(process.stderr, `The check could not finish (${cause(error)}).`, 2);
  }
});
