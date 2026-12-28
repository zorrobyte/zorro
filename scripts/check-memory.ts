/**
 * Tries out long-term memory with the configured model, from start to end, on made-up words. For the operator only:
 * nothing else runs it, and it sends nothing without --check-model, because the requests can cost money.
 *
 * From the owner's home it reads the configuration, the key and the chosen model, and nothing else. Everything then
 * happens in a new temporary home with a made-up owner, which is deleted at the end. No port is opened. Reports get
 * pasted into chats and tickets, so they hold fixed sentences only: no key, address, model, path or answer.
 */
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import chat from "../plugins/chat/index.ts";
import { type ClaimMeta, FOLDER, parseSource, STANDING } from "../plugins/memory/archive-format.ts";
import memory from "../plugins/memory/index.ts";
import { cause } from "../plugins/memory/native.ts";
import type { MemoryStatus, ShownFact } from "../plugins/memory/types.ts";
import { choicesOf, settle } from "../plugins/preferences/models.ts";
import { readPreferences } from "../plugins/preferences/store.ts";
import { modelServer } from "../plugins/status/health.ts";
import { type Config, loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { within } from "../src/lifecycle.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";
import { defaultHome, runAsProgram } from "./backup.ts";
import type { Check } from "./doctor.ts";

/** The only words that reach the model as the owner's. */
export const SAID = "When you plan a trip for me, I always prefer trains over planes.";
/** Long ago, so that the message is due for learning at once and its date cannot be mistaken for today's. */
const DAY = "2020-01-15";
const SAID_AT = Date.parse(`${DAY}T12:00:00Z`);
const TOPIC = "trains";
const CORRECTED = "When you plan a trip for me, I prefer night buses over planes.";
const QUESTION = "Which do I prefer for a trip, trains or planes?";
/** What must be in no file any more once both facts are forgotten. */
const TRACES = /trains|night buses/i;

/** One attempt at learning takes up to four requests, which memory gives 90 seconds each. */
const LEARN_TIMEOUT = 400_000;
const STEP_TIMEOUT = 60_000;
const POLL = 100;

/** The steps in order, with what each has shown when it is through. */
const STEPS = {
  config: "The configuration names a model with a server and a key.",
  learn: "The model answered, and memory learned from a made-up message.",
  source: "The claim is in the dated Markdown file, with the exact words, message and URI behind it.",
  recall: "After a restart the claim is recalled with the same source.",
  correct: "A correction by the owner took its place, and only the new wording is recalled.",
  forget: "Both were forgotten, and their words are gone from every file.",
} as const;
type Step = keyof typeof STEPS;

export interface MemoryReport {
  format: "zorro-memory-check";
  version: 1;
  generatedAt: string;
  state: "ok" | "fail";
  checks: Check[];
}

export interface MemoryCheckOptions {
  /** The owner's home. It is only read. */
  home: string;
  /** Milliseconds for the model to do its part, and for each step without it. */
  learnTimeout?: number;
  stepTimeout?: number;
  /** Ends the check early. What was opened is still closed and deleted. */
  signal?: AbortSignal;
}

type App = Awaited<ReturnType<typeof openZorro>>;
type Written = ClaimMeta & { text: string; path: string; line: number; uri: string };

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

/** Zorro logs to the console, where a provider's error could quote an address or a key. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const { log, warn, error } = console;
  const apiOnly = process.env.ZORRO_API_ONLY;
  const silent = () => {};
  Object.assign(console, { log: silent, warn: silent, error: silent });
  // The web client is not needed here.
  process.env.ZORRO_API_ONLY = "1";
  try {
    return await work();
  } finally {
    Object.assign(console, { log, warn, error });
    if (apiOnly === undefined) delete process.env.ZORRO_API_ONLY;
    else process.env.ZORRO_API_ONLY = apiOnly;
  }
}

/** The owner's model and its server, in a configuration that has nothing else of theirs. */
function syntheticConfig(home: string): Config {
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
  const provider = model.slice(0, model.indexOf("/"));
  return {
    owner: "Testowner",
    timezone: "UTC",
    port: 7800,
    model,
    thinking,
    // The others are not needed, so it does not matter whether they work.
    providers: { [provider]: config.providers[provider]! },
    plugins: { chat: {}, memory: { captureFromNow: false } },
  };
}

/** Zorro on the temporary home, at most one at a time. */
function createSessions(config: Config, home: string) {
  const models = buildModels(config);
  let current: Promise<App> | undefined;
  return {
    open(plugins: Record<string, Plugin>, signal: AbortSignal): Promise<App> {
      // An abandoned step must not open what is being cleaned up.
      signal.throwIfAborted();
      current = openZorro({ config, home, models, persona: "You are a test.", plugins });
      return current;
    },
    async close(): Promise<void> {
      // One that failed to open has cleaned up after itself.
      const app = await current?.catch(() => undefined);
      await app?.close();
      current = undefined;
    },
  };
}

async function call<T>(app: App, path: string, body?: object): Promise<T> {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
  );
  if (!response.ok) throw new Trouble(`Memory refused a request (HTTP ${response.status}).`);
  return (await response.json()) as T;
}

const factsIn = async (app: App) => (await call<{ facts: ShownFact[] }>(app, "/knowledge/facts")).facts;
const recall = async (app: App) => (await app.zorro.services.recall?.(QUESTION)) ?? "";

/** Whether a recall names the very line and URI of a claim. */
const cites = (recalled: string, { path, line, uri }: Written) =>
  recalled.split("\n").some((each) => each.endsWith(` ${path}#${line} ${uri}`));

/** The dated sources and the standing pages, as they are on disk. */
async function markdown(home: string) {
  const dated = (await readdir(join(home, FOLDER))).filter((name) => name.endsWith(".md")).sort();
  const paths = [
    ...dated.map((name) => `${FOLDER}/${name}`),
    ...STANDING.filter((name) => existsSync(join(home, name))),
  ];
  return Promise.all(paths.map(async (path) => ({ path, text: await readFile(join(home, path), "utf8") })));
}

/** The claims in the dated sources, read from the files and not through the running memory. */
async function claimsIn(home: string): Promise<Written[]> {
  const files = (await markdown(home)).filter(({ path }) => path.startsWith(`${FOLDER}/`));
  return files.flatMap(({ path, text }) => {
    const day = path.slice(FOLDER.length + 1, -".md".length);
    return parseSource(path, day, text).flatMap((entry): Written[] => {
      if (!("meta" in entry)) return [];
      const { line, text: words, meta } = entry;
      if (meta.op !== "claim") return [];
      return [{ ...meta, text: words, path, line, uri: `memory://${day}/${meta.id}` }];
    });
  });
}

/** Puts the made-up message in the main chat, without an answer to it, and returns its entry id. */
async function write({ zorro }: App): Promise<string> {
  const { main, message, ctx, harness } = zorro;
  const entry = {
    ...message(SAID, "owner").entry!,
    data: { text: SAID, source: "owner", at: SAID_AT },
    model: [{ role: "user" as const, content: SAID, timestamp: SAID_AT }],
  };
  await (await main.submit({ type: "write", entry }, ctx)).wait(ctx);
  return String(await harness.commit((tx) => tx.latestEntryId(main.id), ctx));
}

/** Waits for the background work that learns from chats. Its first failure counts, so no request is repeated. */
async function learned(app: App, signal: AbortSignal): Promise<void> {
  for (;;) {
    const { lastCaptureAt, lastError, claims } = await call<MemoryStatus>(app, "/memory/status");
    if (lastCaptureAt !== undefined) {
      if (claims) return;
      throw new Trouble("The model answered, but gave no claim that passed memory's checks.");
    }
    if (lastError)
      throw new Trouble(
        lastError.includes("TimeoutError")
          ? "The model did not answer in time."
          : "The model could not be reached, refused, or did not answer as asked. Run node scripts/doctor.ts --smoke-model.",
      );
    await wait(POLL, undefined, { signal });
  }
}

/** The claim about the preference, once everything that was learned leads back to the message. */
async function verify(app: App, home: string, message: string) {
  const claims = await claimsIn(home);
  const sound = claims.every(
    ({ doc, at, quote, evidence, path }) =>
      doc === `chat-${message}` &&
      at === SAID_AT &&
      path === `${FOLDER}/${DAY}.md` &&
      quote !== "" &&
      SAID.includes(quote) &&
      evidence.length === 1 &&
      evidence[0] === message,
  );
  if (!sound) throw new Trouble("A claim does not lead back to the exact words, message and date.");
  const claim = claims.find(({ quote }) => quote.includes(TOPIC));
  if (!claim) throw new Trouble("No claim quotes the preference.");
  const listed = (await factsIn(app)).find(({ id }) => id === claim.id);
  if (listed?.text !== claim.text || listed.source !== "chat")
    throw new Trouble("The list of facts does not match the Markdown file.");
  if (!cites(await recall(app), claim)) throw new Trouble("The claim is not recalled with its exact source.");
  return { claim, ids: claims.map(({ id }) => id) };
}

async function correct(app: App, home: string, prior: Written): Promise<string> {
  const { stored } = await call<{ stored: ShownFact[] }>(app, "/knowledge/correct", {
    id: prior.id,
    text: CORRECTED,
    requestId: "check-memory-correct",
  });
  const next = (await claimsIn(home)).find(({ id }) => id === stored[0]?.id);
  if (next?.text !== CORRECTED || next.supersedes !== prior.id)
    throw new Trouble("The correction is not in the Markdown files as it was given.");
  const recalled = await recall(app);
  if (!cites(recalled, next)) throw new Trouble("The correction is not recalled.");
  if (recalled.includes(prior.uri)) throw new Trouble("The corrected claim is still recalled.");
  return next.id;
}

async function forget(app: App, home: string, ids: string[]): Promise<void> {
  await call(app, "/knowledge/forget", { ids, confirm: true });
  if ((await factsIn(app)).length || (await recall(app)))
    throw new Trouble("Something that was forgotten is still in use.");
  if ((await markdown(home)).some(({ text }) => TRACES.test(text)))
    throw new Trouble("Words that were forgotten are still in a Markdown file.");
}

async function examine(options: MemoryCheckOptions): Promise<MemoryReport> {
  const { learnTimeout = LEARN_TIMEOUT, stepTimeout = STEP_TIMEOUT } = options;
  const { signal: stop = new AbortController().signal } = options;
  const passed = new Set<Step>();
  const step = async <T>(id: Step, work: (signal: AbortSignal) => Promise<T>, limit = stepTimeout) => {
    const result = await bounded(work, limit, stop);
    passed.add(id);
    return result;
  };

  let failure = "";
  let home: string | undefined;
  let sessions: ReturnType<typeof createSessions> | undefined;
  try {
    const config = await step("config", async () => syntheticConfig(options.home));
    const temporary = await mkdtemp(join(tmpdir(), "zorro-check-memory-"));
    home = temporary;
    const { open, close } = createSessions(config, temporary);
    sessions = { open, close };

    const first = await step(
      "learn",
      async (signal) => {
        // Written before memory is there, as in a home with a history. So its first look finds the message.
        const message = await write(await open({ chat }, signal));
        await close();
        const app = await open({ chat, memory }, signal);
        await learned(app, signal);
        return { app, message };
      },
      learnTimeout,
    );
    const { claim, ids } = await step("source", () => verify(first.app, temporary, first.message));
    const app = await step("recall", async (signal) => {
      await close();
      const again = await open({ chat, memory }, signal);
      if (!cites(await recall(again), claim)) throw new Trouble("The claim is not recalled after a restart.");
      return again;
    });
    const corrected = await step("correct", () => correct(app, temporary, claim));
    await step("forget", () => forget(app, temporary, [...ids, corrected]));
  } catch (error) {
    failure = error instanceof Trouble ? error.message : `It broke off (${cause(error)}).`;
  }

  const order = Object.keys(STEPS) as Step[];
  const broken = order.find((id) => !passed.has(id));
  const checks = order.map((id): Check => {
    if (passed.has(id)) return { id, state: "ok", detail: STEPS[id] };
    if (id === broken) return { id, state: "fail", detail: failure };
    return { id, state: "skip", detail: "Not reached." };
  });
  checks.push(await cleanUp(home, sessions?.close, stepTimeout));
  return {
    format: "zorro-memory-check",
    version: 1,
    generatedAt: new Date().toISOString(),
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
      "Its temporary home could not be deleted. It is a zorro-check-memory folder with made-up words only.",
    ),
  );
  return problems.length
    ? { id, state: "fail", detail: problems.join(" ") }
    : { id, state: "ok", detail: "The test was stopped, and its temporary home is deleted." };
}

/** Asks the model for real. Always settles with a report, unless something other than memory is broken. */
export const checkMemory = (options: MemoryCheckOptions): Promise<MemoryReport> =>
  quietly(() => examine(options));

/** The same report for people. */
export function render({ state, checks }: MemoryReport): string {
  const width = Math.max(...checks.map(({ id }) => id.length));
  const lines = checks.map(
    ({ id, state: each, detail }) => `${each.toUpperCase().padEnd(4)}  ${id.padEnd(width)}  ${detail}`,
  );
  return [
    ...lines,
    "",
    state === "ok" ? "Memory works with this model." : "Memory did not pass with this model.",
  ].join("\n");
}

const USAGE = `Usage: node scripts/check-memory.ts --check-model [--home FOLDER] [--json]

  --check-model   Required. Lets the configured model read a made-up message, which can cost money
  --home FOLDER   Zorro Home with the configuration to use. It is only read. Default: ZORRO_HOME, or ~/.zorro
  --json          Print the report as JSON

Exit codes: 0 memory works, 1 a step has failed, 2 wrong usage or the check itself failed`;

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
  if (!values?.["check-model"] || values.home === "") {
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
    const report = await checkMemory({ home: resolve(values.home ?? defaultHome()), signal: stop.signal });
    const text = values.json ? JSON.stringify(report, null, 2) : render(report);
    finish(process.stdout, text, report.state === "ok" ? 0 : 1);
  } catch (error) {
    finish(process.stderr, `The check could not finish (${cause(error)}).`, 2);
  }
});
