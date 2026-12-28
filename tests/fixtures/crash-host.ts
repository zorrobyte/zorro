/**
 * The real API-only backend as a process that tests can kill and start again on the same home and port. The servers it
 * talks to are in the test's process, and hold every request until the test answers it. So a test knows exactly how far
 * the backend was when it died.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { ChatItem } from "../../src/history.ts";
import { serve } from "../../src/server.ts";

const ROOT = join(import.meta.dirname, "../..");

type Call = { body: string; respond(response: Response): void };
type PageEvent = { type: string; message?: ChatItem; messages?: ChatItem[]; busy?: boolean };
/** What one start of the backend gets besides its home: modules to load first, and variables for them. */
type StartOptions = { preload?: string[]; env?: Record<string, string> };

const portOf = (server: Server) => {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
};
const close = async (server: Server) => {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
};

/** A local server whose requests wait for the test. */
async function openInbox() {
  const calls: Call[] = [];
  const waiting: { pattern: RegExp; resolve(call: Call): void }[] = [];
  const server = await serve(0, async (request) => {
    const { promise, resolve: respond } = Promise.withResolvers<Response>();
    const call = { body: await request.text(), respond };
    const index = waiting.findIndex(({ pattern }) => pattern.test(call.body));
    if (index < 0) calls.push(call);
    else waiting.splice(index, 1)[0]!.resolve(call);
    return promise;
  });
  return {
    url: `http://127.0.0.1:${portOf(server)}`,
    /** The first request with this text that no one has taken yet, or the next one to come. */
    next(pattern: RegExp): Promise<Call> {
      const index = calls.findIndex(({ body }) => pattern.test(body));
      if (index >= 0) return Promise.resolve(calls.splice(index, 1)[0]!);
      const { promise, resolve } = Promise.withResolvers<Call>();
      waiting.push({ pattern, resolve });
      return promise;
    },
    /** Requests that came and that no test step asked for. */
    unexpected: () => calls.map(({ body }) => body),
    close: () => close(server),
  };
}

/** One chat-completions answer, as a stream with a single chunk. */
function completion(delta: object, reason: "stop" | "tool_calls") {
  const chunk = {
    id: "mock",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: reason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Reads the event stream of a thread, as a page does. */
async function openPage(url: string, thread: string) {
  const left = new AbortController();
  const response = await fetch(`${url}/events?thread=${thread}`, { signal: left.signal });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: PageEvent[] = [];
  let seen = 0;
  let rest = "";
  /** False once the stream has ended or broken off. */
  const more = async () => {
    const part = await reader.read().catch(() => undefined);
    if (!part || part.done) return false;
    const parts = (rest + decoder.decode(part.value, { stream: true })).split("\n\n");
    rest = parts.pop()!;
    events.push(...parts.map((text) => JSON.parse(text.slice("data: ".length)) as PageEvent));
    return true;
  };
  /** The next event of this kind. Those before it count as seen. */
  const until = async (wanted: (event: PageEvent) => boolean) => {
    for (;;) {
      while (seen < events.length) {
        const event = events[seen++]!;
        if (wanted(event)) return event;
      }
      assert.ok(await more(), "The stream ended");
    }
  };
  return {
    history: async () => (await until(({ type }) => type === "history")).messages!,
    /** Waits for a message and for the end of the work on it. */
    async answered(text: string) {
      await until(({ message }) => message?.text === text);
      await until(({ type, busy }) => type === "live" && busy === false);
    },
    /** The text of every message that came after the history. */
    messages: () => events.flatMap(({ message }) => (message ? [message.text] : [])),
    async ended() {
      while (await more());
    },
    leave: () => left.abort(),
  };
}

export async function crashFixture(t: TestContext, plugins: Record<string, object> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-crash-"));
  const models = await openInbox();
  const destination = await openInbox();
  const processes: { end(): Promise<unknown>; output(): string }[] = [];
  t.after(async () => {
    if (!t.passed) for (const { output } of processes) t.diagnostic(output());
    for (const { end } of processes) await end();
    await Promise.all([models.close(), destination.close()]);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  // The port stays the same, as a page reconnects to the address it knows.
  const reserved = await serve(0, () => new Response());
  const port = portOf(reserved);
  await close(reserved);
  const url = `http://127.0.0.1:${port}`;
  // JSON is YAML too.
  const config = {
    owner: "Owner",
    timezone: "UTC",
    port,
    model: "mock/mock",
    thinking: "off",
    providers: {
      mock: {
        baseUrl: `${models.url}/v1`,
        key: "ZORRO_TEST_KEY",
        models: [{ id: "mock", context: 65536, reasoning: false }],
      },
    },
    plugins: {
      // Memory runs a server of its own. The other two would ask the model on their own.
      memory: false,
      intelligence: false,
      proactive: { settings: { enabled: false } },
      ...plugins,
    },
  };
  writeFileSync(join(home, "config.yaml"), JSON.stringify(config));

  /** Starts src/main.ts and resolves once it serves requests. */
  async function start({ preload = [], env = {} }: StartOptions = {}) {
    const imports = preload.flatMap((name) => [
      "--import",
      pathToFileURL(join(import.meta.dirname, name)).href,
    ]);
    const child = spawn(process.execPath, [...imports, "src/main.ts"], {
      cwd: ROOT,
      // Nothing else is inherited, so no variable of this machine switches on a connector.
      env: {
        HOME: home,
        ZORRO_HOME: home,
        ZORRO_API_ONLY: "1",
        ZORRO_TEST_KEY: "mock",
        PATH: process.env.PATH,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(child, "close");
    const end = async () => {
      child.kill("SIGKILL");
      const [, signal] = await exit;
      return signal as NodeJS.Signals | null;
    };
    let output = "";
    processes.push({ end, output: () => output });
    const ready = new Promise<boolean>((resolve) => {
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          output += chunk;
          if (output.includes("Zorro is at")) resolve(true);
        });
      child.once("close", () => resolve(false));
    });
    assert.ok(await ready, `The backend did not start:\n${output}`);

    const call = (path: string, body?: object) =>
      fetch(
        url + path,
        body && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
    return {
      call,
      async ok(path: string, body?: object) {
        const response = await call(path, body);
        const text = await response.text();
        assert.equal(response.status, 200, `${path}: ${text}`);
        return JSON.parse(text);
      },
      page: (thread = "main") => openPage(url, thread),
      /** Ends the process as a crash does: none of its cleanup runs. */
      async kill() {
        assert.equal(await end(), "SIGKILL", `The backend ended by itself:\n${output}`);
      },
    };
  }

  const model = {
    /** Takes the next request with this text. It stays open until it is answered. */
    async next(pattern: RegExp) {
      const { body, respond } = await models.next(pattern);
      return {
        body,
        say: (content: string) => respond(completion({ content }, "stop")),
        use: (...tools: { name: string; args: object }[]) =>
          respond(
            completion(
              {
                tool_calls: tools.map(({ name, args }, index) => ({
                  index,
                  id: `call_${crypto.randomUUID()}`,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                })),
              },
              "tool_calls",
            ),
          ),
      };
    },
    unexpected: models.unexpected,
  };
  return { start, model, destination };
}

export type Backend = Awaited<ReturnType<Awaited<ReturnType<typeof crashFixture>>["start"]>>;

/** For state that no stream announces: reads it until it is there. */
export async function eventually<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const end = Date.now() + 10_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > end) assert.fail(`Never came: ${what}`);
    await setTimeout(20);
  }
}
