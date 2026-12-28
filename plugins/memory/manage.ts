/** The owner's /knowledge page and its API. Every read and change goes to Hindsight; nothing is kept here. */
import { createHash } from "node:crypto";
import type { PluginParts } from "../../src/plugin.ts";
import type { Hindsight, Memory } from "./hindsight.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { hasSecret, optsOut } from "./screen.ts";
import type { ImportCheck, ImportResult, ShownFact } from "./types.ts";

/** Facts the owner can change or forget. Hindsight's summaries follow from these. */
export const FACTS = ["world", "experience"];

/** What forgetting a fact does not reach. */
export const REMAINS =
  "The original chat messages, notes from background reviews, backups and anything already sent to other services stay as they are. Hindsight stops using the fact, but may keep a record of it in its own database.";

export const MAX_TEXT = 1_000;
const MAX_QUERY = 500;
const MAX_BODY = 16 * 1024;
const ID = /^[\w:.-]{1,200}$/;
const REQUEST_ID = /^[\w-]{8,64}$/;

const PRIVATE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });
const refuse = (error: string, status = 400) => json({ error }, status);

/** Where a fact came from. Each kind of document starts its id with its own name. */
const SOURCES = ["chat", "owner", "import"] as const;

const shown = ({ id, text, mentioned_at, document_id }: Memory): ShownFact => {
  const source = SOURCES.find((name) => document_id?.startsWith(`${name}-`));
  return {
    id,
    text,
    ...(mentioned_at ? { at: mentioned_at } : {}),
    ...(source ? { source } : {}),
    ...(hasSecret(text) ? { secret: true as const } : {}),
  };
};

const SELF = new Set(["i", "me", "my", "mine", "myself", "user", "owner"]);
const ARTICLES = new Set(["the", "a", "an"]);
const VARIANTS = new Map([
  ["am", "be"],
  ["is", "be"],
  ["are", "be"],
  ["has", "have"],
  ["does", "do"],
  ["doesn't", "don't"],
]);
/** Share of words two statements have in common before the owner is asked whether they are the same. */
const SIMILAR = 0.7;

const tokens = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/\(noted [\d-]+\)/g, " ")
    .replace(/\bi'm\b/g, "i am")
    // "C++" and "C#" are not the same thing.
    .match(/[\p{L}\p{M}\p{N}+#]+(?:'\p{L}+)?/gu)
    ?.map((word) => word.replace(/'s$/, "")) ?? [];

/**
 * A statement's words in order, alike whether the owner says it ("I live in Lyon") or Hindsight words it about them
 * ("Owner lives in Lyon"). Empty when there are no words.
 */
export function statementKey(text: string, owner: string): string {
  const names = new Set(tokens(owner));
  return tokens(text)
    .filter((word) => !ARTICLES.has(word))
    .map((word) => {
      if (SELF.has(word) || names.has(word)) return "me";
      return VARIANTS.get(word) ?? (/[^s]s$/.test(word) && word.length > 3 ? word.slice(0, -1) : word);
    })
    .filter((word, i, all) => word !== "me" || all[i - 1] !== "me")
    .join(" ");
}

function similar(a: string, b: string): boolean {
  const [left, right] = [new Set(a.split(" ")), new Set(b.split(" "))];
  const common = left.intersection(right).size;
  return common / (left.size + right.size - common) >= SIMILAR;
}

async function readBody(request: Request): Promise<Record<string, unknown> | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return undefined;
  const text = await request.text();
  if (text.length > MAX_BODY) return undefined;
  try {
    const body: unknown = JSON.parse(text);
    if (body !== null && typeof body === "object" && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // Reported by the caller, like any other body that is not an object.
  }
  return undefined;
}

export function knowledgeRoutes(options: {
  hindsight: Hindsight;
  owner: string;
  ready: () => boolean;
  /** Facts have changed, so an earlier recall is out of date. */
  changed: () => void;
  log: (message: string) => void;
}): NonNullable<PluginParts["routes"]> {
  const { hindsight, owner, ready, changed, log } = options;

  /** Runs an action while Hindsight is reachable. Its errors can quote facts, so they stay out of the log. */
  const online = (action: (request: Request) => Promise<Response>) => async (request: Request) => {
    if (!ready()) return refuse("Long-term memory is offline. Nothing was changed.", 503);
    try {
      return await action(request);
    } catch {
      log("Hindsight did not complete a /knowledge request");
      return refuse("Long-term memory did not answer. Check the list before trying again.", 502);
    }
  };

  const wording = (body: Record<string, unknown> | undefined) => {
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) return refuse("Write what Zorro should know.");
    if (text.length > MAX_TEXT) return refuse(`Keep it under ${MAX_TEXT} characters.`, 413);
    if (hasSecret(text))
      return refuse("This looks like a password, code or account number, so it was not saved.", 422);
    return text;
  };

  const statement = (body: Record<string, unknown> | undefined) => {
    const requestId = body?.requestId;
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId))
      return refuse("Write what Zorro should know.");
    const text = wording(body);
    return text instanceof Response ? text : { text, requestId };
  };

  /** A statement from another assistant. Unlike one typed here, it can be a note about what not to keep. */
  const imported = (body: Record<string, unknown> | undefined) => {
    const text = wording(body);
    if (!(text instanceof Response) && optsOut(text))
      return refuse("This asks not to be remembered, so it was not saved.", 422);
    return text;
  };

  const related = (text: string) => hindsight.recall(text, 2_000, 30_000, FACTS);

  /** Hands a statement to Hindsight and returns the facts it made of it, which can be none. */
  const record = async (text: string, documentId: string, earlier?: Memory[]) => {
    const before = new Set((earlier ?? (await related(text))).map(({ id }) => id));
    try {
      await hindsight.retain(documentId, `${owner}: ${text}`, Date.now(), owner);
    } finally {
      changed();
    }
    return (await related(text)).filter(({ id }) => !before.has(id));
  };

  /**
   * What memory already has on a statement. Its document is named after its words, so importing it again after a lost
   * answer replaces that document instead of adding a second one.
   */
  const lookUp = async (text: string) => {
    const key = statementKey(text, owner);
    const named = key || text;
    const documentId = `import-${createHash("sha256").update(named).digest("hex").slice(0, 32)}`;
    const found = await related(text);
    const keyed = found.map((fact) => ({ fact, key: statementKey(fact.text, owner) }));
    const same = keyed.find(
      (other) => other.fact.document_id === documentId || (key !== "" && other.key === key),
    )?.fact;
    const near = same ? undefined : keyed.find((other) => key !== "" && similar(other.key, key))?.fact;
    return { documentId, found, same, near };
  };

  return {
    "GET /knowledge": () =>
      new Response(PAGE, {
        headers: {
          ...PRIVATE,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": PAGE_POLICY,
        },
      }),

    "GET /knowledge/facts": online(async (request) => {
      const query = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY);
      if (hasSecret(query)) return refuse("Search for the topic instead of the secret itself.", 422);
      const found = await hindsight.recall(
        query || `${owner}: people, preferences, plans, work, home and health`,
        4_000,
        30_000,
        FACTS,
      );
      return json({ facts: found.map(shown) });
    }),

    "POST /knowledge/add": online(async (request) => {
      const input = statement(await readBody(request));
      if (input instanceof Response) return input;
      return json({ stored: (await record(input.text, `owner-${input.requestId}`)).map(shown) });
    }),

    // For /import-memory, one statement at a time. Checking changes nothing.
    "POST /knowledge/check": online(async (request) => {
      const text = imported(await readBody(request));
      if (text instanceof Response) return text;
      const { same, near } = await lookUp(text);
      const match = same ?? near;
      return json({
        status: same ? "known" : near ? "similar" : "new",
        facts: match ? [shown(match)] : [],
      } satisfies ImportCheck);
    }),

    "POST /knowledge/import": online(async (request) => {
      const body = await readBody(request);
      const text = imported(body);
      if (text instanceof Response) return text;
      if (body?.confirm !== true) return refuse("Confirm that Zorro should remember this.", 409);
      const { documentId, found, same } = await lookUp(text);
      if (same) return json({ status: "known", facts: [shown(same)] } satisfies ImportResult);
      const stored = await record(text, documentId, found);
      return json({
        status: stored.length ? "stored" : "unrecorded",
        facts: stored.map(shown),
      } satisfies ImportResult);
    }),

    "POST /knowledge/correct": online(async (request) => {
      const body = await readBody(request);
      const id = body?.id;
      if (typeof id !== "string" || !ID.test(id)) return refuse("Choose the fact to correct.");
      const input = statement(body);
      if (input instanceof Response) return input;
      const stored = (await record(input.text, `owner-${input.requestId}`)).filter((fact) => fact.id !== id);
      // The old fact goes only once something stands in its place.
      if (!stored.length)
        return refuse(
          "Nothing was recorded from that wording, so the old fact is kept. Try a full sentence.",
          409,
        );
      try {
        await hindsight.forget([id]);
      } catch {
        return refuse("The correction is saved, but the old fact is still there. Forget it here.", 502);
      } finally {
        changed();
      }
      return json({ stored: stored.map(shown) });
    }),

    "POST /knowledge/forget": online(async (request) => {
      const body = await readBody(request);
      const given = body?.ids;
      if (
        !Array.isArray(given) ||
        !given.length ||
        given.length > 100 ||
        !given.every((id): id is string => typeof id === "string" && ID.test(id))
      )
        return refuse("Choose the facts to forget.");
      const ids = [...new Set(given)];
      if (body?.confirm !== true)
        return json({ error: "Confirm that these facts should be forgotten.", ids, remains: REMAINS }, 409);
      try {
        await hindsight.forget(ids);
      } finally {
        changed();
      }
      return json({ forgotten: ids, remains: REMAINS });
    }),
  };
}
