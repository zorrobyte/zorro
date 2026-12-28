import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { readJson, sendJson as reply } from "../../src/http.ts";
import { serve } from "../../src/server.ts";
import { type ActionAdapter, type ActionOutcome, localActions } from "./local.ts";
import { type ActionKind, isActionKind, parseAction } from "./types.ts";

const uncertain: ActionOutcome = {
  status: "uncertain",
  error:
    "The relay did not record a completed result. Check the destination before proposing this action again.",
};

type RelayOptions = { database: string; token: string; kinds: readonly ActionKind[]; adapter: ActionAdapter };

export function openActionRelay({ database, token, kinds, adapter }: RelayOptions) {
  if (!/^[a-z0-9._~+/=-]{1,4096}$/i.test(token)) throw new Error("Set a valid ZORRO_ACTION_RELAY_TOKEN.");
  if (!kinds.length || !kinds.every(isActionKind))
    throw new Error("Set ZORRO_ACTION_RELAY_KINDS to supported action kinds.");
  const expected = Buffer.from(`Bearer ${token}`);
  const allowed = new Set(kinds);
  const shutdown = new AbortController();
  const running = new Map<string, Promise<ActionOutcome>>();

  if (database !== ":memory:") {
    mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
    closeSync(openSync(database, "a", 0o600));
  }
  const store = new DatabaseSync(database);
  store.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      outcome TEXT
    ) STRICT;
  `);
  const insert = store.prepare("INSERT OR IGNORE INTO requests (id, fingerprint) VALUES (?, ?)");
  const get = store.prepare("SELECT fingerprint, outcome FROM requests WHERE id = ?");
  const finish = store.prepare("UPDATE requests SET outcome = ? WHERE id = ?");

  return {
    async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname !== "/actions") return reply({ error: "Not found." }, 404);
      if (request.method !== "POST") return reply({ error: "Use POST." }, 405);
      const provided = Buffer.from(request.headers.get("authorization") ?? "");
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
        return reply({ error: "Unauthorized." }, 401);
      if (shutdown.signal.aborted) return reply({ error: "The relay is closing." }, 503);

      const body = await readJson(request, 256 * 1024);
      const id = body?.id;
      if (
        !body ||
        typeof id !== "string" ||
        !/^[a-z0-9_-]{1,128}$/i.test(id) ||
        request.headers.get("idempotency-key") !== id ||
        !isActionKind(body.kind)
      )
        return reply({ error: "Expected a supported action and matching idempotency key." }, 400);
      if (!allowed.has(body.kind)) return reply({ error: "Action kind is disabled." }, 403);

      let action: ReturnType<typeof parseAction>;
      try {
        action = parseAction(body.kind, body.args);
      } catch (error) {
        return reply({ error: error instanceof Error ? error.message : "Invalid action." }, 400);
      }
      if (shutdown.signal.aborted) return reply({ error: "The relay is closing." }, 503);

      const fingerprint = createHash("sha256").update(JSON.stringify(action)).digest("hex");
      if (!insert.run(id, fingerprint).changes) {
        const prior = get.get(id);
        if (prior?.fingerprint !== fingerprint) return reply({ error: "Action ID already used." }, 409);
        if (typeof prior?.outcome === "string") return reply(JSON.parse(prior.outcome));
        return reply((await running.get(id)) ?? uncertain);
      }

      const work = Promise.resolve()
        .then(async (): Promise<ActionOutcome> => {
          if (!adapter.available(action.kind))
            return { status: "failed", error: "The local connector is unavailable." };
          try {
            const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(25_000)]);
            return await adapter.execute(action, signal, id);
          } catch {
            return uncertain;
          }
        })
        .then((outcome) => {
          finish.run(JSON.stringify(outcome), id);
          return outcome;
        })
        .finally(() => {
          running.delete(id);
        });
      running.set(id, work);
      return reply(await work);
    },
    async close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      await Promise.allSettled(running.values());
      store.close();
    },
  };
}

async function main() {
  const kindSettings = (process.env.ZORRO_ACTION_RELAY_KINDS ?? "").split(",").map((kind) => kind.trim());
  if (!kindSettings.every(isActionKind))
    throw new Error("Set ZORRO_ACTION_RELAY_KINDS to supported action kinds.");
  const port = Number(process.env.ZORRO_ACTION_RELAY_PORT ?? 7810);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid relay port.");
  const relay = openActionRelay({
    database: process.env.ZORRO_ACTION_RELAY_DB ?? join(homedir(), ".zorro", "action-relay.sqlite"),
    token: process.env.ZORRO_ACTION_RELAY_TOKEN ?? "",
    kinds: kindSettings,
    adapter: localActions,
  });
  try {
    const server = await serve(port, relay.fetch);
    const stop = () => {
      server.close();
      void relay.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(`Action relay listening on 127.0.0.1:${port}`);
  } catch (error) {
    await relay.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Action relay failed.");
    process.exitCode = 1;
  });
}
