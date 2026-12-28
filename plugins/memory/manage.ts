/** The owner's /knowledge page, and its API. What they write here is stored as it is, without asking the model. */
import { createHash } from "node:crypto";
import type { PluginParts } from "../../src/plugin.ts";
import { isLabels, MAX_LABELS, MAX_NAME } from "./archive-format.ts";
import type { Label, Memory } from "./claims.ts";
import { createCleanup, type Derived } from "./cleanup.ts";
import type { NativeMemory } from "./native.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { peopleIn } from "./people.ts";
import { similar, statementKey } from "./runtime-statements.ts";
import { hasSecret, optsOut } from "./screen.ts";
import type { ChatOrigin, ImportCheck, ImportResult, ShownFact } from "./types.ts";

export { statementKey } from "./runtime-statements.ts";

/** What forgetting a fact does not reach. */
export const REMAINS =
  "The original chat messages, notes from background reviews, backups and anything already sent to other services stay as they are.";

export const MAX_TEXT = 1_000;
const MAX_QUERY = 500;
const MAX_BODY = 16 * 1024;
const LISTED = { tokens: 4_000, limit: 100 };
const ID = /^[\w:.-]{1,200}$/;
const REQUEST_ID = /^[\w-]{8,64}$/;
const PLAN = /^[0-9a-f-]{36}$/;

const PRIVATE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
export const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });
export const refuse = (error: string, status = 400) => json({ error }, status);

/** Where a fact came from. Each kind of document starts its id with its own name. */
const SOURCES = ["chat", "owner", "import"] as const;

const shown = (
  { id, text, mentioned_at, document_id, about }: Memory,
  origins?: ReadonlyMap<string, ChatOrigin>,
): ShownFact => {
  const source = SOURCES.find((name) => document_id.startsWith(`${name}-`));
  const origin = origins?.get(document_id);
  return {
    id,
    text,
    ...(mentioned_at ? { at: mentioned_at } : {}),
    ...(source ? { source } : {}),
    ...(origin ? { origin } : {}),
    ...(about?.length ? { about } : {}),
    ...(hasSecret(text) ? { secret: true as const } : {}),
  };
};

export async function readBody(
  request: Request,
  limit = MAX_BODY,
): Promise<Record<string, unknown> | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return undefined;
  const text = await request.text();
  if (text.length > limit) return undefined;
  try {
    const body: unknown = JSON.parse(text);
    if (body !== null && typeof body === "object" && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // Reported by the caller, like any other body that is not an object.
  }
  return undefined;
}

/** The facts a request is about, each once. */
function chosenIds(body: Record<string, unknown> | undefined): string[] | undefined {
  const given = body?.ids;
  return Array.isArray(given) &&
    given.length > 0 &&
    given.length <= 100 &&
    given.every((id): id is string => typeof id === "string" && ID.test(id))
    ? [...new Set(given)]
    : undefined;
}

/** The person or group whose facts are asked for. */
function labelIn(params: URLSearchParams): Label | undefined {
  for (const type of ["person", "group"] as const) {
    const name = params.get(type)?.trim().slice(0, MAX_NAME);
    if (name) return { type, name };
  }
  return undefined;
}

/** Runs an action while the memory files are open. Its errors can quote facts, so they stay out of the log. */
export const whileOpen =
  (memory: NativeMemory, log: (message: string) => void, action: (request: Request) => Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    if (!memory.ready()) return refuse("Long-term memory is offline. Nothing was changed.", 503);
    try {
      return await action(request);
    } catch {
      log(`could not complete ${request.method} ${new URL(request.url).pathname}`);
      return refuse("Long-term memory did not answer. Check the list before trying again.", 502);
    }
  };

export function knowledgeRoutes(options: {
  memory: NativeMemory;
  owner: string;
  /** Facts have changed, so an earlier recall is out of date. */
  changed: () => void;
  /** Where in the chats these documents come from, as far as that is known. */
  origins: (documentIds: string[]) => Promise<ReadonlyMap<string, ChatOrigin>>;
  /** What was made from the same messages. Without it, a plan to forget offers the facts alone. */
  derived?: Derived;
  log: (message: string) => void;
}): NonNullable<PluginParts["routes"]> {
  const { memory, owner, changed, origins, derived, log } = options;
  const online = (action: (request: Request) => Promise<Response>) => whileOpen(memory, log, action);

  const present = async (facts: Memory[]): Promise<ShownFact[]> => {
    // The facts are worth showing without their origins too.
    const known = await origins(facts.map(({ document_id }) => document_id)).catch(() => {
      log("could not trace facts to their chats");
      return undefined;
    });
    return facts.map((fact) => shown(fact, known));
  };

  const cleanup = createCleanup({
    memory,
    present,
    origins,
    ...(derived ? { derived } : {}),
    changed,
    remains: REMAINS,
    log,
  });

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
    return text instanceof Response ? text : { text, documentId: `owner-${requestId}` };
  };

  /** A statement from another assistant. Unlike one typed here, it can be a note about what not to keep. */
  const imported = (body: Record<string, unknown> | undefined) => {
    const text = wording(body);
    if (!(text instanceof Response) && optsOut(text))
      return refuse("This asks not to be remembered, so it was not saved.", 422);
    return text;
  };

  const tell = async (documentId: string, text: string, prior?: Memory) => {
    try {
      return await memory.tell(documentId, text, prior);
    } finally {
      changed();
    }
  };

  /**
   * What memory already has on a statement. Its document is named after its words, so importing it again after a lost
   * answer finds that document instead of adding a second one.
   */
  const lookUp = async (text: string) => {
    const key = statementKey(text, owner);
    const named = key || text;
    const documentId = `import-${createHash("sha256").update(named).digest("hex").slice(0, 32)}`;
    const keyed = (await memory.active()).map((fact) => ({ fact, key: statementKey(fact.text, owner) }));
    const same = keyed.find(
      (other) => other.fact.document_id === documentId || (key !== "" && other.key === key),
    )?.fact;
    const near = same ? undefined : keyed.find((other) => key !== "" && similar(other.key, key))?.fact;
    return { documentId, same, near };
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
      const params = new URL(request.url).searchParams;
      const query = (params.get("q") ?? "").trim().slice(0, MAX_QUERY);
      if (hasSecret(query)) return refuse("Search for the topic instead of the secret itself.", 422);
      return json({ facts: await present(await memory.list(query, LISTED, labelIn(params))) });
    }),

    "GET /knowledge/people": online(async () => json(peopleIn(await memory.active()))),

    // Sets all labels of a fact at once, so sending it again after a lost answer changes nothing more.
    "POST /knowledge/label": online(async (request) => {
      const { id, about } = (await readBody(request)) ?? {};
      if (typeof id !== "string" || !ID.test(id)) return refuse("Choose the fact to label.");
      if (!isLabels(about))
        return refuse(`Name up to ${MAX_LABELS} people and groups, each in at most ${MAX_NAME} characters.`);
      if (about.some(({ name }) => hasSecret(name)))
        return refuse("This looks like a password, code or account number, so it was not saved.", 422);
      const fact = await memory.label(id, about);
      if (fact === "gone")
        return refuse("That fact is not on the list any more. Search for it again, then label it.", 409);
      if (fact === "commented")
        return refuse(
          "You wrote this fact in the log yourself, with a comment on its line. Remove the comment there, then label it.",
          409,
        );
      return json({ stored: await present([fact]) });
    }),

    "POST /knowledge/add": online(async (request) => {
      const input = statement(await readBody(request));
      if (input instanceof Response) return input;
      return json({ stored: await present(await tell(input.documentId, input.text)) });
    }),

    // For /import-memory, one statement at a time. Checking changes nothing.
    "POST /knowledge/check": online(async (request) => {
      const text = imported(await readBody(request));
      if (text instanceof Response) return text;
      const { same, near } = await lookUp(text);
      const match = same ?? near;
      return json({
        status: same ? "known" : near ? "similar" : "new",
        facts: await present(match ? [match] : []),
      } satisfies ImportCheck);
    }),

    "POST /knowledge/import": online(async (request) => {
      const body = await readBody(request);
      const text = imported(body);
      if (text instanceof Response) return text;
      if (body?.confirm !== true) return refuse("Confirm that Zorro should remember this.", 409);
      const { documentId, same } = await lookUp(text);
      if (same) return json({ status: "known", facts: await present([same]) } satisfies ImportResult);
      const stored = await tell(documentId, text);
      return json({
        status: stored.length ? "stored" : "unrecorded",
        facts: await present(stored),
      } satisfies ImportResult);
    }),

    "POST /knowledge/correct": online(async (request) => {
      const body = await readBody(request);
      const id = body?.id;
      if (typeof id !== "string" || !ID.test(id)) return refuse("Choose the fact to correct.");
      const input = statement(body);
      if (input instanceof Response) return input;
      const records = await memory.all();
      const prior = records.find((fact) => fact.id === id);
      // The answer to this very correction was lost, and it is sent again.
      const done = records.filter(
        (fact) => fact.document_id === input.documentId && fact.supersedes === id && fact.status === "active",
      );
      if (prior && done.length) return json({ stored: await present(done) });
      if (prior?.status !== "active")
        return refuse("That fact is not on the list any more. Search for it again, then correct it.", 409);
      if (prior.text === input.text) return json({ stored: await present([prior]) });
      const stored = await tell(input.documentId, input.text, prior);
      if (!stored.length)
        return refuse(
          "Nothing was recorded from that wording, so the old fact is kept. Try a full sentence.",
          409,
        );
      return json({ stored: await present(stored) });
    }),

    "POST /knowledge/forget": online(async (request) => {
      const body = await readBody(request);
      const ids = chosenIds(body);
      if (!ids) return refuse("Choose the facts to forget.");
      if (body?.confirm !== true)
        return json({ error: "Confirm that these facts should be forgotten.", ids, remains: REMAINS }, 409);
      try {
        await memory.forget(ids);
      } finally {
        changed();
      }
      return json({ forgotten: ids, remains: REMAINS });
    }),

    // The same in two steps, where the owner first sees all that would go and what stays. Planning changes nothing.
    "POST /knowledge/forget/plan": online(async (request) => {
      const ids = chosenIds(await readBody(request));
      if (!ids) return refuse("Choose the facts to forget.");
      const { status, body } = await cleanup.plan(ids);
      return json(body, status);
    }),

    "POST /knowledge/forget/confirm": online(async (request) => {
      const input = await readBody(request);
      const plan = input?.plan;
      if (typeof plan !== "string" || !PLAN.test(plan)) return refuse("Choose the plan to carry out.");
      if (input?.confirm !== true) return refuse("Confirm that this plan should be carried out.", 409);
      const { status, body } = await cleanup.confirm(plan);
      return json(body, status);
    }),
  };
}
