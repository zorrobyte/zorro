/**
 * Signed Composio triggers that make the Gmail and Calendar channels look sooner than their next check:
 *
 *   plugins:
 *     triggers:
 *       enabled: true
 *       secretEnv: ZORRO_COMPOSIO_WEBHOOK_SECRET   # name of the variable in secrets.env that holds the secret
 *       minSeconds: 30                             # optional: least time between two early checks of a channel
 *       sources:
 *         gmail: { account: ca_123, triggers: [ti_123] }
 *         calendar: { account: ca_456, triggers: [ti_456] }
 *
 * A delivery is only a hint. Nothing in it is stored, logged or shown to a model: the channel reads the app itself, as
 * it does on every check. The user is the one in plugins.connections.userId, whose accounts the channels read.
 * See deploy/triggers.md for the public address.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Plugin, PluginParts } from "../../src/plugin.ts";
import { sendJson } from "../actions/json.ts";
import { composioVerifier, type Origin, type Verifier } from "./composio.ts";

const feeds = ["gmail", "calendar"] as const;
type Feed = (typeof feeds)[number];

declare module "../../src/plugin.ts" {
  interface Services {
    /**
     * Checks a channel now instead of at its next time. False when the channel is off. The channels plugin sets it.
     * Declared only here: a second declaration would become an overload, and a difference would go unnoticed.
     */
    wakeChannel?(name: Feed): Promise<boolean>;
  }
}

type Source = { name: Feed; account: string; triggers: string[] };

const MAX_BODY = 256 * 1024;
/** For each step that waits for something else: the body, the signature check and the channel. */
const TIMEOUT = 10_000;
/** Deliveries that are read and checked per minute, genuine or not. */
const MAX_PER_MINUTE = 120;
/** How long a delivery is taken while its channel is woken, in case Zorro stops meanwhile. Longer than TIMEOUT. */
const RESERVED_FOR = 30_000;
/** Well past the ten minutes in which the signed time of a delivery is accepted. */
const KEPT_FOR = 3_600_000;
const MAX_KEPT = 256;

type State = { seen: { id: string; until: number }[]; hintAt: Partial<Record<Feed, number>> };
const Deliveries = defineDoc<State>({
  kind: "zorro.triggers",
  version: 1,
  scope: "session",
  initial: () => ({ seen: [], hintAt: {} }),
  checkpointWhen: () => true,
});

const isId = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,200}$/.test(value);

function readSource(name: string, value: unknown): Source {
  const feed = feeds.find((entry) => entry === name);
  if (!feed) throw new Error("triggers.sources can only have gmail and calendar.");
  const { account, triggers } = (value ?? {}) as Record<string, unknown>;
  if (!isId(account) || !Array.isArray(triggers) || !triggers.length || !triggers.every(isId))
    throw new Error(`triggers.sources.${feed} needs an account and a list of triggers, by Composio id.`);
  return { name: feed, account, triggers };
}

function readOptions({ secretEnv, minSeconds = 30, sources }: Record<string, unknown>) {
  if (typeof secretEnv !== "string" || !/^[A-Za-z_]\w*$/.test(secretEnv))
    throw new Error("triggers.secretEnv must be the name of an environment variable.");
  if (typeof minSeconds !== "number" || !(minSeconds > 0 && minSeconds <= 3600))
    throw new Error("triggers.minSeconds must be above 0 and at most 3600.");
  const entries = sources && typeof sources === "object" ? Object.entries(sources) : [];
  if (!entries.length) throw new Error("triggers.sources must name at least one of gmail and calendar.");
  const listed = entries.map(([name, value]) => readSource(name, value));
  return { secretEnv, gap: minSeconds * 1000, sources: listed };
}

/** Rejects when the work takes too long. The work itself is not stopped. */
async function inTime<T>(work: Promise<T>): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("Too slow.")), TIMEOUT);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The body as text, or undefined when it is missing, too large or too slow. */
async function readText(request: Request): Promise<string | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let cut = false;
  const stop = () => {
    cut = true;
    reader.cancel().catch(() => {});
  };
  const timer = setTimeout(stop, TIMEOUT);
  let length = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (cut) return undefined;
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > MAX_BODY) stop();
      else text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The plugin, with what checks a signature; tests bring their own. */
export function createTriggersPlugin(connect: typeof composioVerifier = composioVerifier): Plugin {
  return (zorro, options): PluginParts => {
    if (options.enabled !== true)
      return { routes: { "GET /triggers": () => sendJson({ enabled: false, sources: [] }) } };

    const { ctx } = zorro;
    const { secretEnv, gap, sources } = readOptions(options);
    const secret = process.env[secretEnv]?.trim();
    const apiKey = process.env.COMPOSIO_API_KEY?.trim();
    const connections = zorro.config.plugins.connections;
    const userId = connections ? connections.userId : undefined;
    // Does not repeat secretEnv, which may hold the secret itself by mistake.
    const problem = !secret
      ? "Set the variable that triggers.secretEnv names in secrets.env and restart Zorro."
      : !apiKey
        ? "Set COMPOSIO_API_KEY in secrets.env and restart Zorro."
        : typeof userId !== "string" || !userId
          ? "Set plugins.connections.userId in config.yaml and restart Zorro."
          : undefined;
    const verify: Verifier | undefined =
      secret && apiKey && !problem ? connect({ apiKey, secret }) : undefined;
    const log = (text: string) => zorro.log("triggers", text);

    let windowStart = 0;
    let taken = 0;
    const admit = () => {
      const now = performance.now();
      if (!taken || now - windowStart >= 60_000) {
        windowStart = now;
        taken = 0;
      }
      return ++taken <= MAX_PER_MINUTE;
    };

    const sourceOf = (origin: Origin) =>
      origin.userId === userId
        ? sources.find(
            ({ account, triggers }) => account === origin.account && triggers.includes(origin.trigger),
          )
        : undefined;

    /** Takes a delivery for its channel, once, and not too soon after the one before. */
    const claim = (id: string, name: Feed, now: number) =>
      zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Deliveries);
        const kept = state.seen.filter((entry) => entry.until > now);
        if (kept.some((entry) => entry.id === id)) return "duplicate" as const;
        const last = state.hintAt[name];
        // Absolute, so that a clock set back does not hold up hints until it has caught up.
        if (last !== undefined && Math.abs(now - last) < gap) return "covered" as const;
        state.seen = [...kept, { id, until: now + RESERVED_FOR }].slice(-MAX_KEPT);
        state.hintAt[name] = now;
        return "taken" as const;
      }, ctx);

    /** Remembers a delivery that was used, or lets the same one try again. */
    const settle = (id: string, name: Feed, now: number, used: boolean) =>
      zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Deliveries);
        if (used) {
          const entry = state.seen.find((item) => item.id === id);
          if (entry) entry.until = now + KEPT_FOR;
          return;
        }
        state.seen = state.seen.filter((entry) => entry.id !== id);
        if (state.hintAt[name] === now) delete state.hintAt[name];
      }, ctx);

    const receive = async (request: Request): Promise<Response> => {
      if (!verify) return sendJson({ error: "Not set up." }, 503);
      const id = request.headers.get("webhook-id");
      const timestamp = request.headers.get("webhook-timestamp");
      const signature = request.headers.get("webhook-signature");
      if (!isId(id) || !timestamp || !signature) return sendJson({ error: "Not signed." }, 401);
      if (!admit()) return sendJson({ error: "Too many requests." }, 429);
      const body = await readText(request);
      if (body === undefined) return sendJson({ error: "Unreadable or too large." }, 413);

      let origin: Origin | undefined;
      try {
        origin = await inTime(verify({ id, timestamp, signature, body }));
      } catch {
        log("could not check a signature");
        return sendJson({ error: "Unavailable." }, 503);
      }
      if (!origin) return sendJson({ error: "Not signed." }, 401);
      const source = sourceOf(origin);
      if (!source) {
        log("refused a signed delivery: its user, account or trigger is not listed");
        return sendJson({ error: "Not allowed." }, 403);
      }

      const { name } = source;
      const now = Date.now();
      const claimed = await claim(id, name, now);
      if (claimed !== "taken") return sendJson({ status: claimed });
      let woken: boolean | undefined;
      try {
        // Only the name from the configuration goes further, nothing from the delivery.
        woken = await inTime(Promise.resolve(zorro.services.wakeChannel?.(name)));
      } catch {
        // Told below. The error is the channel's own, and its next regular check will show it.
      }
      await settle(id, name, now, woken !== undefined);
      if (woken === undefined) {
        log(`could not wake the ${name} channel`);
        return sendJson({ error: "Unavailable." }, 503);
      }
      return sendJson({ status: woken ? "woken" : "off" });
    };

    return {
      routes: {
        "GET /triggers": async () => {
          const hintAt = (await zorro.harness.snapshot(Deliveries, ctx))?.hintAt ?? {};
          return sendJson({
            enabled: true,
            ...(problem ? { problem } : {}),
            sources: sources.map(({ name }) => ({ name, lastHintAt: hintAt[name] })),
          });
        },
        "POST /triggers/composio": receive,
      },
      start: () => {
        if (problem) log(problem);
      },
    };
  };
}

export default createTriggersPlugin();
