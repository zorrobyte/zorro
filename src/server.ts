import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { clearTimeout, setTimeout } from "node:timers";
import { inspect } from "node:util";

const OPTIONS = {
  // Node allows five minutes per request by default, too short for a large upload from a phone.
  requestTimeout: 30 * 60_000,
  // Outlives a reverse proxy's idle connections (Caddy: 2 minutes), so it never reuses a closed one.
  keepAliveTimeout: 125_000,
};

const MiB = 1024 * 1024;

/** What one request may take, in bytes and milliseconds. Routes have smaller limits of their own. */
const LIMITS = {
  /** Any body but an upload. The largest are Library and Spaces saves, a little over 6 MiB of JSON. */
  body: 8 * MiB,
  /** A file sent to a path that ends in /upload. The most that plugins.chat.media.maxFileMiB can be set to. */
  upload: 2048 * MiB,
  /** For a whole body. An upload has the 30 minutes above instead. */
  bodyTime: 5 * 60_000,
  /** Without a single byte of a body that is being waited for. */
  idleTime: 2 * 60_000,
  /**
   * For a client that still owes a part of its body when its answer is ready: without a single byte before it gets the
   * answer anyway, and then to leave.
   */
  answerTime: 5_000,
  /** Without a client taking any of the events that wait for it. */
  eventTime: 60_000,
};
export type Limits = typeof LIMITS;

/** Ends a request with this status, whatever its handler makes of the body that failed. */
class Refusal extends Error {
  readonly status: 408 | 413;
  constructor(status: 408 | 413) {
    super(status === 413 ? "The request is too large" : "The request took too long to arrive");
    this.status = status;
  }
}

/**
 * The body of a request, within the limits. Unlike `Readable.toWeb`, a handler that cancels it or leaves it unread does
 * not break the connection. `drain` and `linger` take what is left of it around the answer.
 */
function receive(incoming: IncomingMessage, size: number, limits: Limits, upload: boolean) {
  const { socket, headers } = incoming;
  const refused = Promise.withResolvers<never>();
  // Not every request waits for this.
  refused.promise.catch(() => {});
  /** Nothing more arrives, because the body is complete or the client is gone. */
  const over = Promise.withResolvers<void>();
  let settled = false;
  let complete = !headers["transfer-encoding"] && !Number(headers["content-length"] ?? 0);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wanted = true;
  let received = 0;
  let most = size;
  let patience = limits.idleTime;
  let idle: NodeJS.Timeout | undefined;

  const drop = (reason: Error) => {
    if (wanted) controller.error(reason);
    wanted = false;
  };
  const hold = () => {
    clearTimeout(idle);
    idle = undefined;
    incoming.pause();
  };
  // The idle time runs only while the client is waited for, not while a handler is busy with what it has.
  const flow = () => {
    if (settled) return;
    idle ??= setTimeout(fail, patience, 408);
    incoming.resume();
  };
  let exceeded = (status: 408 | 413) => {
    const refusal = new Refusal(status);
    // First, so that it wins over the handler's own answer to the error.
    refused.reject(refusal);
    drop(refusal);
  };
  const fail = (status: 408 | 413) => {
    hold();
    exceeded(status);
  };
  const total = upload ? undefined : setTimeout(fail, limits.bodyTime, 408);
  const settle = () => {
    settled = true;
    clearTimeout(total);
    clearTimeout(idle);
    socket.off("close", cut);
    over.resolve();
  };
  const cut = () => {
    if (settled) return;
    drop(new Error("The request was cut off"));
    settle();
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(created) {
        controller = created;
      },
      pull: flow,
      cancel() {
        wanted = false;
        hold();
      },
    },
    { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
  );
  incoming.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > most) return fail(413);
    idle?.refresh();
    if (!wanted) return;
    controller.enqueue(new Uint8Array(chunk));
    if ((controller.desiredSize ?? 0) <= 0) hold();
  });
  incoming.on("end", () => {
    if (settled) return;
    complete = true;
    if (wanted) controller.close();
    wanted = false;
    settle();
  });
  // "close" follows and tells the handler.
  incoming.on("error", () => {});
  incoming.on("close", cut);
  // Once a request is answered, Node no longer closes it together with its connection.
  socket.on("close", cut);

  return {
    stream,
    /** Rejects with a `Refusal` when the body breaks a limit. */
    refused: refused.promise,
    /** Whether the client has sent everything, so that the connection can go on after the answer. */
    isComplete: () => complete,
    /**
     * For before the answer: reads what the handler left. Many clients, Node's among them, stop sending or never look
     * when the answer comes first. It stops at twice the size, so that a body just over it can still end, and when the
     * client falls silent, because that one may be waiting for the answer.
     */
    async drain() {
      const stopped = Promise.withResolvers<void>();
      if (!complete) drop(new Error("The request has been answered"));
      hold();
      most = 2 * size;
      patience = limits.answerTime;
      exceeded = () => stopped.resolve();
      flow();
      if (!complete) await Promise.race([over.promise, stopped.promise]);
    },
    /**
     * For after an answer to an incomplete body. Closing a connection with unread data can destroy the answer on its
     * way, so the client gets time to read it and leave, while whatever it still sends is thrown away.
     */
    async linger() {
      drop(new Error("The request has been answered"));
      hold();
      clearTimeout(total);
      most = Number.POSITIVE_INFINITY;
      const time = setTimeout(cut, limits.answerTime);
      if (!settled) incoming.resume();
      await over.promise;
      clearTimeout(time);
    },
  };
}

/** Waits for the client to take what was written. One that needs longer than `patience`, if given, is cut off. */
async function taken(
  outgoing: ServerResponse,
  event: "drain" | "finish",
  gone: AbortSignal,
  patience?: number,
) {
  // Closing the connection aborts `gone`.
  const timer = patience === undefined ? undefined : setTimeout(() => outgoing.destroy(), patience);
  try {
    await once(outgoing, event, { signal: gone });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes the content as the client takes it, without ending the answer. When the client leaves, the source is cancelled
 * at once, even while it is silent. `pipeline` would wait for its next chunk, which may never come.
 */
async function pump(
  content: ReadableStream<Uint8Array>,
  outgoing: ServerResponse,
  gone: AbortSignal,
  patience?: number,
) {
  const reader = content.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  gone.addEventListener("abort", stop, { once: true });
  if (gone.aborted) stop();
  try {
    while (true) {
      const { done, value } = await reader.read();
      gone.throwIfAborted();
      if (done) return;
      if (!outgoing.write(value)) await taken(outgoing, "drain", gone, patience);
    }
  } finally {
    stop();
  }
}

/**
 * Sends a stream of events. It can stay open for days, so a client that is gone without a word has to be noticed: one
 * that takes nothing any more is cut off. If it is still there, its EventSource connects again.
 */
async function sendEvents(
  content: ReadableStream<Uint8Array>,
  outgoing: ServerResponse,
  gone: AbortSignal,
  patience: number,
) {
  // The client knows that it is connected before there is an event.
  outgoing.flushHeaders();
  await pump(content, outgoing, gone, patience);
  const finished = taken(outgoing, "finish", gone, patience);
  outgoing.end();
  await finished;
}

/** Sends the answer, and ends the connection with it if the client has not sent its whole body. */
async function send(
  response: Response,
  outgoing: ServerResponse,
  body: ReturnType<typeof receive>,
  gone: AbortSignal,
  patience: number,
) {
  const headers: Record<string, string> = Object.fromEntries(response.headers);
  // Only the headers of an answer to HEAD are sent, so nothing would ever read or end its content.
  const isHead = outgoing.req.method === "HEAD";
  if (isHead) response.body?.cancel().catch(() => {});
  const content = isHead ? null : response.body;
  if (content && headers["content-type"]?.startsWith("text/event-stream")) {
    outgoing.writeHead(response.status, headers);
    await sendEvents(content, outgoing, gone, patience);
    if (!body.isComplete()) outgoing.destroy();
    return;
  }
  if (body.isComplete()) {
    outgoing.writeHead(response.status, headers);
    if (content) await pump(content, outgoing, gone);
    outgoing.end();
    return;
  }
  // Node closes the connection as soon as such an answer ends, so it ends after the client has left. The length tells
  // the client before that that it has everything.
  let whole: Uint8Array | undefined;
  if (!isHead && headers["content-length"] === undefined) {
    const read = content?.pipeThrough(new TransformStream(), { signal: gone });
    whole = new Uint8Array(await new Response(read).arrayBuffer());
    headers["content-length"] = String(whole.byteLength);
  }
  outgoing.writeHead(response.status, { ...headers, connection: "close" });
  outgoing.flushHeaders();
  if (whole?.byteLength) outgoing.write(whole);
  else if (!whole && content) await pump(content, outgoing, gone);
  await body.linger();
  if (body.isComplete()) outgoing.end();
  else outgoing.destroy();
}

/** Following a link or redirect here in a tab, as an OAuth flow does on its way back. Not a frame or fetch. */
const isVisit = (method: string | undefined, headers: IncomingHttpHeaders) =>
  method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";

/** Query strings can hold OAuth codes and other secrets, so they stay out of the log, and so do credentials. */
const redact = (error: unknown) =>
  inspect(error)
    .replace(/\?[^\s'"`<>)]+/g, "?[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s'"`,]+/gi, "$1 [redacted]")
    .replace(/((?:authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\n]+)/gi, "$1[redacted]");

type Exists = (path: string) => boolean | Promise<boolean>;

const MENU = /<nav id="pages"[\s\S]*?<\/nav>/;
const MENU_LINK = /<a\b[^>]*\bhref="(\/[^"#?]*)[^"]*"[^>]*>[\s\S]*?<\/a>/g;

/**
 * The page without the menu links whose path nothing serves: most pages come from a plugin, which can be missing or
 * switched off. Anything that is not HTML passes through untouched.
 */
async function withLiveMenu(page: Response, exists: Exists): Promise<Response> {
  if (!page.headers.get("content-type")?.startsWith("text/html")) return page;
  const html = await page.text();
  const paths = new Set(Array.from(MENU.exec(html)?.[0].matchAll(MENU_LINK) ?? [], ([, path]) => path!));
  const found = new Map(
    await Promise.all(Array.from(paths, async (path) => [path, await exists(path)] as const)),
  );
  const live = html.replace(MENU, (menu) =>
    menu.replace(MENU_LINK, (link, path: string) => (found.get(path) ? link : "")),
  );
  return new Response(live, { status: page.status, headers: page.headers });
}

/**
 * Middleware that answers for the web client's own files, keyed "GET /path", and returns undefined for every other
 * request. The app and the combined service both use it, so they serve the same client. `exists` tells which of the
 * other paths in the menu are served. The files are passed in, because the backend also runs without them.
 */
export function clientPages(pages: Record<string, () => Response>, exists: Exists) {
  const has = (path: string) => Object.hasOwn(pages, `GET ${path}`);
  return (request: Request): Response | Promise<Response> | undefined => {
    const { pathname } = new URL(request.url);
    if (!has(pathname)) return undefined;
    if (request.method === "HEAD") return new Response(null);
    if (request.method !== "GET") return undefined;
    return withLiveMenu(pages[`GET ${pathname}`]!(), (path) => has(path) || exists(path));
  };
}

/** Serves a fetch-style handler on this machine only. The defaults for `limits` suit every route there is. */
export function serve(
  port: number,
  handler: (request: Request) => Response | Promise<Response>,
  publicOrigin?: string,
  limits: Partial<Limits> = {},
  bind: "127.0.0.1" | "0.0.0.0" = "127.0.0.1",
): Promise<Server> {
  if (bind !== "127.0.0.1" && !publicOrigin?.startsWith("https://"))
    throw Error("A non-loopback listener requires an HTTPS public origin.");
  const allowed: Limits = { ...LIMITS, ...limits };
  /**
   * The requests that are not over. The signal of a request follows the one it was made with only until the request is
   * garbage collected, and after the headers of its answer nothing else has to refer to it.
   */
  const live = new Set<Request>();
  const server = createServer(OPTIONS, async (incoming, outgoing) => {
    const { socket } = incoming;
    /** The client has left, or has its answer. */
    const gone = new AbortController();
    /** What the handler sees. A refused body ends its work too. */
    const stopped = new AbortController();
    const leave = () => {
      socket.off("close", leave);
      gone.abort();
      stopped.abort();
    };
    outgoing.on("close", leave);
    // An answer that waits behind another one on its connection is not told when that closes.
    socket.on("close", leave);
    // By path, because an uploaded file can have any content type, JSON too.
    const upload = incoming.url?.split("?")[0]?.endsWith("/upload") ?? false;
    const size = upload ? allowed.upload : allowed.body;
    const body = receive(incoming, size, allowed, upload);
    const report = (error: unknown) => {
      if (gone.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
      console.error(`${incoming.method} ${incoming.url?.split("?")[0]}:`, redact(error));
    };
    let work: Promise<Response> | undefined;
    // Strangers and clients that are too slow get their answer without another wait for their body.
    let waits = false;
    outgoing.setHeader("x-content-type-options", "nosniff");
    outgoing.setHeader("x-frame-options", "SAMEORIGIN");
    // Not "no-referrer": browsers then send "Origin: null" with form posts, which are refused below.
    outgoing.setHeader("referrer-policy", "same-origin");
    outgoing.setHeader("cache-control", "no-store");
    const answer = async (): Promise<Response> => {
      const address = server.address();
      const { host, origin } = incoming.headers;
      const expected = publicOrigin ?? `http://${host}`;
      if (
        !address ||
        typeof address === "string" ||
        (publicOrigin
          ? host !== new URL(publicOrigin).host
          : ![
              `localhost:${address.port}`,
              `127.0.0.1:${address.port}`,
              ...(address.port === 80 ? ["localhost", "127.0.0.1"] : []),
            ].includes(host ?? "")) ||
        (origin !== undefined && origin !== expected) ||
        (incoming.headers["sec-fetch-site"] === "cross-site" && !isVisit(incoming.method, incoming.headers))
      )
        return new Response(null, { status: 403 });
      // An absolute request target would otherwise run into the origin it is appended to.
      if (!incoming.url?.startsWith("/")) return new Response(null, { status: 400 });
      waits = true;
      if (Number(incoming.headers["content-length"] ?? 0) > size) throw new Refusal(413);
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const request = new Request(`${expected}${incoming.url}`, {
        method: incoming.method,
        headers: incoming.headers as Record<string, string>,
        signal: stopped.signal,
        ...(hasBody ? { body: body.stream, duplex: "half" } : {}),
      });
      live.add(request);
      stopped.signal.addEventListener("abort", () => live.delete(request), { once: true });
      work = Promise.resolve(handler(request));
      return Promise.race([work, body.refused]);
    };
    const failure = (error: unknown) => {
      if (!(error instanceof Refusal)) {
        report(error);
        return new Response("Something went wrong", { status: 500 });
      }
      stopped.abort();
      // The handler may still answer. Nobody reads that any more.
      work?.then((late) => late.body?.cancel()).catch(() => {});
      waits = error.status === 413;
      return new Response(error.message, { status: error.status });
    };
    try {
      const response = await answer().catch(failure);
      if (waits) await body.drain();
      if (gone.signal.aborted) await response.body?.cancel();
      else await send(response, outgoing, body, gone.signal, allowed.eventTime);
    } catch (error) {
      report(error);
      if (gone.signal.aborted) return;
      // Text added to a response that has started would corrupt it. Cutting it off shows that it failed.
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500, { connection: "close" }).end("Something went wrong");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => resolve(server));
  });
}
