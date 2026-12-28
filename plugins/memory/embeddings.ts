/**
 * Optional embeddings from a model on this computer, for memory search. Off unless the owner turns them on.
 *
 * encode.py runs in one child process, which is started when it is first needed, kept for later calls and ended when
 * idle. It gets texts on its standard input and answers with vectors, one line of JSON each. It reads the weights from a
 * folder that is already here. Nothing is downloaded, and without them the caller searches by words alone.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** The length of a vector of BAAI/bge-small-en-v1.5. */
const DIMENSIONS = 384;
const REPOSITORY = "models--BAAI--bge-small-en-v1.5";
/** The tokenizer and the weights. Only safetensors: the older format can run code when it is loaded. */
const MODEL_FILES = ["tokenizer.json", "model.safetensors"];

/** Texts in one request. The model reads only the first 512 tokens of a text, so the rest need not be sent. */
const BATCH = 32;
const MAX_CHARS = 8_000;
const MAX_TEXTS = 2_048;
const MAX_WAITING = 64;
/** A full batch takes about 150 kB. */
const MAX_ANSWER = 1024 * 1024;
/** After this many failures in a row, embeddings stay off until the next start of Zorro. */
const MAX_FAILURES = 3;
const MAX_SECONDS = 3_600;

const SCRIPT = fileURLToPath(new URL("./encode.py", import.meta.url));

/** What the child gets from Zorro's environment. The rest stays out, because it holds the keys of every connector. */
const INHERITED =
  /^(PATH|HOME|TMPDIR|LANG|LC_\w+|XDG_(CACHE|DATA)_HOME|UV_(CACHE_DIR|PYTHON|PYTHON_INSTALL_DIR))$/;
const OFFLINE = {
  HF_HUB_OFFLINE: "1",
  HF_HUB_DISABLE_TELEMETRY: "1",
  TRANSFORMERS_OFFLINE: "1",
  UV_OFFLINE: "1",
  UV_PYTHON_DOWNLOADS: "never",
  // CPU only.
  CUDA_VISIBLE_DEVICES: "",
  TOKENIZERS_PARALLELISM: "false",
};

/** What encode.py says when it cannot start. Trying again would not help. */
const SETUP: Record<string, string> = {
  packages: "need the Python packages torch and transformers",
  model: "could not load the model",
};

interface Launch {
  file: string;
  args: string[];
}

/** All in milliseconds. */
interface Timing {
  start: number;
  answer: number;
  idle: number;
}

/** A failure with a message that quotes no text, path or output, so that it can be logged. */
class Failure extends Error {}

const mapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a path is a program that this user can run and that not everybody can change. */
function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    const info = statSync(path);
    return info.isFile() && (info.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

/** The folder in the Hugging Face cache that the model was downloaded to. */
function cachedModel(): string {
  const { HF_HUB_CACHE, HF_HOME, XDG_CACHE_HOME } = process.env;
  const home = HF_HOME || join(XDG_CACHE_HOME || join(homedir(), ".cache"), "huggingface");
  const folder = join(HF_HUB_CACHE || join(home, "hub"), REPOSITORY);
  let revision = "";
  try {
    revision = readFileSync(join(folder, "refs", "main"), "utf8").trim();
  } catch {
    // Not downloaded.
  }
  if (!/^[0-9a-f]{40}$/.test(revision))
    throw new Failure("need BAAI/bge-small-en-v1.5 in the Hugging Face cache");
  return join(folder, "snapshots", revision);
}

function findModel(given: unknown): string {
  if (given !== undefined && (typeof given !== "string" || !isAbsolute(given)))
    throw new Failure("need an absolute path as `model`");
  const folder = given ?? cachedModel();
  try {
    const config: unknown = JSON.parse(readFileSync(join(folder, "config.json"), "utf8"));
    const fits = mapping(config) && config.model_type === "bert" && config.hidden_size === DIMENSIONS;
    if (fits && MODEL_FILES.every((name) => statSync(join(folder, name)).isFile())) return folder;
  } catch {
    // Incomplete, or not a model.
  }
  throw new Failure("need a complete copy of BAAI/bge-small-en-v1.5 with model.safetensors");
}

/** The owner's Python, or else one that uv puts together from packages it already has. */
function findProgram(given: unknown, model: string): Launch {
  // -I keeps out the packages and settings of the current folder, the user and the environment.
  const args = ["-I", "-B", SCRIPT, model];
  if (given !== undefined) {
    if (typeof given !== "string" || !isAbsolute(given) || !runnable(given))
      throw new Failure("need the absolute path of a Python program as `python`");
    return { file: given, args };
  }
  const folders = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const uvx = folders.map((folder) => join(folder, "uvx")).find(runnable);
  if (!uvx) throw new Failure("need `python` in the settings, or uvx");
  return {
    file: uvx,
    args: ["--offline", "--no-config", "--with", "sentence-transformers", "python", ...args],
  };
}

function milliseconds(settings: Record<string, unknown>, name: string, otherwise: number): number {
  const value = settings[name] ?? otherwise;
  if (typeof value !== "number" || !(value > 0 && value <= MAX_SECONDS))
    throw new Failure(`need a number of seconds up to ${MAX_SECONDS} as \`${name}\``);
  return value * 1_000;
}

/** One run of encode.py. It answers one request at a time and is of no use after its first failure. */
class Worker {
  failure: Failure | undefined;
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly closed = Promise.withResolvers<void>();
  private pending: PromiseWithResolvers<Record<string, unknown>> | undefined;
  private buffer = "";

  constructor({ file, args }: Launch) {
    const inherited = Object.entries(process.env).filter(([name]) => INHERITED.test(name));
    this.child = spawn(file, args, {
      cwd: "/",
      env: { ...Object.fromEntries(inherited), ...OFFLINE },
      // Errors of the libraries can quote texts and paths, so nobody gets to see them.
      stdio: ["pipe", "pipe", "ignore"],
      // A process group of its own, so that the Python behind uvx can be ended with it.
      detached: true,
    });
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.fail(`could not start (${error.code ?? "error"})`);
      if (!this.child.pid) this.closed.resolve();
    });
    this.child.on("exit", () => this.kill());
    // Not at "exit", when the last answer may still be on its way.
    this.child.on("close", (code, signal) => {
      this.fail(`stopped (${code ?? signal})`);
      this.closed.resolve();
    });
    // A child that has gone is reported by "close".
    this.child.stdin.on("error", () => {});
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.read(chunk));
  }

  /** Waits for the next answer. */
  async receive(patience: number): Promise<Record<string, unknown>> {
    if (this.failure) throw this.failure;
    this.pending = Promise.withResolvers();
    const timer = setTimeout(() => this.fail("did not answer in time"), patience);
    try {
      return await this.pending.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  ask(request: Record<string, unknown>, patience: number): Promise<Record<string, unknown>> {
    if (!this.failure) this.child.stdin.write(`${JSON.stringify(request)}\n`);
    return this.receive(patience);
  }

  /** Ends the child. The first reason is the one that counts. */
  fail(message: string): Failure {
    if (this.failure) return this.failure;
    this.failure = new Failure(message);
    this.buffer = "";
    this.pending?.reject(this.failure);
    this.pending = undefined;
    this.kill();
    return this.failure;
  }

  /** Ends the child and waits until it has gone. */
  async stop(): Promise<void> {
    this.fail("was stopped");
    // A process that left the group could hold the pipe open.
    const grace = setTimeout(() => {
      this.child.stdout.destroy();
      this.closed.resolve();
    }, 2_000);
    await this.closed.promise;
    clearTimeout(grace);
  }

  private read(chunk: string): void {
    if (this.failure) return;
    this.buffer += chunk;
    const end = this.buffer.indexOf("\n");
    if (end < 0 && this.buffer.length <= MAX_ANSWER) return;
    let answer: unknown;
    try {
      // Only one answer is ever due, so nothing may follow it.
      if (end === this.buffer.length - 1 && end <= MAX_ANSWER) answer = JSON.parse(this.buffer);
    } catch {
      // Not JSON.
    }
    if (!this.pending || !mapping(answer)) {
      this.fail("gave an unexpected answer");
      return;
    }
    this.buffer = "";
    this.pending.resolve(answer);
    this.pending = undefined;
  }

  /** It has nothing to save, so it is not asked first. */
  private kill(): void {
    try {
      if (this.child.pid) process.kill(-this.child.pid, "SIGKILL");
    } catch {
      // The whole group has ended.
    }
  }
}

const isVector = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === DIMENSIONS && value.every(Number.isFinite);

/** Takes calls one after another and keeps a worker for them. */
class Encoder {
  private readonly launch: Launch;
  private readonly timing: Timing;
  private readonly log: (message: string) => void;
  private worker: Worker | undefined;
  private queue: Promise<void> = Promise.resolve();
  private idle: NodeJS.Timeout | undefined;
  private waiting = 0;
  private requests = 0;
  private failures = 0;
  /** Why no more calls are taken. */
  private over: string | undefined;

  constructor(launch: Launch, timing: Timing, log: (message: string) => void) {
    this.launch = launch;
    this.timing = timing;
    this.log = log;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string"))
      throw new TypeError("Expected a list of texts");
    if (texts.length > MAX_TEXTS) throw new RangeError(`Expected at most ${MAX_TEXTS} texts`);
    if (this.over) throw new Error(this.over);
    if (this.waiting >= MAX_WAITING) throw new Error("Local embeddings are busy");
    this.waiting++;
    // The cut can split a character in two.
    const cut = texts.map((text) => text.slice(0, MAX_CHARS).toWellFormed());
    const result = this.queue.then(() => this.encode(cut));
    this.queue = result.then(
      () => {},
      () => {},
    );
    try {
      return await result;
    } finally {
      this.waiting--;
    }
  }

  /** Cancels what is running and waiting, and ends the child. */
  async close(): Promise<void> {
    this.over = "Local embeddings are closed";
    clearTimeout(this.idle);
    this.worker?.fail("were closed");
    await this.queue;
    await this.rest();
  }

  private async encode(texts: string[]): Promise<number[][]> {
    clearTimeout(this.idle);
    const vectors: number[][] = [];
    try {
      for (let start = 0; start < texts.length; start += BATCH)
        vectors.push(...(await this.batch(texts.slice(start, start + BATCH))));
      return vectors;
    } finally {
      if (this.worker && !this.over)
        this.idle = setTimeout(() => {
          this.queue = this.queue.then(() => this.rest());
        }, this.timing.idle).unref();
    }
  }

  private async batch(texts: string[]): Promise<number[][]> {
    if (this.over) throw new Error(this.over);
    try {
      const worker = await this.ready();
      const id = ++this.requests;
      const { id: answered, vectors } = await worker.ask({ id, texts }, this.timing.answer);
      if (
        answered !== id ||
        !Array.isArray(vectors) ||
        vectors.length !== texts.length ||
        !vectors.every(isVector)
      )
        throw worker.fail("could not encode a request");
      this.failures = 0;
      return vectors;
    } catch (error) {
      await this.rest();
      throw this.failed(error);
    }
  }

  private async ready(): Promise<Worker> {
    // One that failed while nobody was waiting is replaced.
    if (this.worker && !this.worker.failure) return this.worker;
    const worker = new Worker(this.launch);
    this.worker = worker;
    const { ready, error } = await worker.receive(this.timing.start);
    const setup = typeof error === "string" ? SETUP[error] : undefined;
    if (setup) this.failures = MAX_FAILURES;
    if (ready !== DIMENSIONS) throw worker.fail(setup ?? "gave an unexpected answer");
    return worker;
  }

  /** Ends the child until it is needed again. */
  private async rest(): Promise<void> {
    const { worker } = this;
    this.worker = undefined;
    await worker?.stop();
  }

  private failed(error: unknown): Error {
    if (this.over) return new Error(this.over);
    const message = `Local embeddings ${error instanceof Failure ? error.message : "failed"}`;
    if (++this.failures >= MAX_FAILURES) {
      this.over = "Local embeddings are off after a failure";
      this.log(`${message}. They stay off until Zorro starts again. See deploy/embeddings.md`);
    } else this.log(message);
    return new Error(message);
  }
}

/**
 * Reads `embeddings` in the options of the memory plugin: `true`, or settings with `enabled: true`. Without `embed`
 * there are no embeddings. A call of `embed` can also fail, and then the caller has to do without them.
 */
export function createEmbeddings(
  options: Record<string, unknown>,
  log: (message: string) => void,
): { embed?: (texts: string[]) => Promise<number[][]>; close: () => Promise<void> } {
  const off = { close: async () => {} };
  const given = options.embeddings;
  const settings = given === true ? {} : given;
  if (!mapping(settings) || (given !== true && settings.enabled !== true)) return off;
  try {
    const timing = {
      start: milliseconds(settings, "startSeconds", 90),
      answer: milliseconds(settings, "answerSeconds", 30),
      idle: milliseconds(settings, "idleSeconds", 600),
    };
    const launch = findProgram(settings.python, findModel(settings.model));
    const encoder = new Encoder(launch, timing, log);
    return { embed: (texts) => encoder.embed(texts), close: () => encoder.close() };
  } catch (error) {
    const reason = error instanceof Failure ? error.message : "could not be set up";
    log(`Local embeddings ${reason}. Memory works without them. See deploy/embeddings.md`);
    return off;
  }
}
