/**
 * Entry point ONLY for the isolated, network-disabled computer service.
 * The caller's durable approval is authoritative. The worker retains claims to refuse accidental replays.
 * The worker is not its own sandbox: commands can alter its workspace and interfere with it.
 * Never run this with core state/keys, host sockets, or sensitive host files mounted.
 */
import { chmod, lstat, mkdir, open, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  COMPUTER_PROTOCOL,
  MAX_REQUEST,
  matchesProof,
  proof,
  validComputerKey,
  validNonce,
} from "./computer-transport.ts";
import { runCommand } from "./runner.ts";

type Options = { socket: string; key: string; workspace: string; tmp: string };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function respond(response: ServerResponse, code: number, value: object, key?: string, nonce?: string) {
  if (response.destroyed) return;
  const payload = Buffer.from(JSON.stringify(value));
  response.writeHead(code, {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close",
    ...(key && nonce ? { "x-computer-proof": proof(key, `response:${code}`, nonce, payload) } : {}),
  });
  response.end(payload);
}
async function body(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_REQUEST) throw new Error("Request too large.");
    parts.push(bytes);
  }
  return Buffer.concat(parts);
}

async function socketAvailable(path: string) {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("Refusing to replace a non-socket computer path.");
  // Only replace a stale socket following a container restart, never a live listener.
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    probe.setTimeout(1000, () => probe.destroy(new Error("Computer socket probe timed out.")));
    probe.once("connect", () => {
      probe.destroy();
      reject(new Error("A computer is already listening."));
    });
    probe.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "ECONNREFUSED" ? resolve() : reject(error),
    );
  });
  await unlink(path);
}

export async function serveComputer(options: Options) {
  if (
    !validComputerKey(options.key) ||
    !isAbsolute(options.socket) ||
    !isAbsolute(options.workspace) ||
    !isAbsolute(options.tmp) ||
    process.getuid?.() === 0 ||
    process.platform === "win32"
  )
    throw new Error("A private socket, valid computer key, workspace and non-root Unix user are required.");
  const { socket, key, workspace, tmp } = options;
  for (const path of [dirname(socket), workspace, tmp]) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Computer paths must be real directories.");
  }
  const claims = join(dirname(socket), "claims");
  await mkdir(claims, { mode: 0o700, recursive: true });
  const state = await lstat(claims);
  if (!state.isDirectory() || state.isSymbolicLink()) throw new Error("Invalid computer claims directory.");
  await socketAvailable(socket);
  let running: AbortController | undefined;
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 },
    async (req, res) => {
      const nonce = req.headers["x-computer-nonce"];
      const signature = req.headers["x-computer-proof"];
      if (!validNonce(nonce) || !validComputerKey(signature))
        return respond(res, 401, { error: "Unauthorized." });
      const health = req.method === "GET" && req.url === "/health";
      const run = req.method === "POST" && req.url === "/run";
      if (!health && !run) return respond(res, 404, { error: "Not found." });
      const reply = (code: number, value: object) => respond(res, code, value, key, nonce);
      let input: Record<string, unknown>;
      try {
        const bytes = health ? Buffer.alloc(0) : await body(req);
        if (!matchesProof(signature, proof(key, `request:${req.method}:${req.url}`, nonce, bytes)))
          return respond(res, 401, { error: "Unauthorized." });
        if (health) return reply(200, { protocol: COMPUTER_PROTOCOL });
        const value = JSON.parse(bytes.toString("utf8"));
        if (value === null || typeof value !== "object" || Array.isArray(value))
          throw new Error("Invalid request.");
        input = value;
      } catch {
        return respond(res, 400, { error: "Invalid request." });
      }
      const { id, command, seconds } = input;
      if (
        input.protocol !== COMPUTER_PROTOCOL ||
        typeof id !== "string" ||
        !uuid.test(id) ||
        typeof command !== "string" ||
        !command.trim() ||
        command.length > 4000 ||
        /[^\P{C}\n\t]|[\u2028\u2029]/u.test(command) ||
        typeof seconds !== "number" ||
        !Number.isInteger(seconds) ||
        seconds < 1 ||
        seconds > 600
      )
        return reply(400, { error: "Invalid run." });
      if (running) return reply(409, { error: "Computer busy." });
      if (res.destroyed) return;
      const controller = new AbortController();
      running = controller;
      res.once("close", () => controller.abort());
      try {
        // Atomic claim before execution, retained over container restarts. Never trust an earlier response as a new run.
        try {
          const claim = await open(join(claims, id), "wx", 0o600);
          await claim.close();
        } catch (error) {
          return reply((error as NodeJS.ErrnoException).code === "EEXIST" ? 409 : 503, {
            error: "Unable to claim this run; nothing started.",
          });
        }
        const result = await runCommand(command, { cwd: workspace, tmp, seconds, signal: controller.signal });
        return reply(200, { protocol: COMPUTER_PROTOCOL, id, ...result });
      } catch {
        return reply(503, { error: "Computer could not confirm completion." });
      } finally {
        running = undefined;
      }
    },
  );
  // Set permissions even if an operator has a permissive umask.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
  await chmod(socket, 0o600);
  return {
    server,
    async close() {
      running?.abort();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const worker = await serveComputer({
    socket: process.env.ZORRO_COMPUTER_SOCKET ?? "",
    key: process.env.ZORRO_COMPUTER_KEY ?? "",
    workspace: "/work",
    tmp: "/tmp",
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void worker.close());
}
