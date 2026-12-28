/**
 * Forgetting in two steps: a plan that shows exactly what would go, and a confirmation of that very plan. A plan is
 * held in this process only, as ids and hashes, so it never outlives a restart and holds no words of a fact.
 */
import { randomUUID } from "node:crypto";
import { digestOf, keyOf } from "./archive-format.ts";
import type { Memory } from "./claims.ts";
import type { NativeMemory } from "./native.ts";
import type { ChatOrigin, ShownFact } from "./types.ts";

/** `facts` is what is meant unless the owner picks the other one, which also takes entries made from the same messages. */
export type Scope = "facts" | "facts-and-derived";

/** An entry of a background review that cites a message one of the facts was learned from. */
export type DerivedItem = { id: string; kind: string; title: string; href: string };

/** Something that is connected to the facts and stays. Only what it is called and where to find it. */
export type Trace = {
  kind: "message" | "fact" | "skill" | "old-note" | "started-idea" | "commitment" | "old-memory";
  title: string;
  href?: string;
  /** Only of another fact, which can be chosen for a plan as well. */
  id?: string;
};

export type Linked = { items: DerivedItem[]; digest: string; traces: Trace[] };

/** What background reviews and other plugins hold that names the messages behind a fact as its source. */
export interface Derived {
  /** Changes nothing. */
  find(evidence: readonly string[]): Promise<Linked>;
  /** Removes exactly what `find` listed, all at once. Undefined, and nothing removed, when that is different by now. */
  remove(evidence: readonly string[], digest: string): Promise<string[] | undefined>;
}

export type Result = { status: number; body: Record<string, unknown> };

type Offer = {
  /** The facts that were chosen, and all that go: the same words can be written down more than once. */
  ids: string[];
  all: string[];
  digest: string;
  evidence: string[];
  derivedDigest?: string;
  expiresAt: number;
  taken?: { scope: Scope; outcome: Promise<Result> };
};

export const PLAN_LIFETIME = 10 * 60_000;
const MAX_PLANS = 40;
const MAX_TRACES = 50;

const EFFECTS: Record<Scope, string> = {
  facts:
    "Only these facts are removed, for good: from the memory files, and lines that repeat them from both standing pages. Entries in Feed, Ideas and Reflections stay.",
  "facts-and-derived":
    "These facts are removed for good, and so are the listed entries with your hearts and dismissals of them. Later reviews no longer use the messages behind these facts. This is not the same as dismissing an entry, which only hides it and can be undone.",
};

const DERIVED_REMAINS =
  "The original chat messages, files, jobs, backups and anything already sent to other services stay as they are.";

/** Said with every plan, because Zorro cannot look there. */
const LIMITS = [
  "Copies from the memory service used before, and backups of it, are not searched or changed.",
  "Only entries that name the same message as their source are found. One that says the same for another reason is not.",
];

const CHANGED = "This is not what the plan showed any more, so nothing was removed. Make a new plan.";

const refusal = (status: number, error: string): Result => ({ status, body: { error } });
const hashOf = (...parts: unknown[]) => digestOf(JSON.stringify(parts));

export function createCleanup(options: {
  memory: Pick<NativeMemory, "all" | "forget">;
  present(facts: Memory[]): Promise<ShownFact[]>;
  origins(documentIds: string[]): Promise<ReadonlyMap<string, ChatOrigin>>;
  /** Without this, plans are for facts alone. */
  derived?: Derived;
  /** Facts have changed, so an earlier recall is out of date. */
  changed(): void;
  /** What forgetting facts does not reach. */
  remains: string;
  log(message: string): void;
}) {
  const { memory, present, origins, derived, changed, remains, log } = options;
  const plans = new Map<string, { offer: Offer; scope: Scope }>();
  const remainsOf = (scope: Scope) => (scope === "facts" ? remains : DERIVED_REMAINS);

  /** The facts as they are now. Undefined when one of them is unknown or forgotten. */
  const look = async (ids: readonly string[]) => {
    const wanted = new Set(ids);
    const records = (await memory.all()).filter(({ status }) => status !== "forgotten");
    const chosen = records.filter(({ id }) => wanted.has(id));
    if (chosen.length !== wanted.size) return undefined;
    const words = new Set(chosen.map(({ text }) => keyOf(text)));
    const repeats = records.filter(({ id, text }) => !wanted.has(id) && words.has(keyOf(text)));
    const all = [...chosen, ...repeats];
    const states = all
      .map(({ id, text, status, evidence }) => [id, text, status, ...evidence])
      .sort(([a], [b]) => (a! < b! ? -1 : 1));
    return { records, chosen, repeats, all, digest: hashOf("facts", states) };
  };

  /** Earlier and later versions of the facts. A correction keeps the old one as history, and so does this. */
  const versions = (records: readonly Memory[], all: readonly Memory[]): Trace[] => {
    const ids = new Set(all.map(({ id }) => id));
    const replaced = new Set(all.map(({ supersedes }) => supersedes));
    return records.flatMap(({ id, supersedes }): Trace[] => {
      if (ids.has(id)) return [];
      if (replaced.has(id)) return [{ kind: "fact", id, title: "An earlier version, kept as history" }];
      if (supersedes !== undefined && ids.has(supersedes))
        return [{ kind: "fact", id, title: "The version that replaced it" }];
      return [];
    });
  };

  const messages = async (evidence: readonly string[]): Promise<Trace[]> => {
    const entries = evidence.filter((id) => /^\d{1,15}$/.test(id));
    if (!entries.length) return [];
    try {
      const found = await origins(entries.map((id) => `chat-${id}`));
      return [...found.values()].map(
        ({ label, href }): Trace => ({
          kind: "message",
          title: label,
          ...(href ? { href } : {}),
        }),
      );
    } catch {
      log("could not trace facts to their chats");
      return [];
    }
  };

  const findDerived = async (evidence: readonly string[]) => {
    try {
      return await derived?.find(evidence);
    } catch {
      log("could not look for entries made from the same messages");
      return undefined;
    }
  };

  const keep = (offer: Offer, scope: Scope): string => {
    const plan = randomUUID();
    plans.set(plan, { offer, scope });
    return plan;
  };

  /** Shows what would go, with a plan to confirm for each choice. Nothing is written anywhere. */
  const plan = async (ids: string[]): Promise<Result> => {
    const found = await look(ids);
    if (!found)
      return refusal(
        409,
        "Not all of these facts are in memory any more. Search for them again, then choose.",
      );
    const { records, chosen, repeats, all, digest } = found;
    const evidence = [...new Set(all.flatMap((fact) => fact.evidence))].sort();
    const [linked, said, facts, again] = await Promise.all([
      findDerived(evidence),
      messages(evidence),
      present(chosen),
      present(repeats),
    ]);
    const reachable = [...versions(records, all), ...said, ...(linked?.traces ?? [])];

    const now = Date.now();
    for (const [key, { offer }] of plans) if (offer.expiresAt <= now) plans.delete(key);
    const offer: Offer = {
      ids,
      all: all.map(({ id }) => id),
      digest,
      evidence,
      ...(linked?.items.length ? { derivedDigest: linked.digest } : {}),
      expiresAt: now + PLAN_LIFETIME,
    };
    const choice = (scope: Scope, shownDigest: string) => ({
      scope,
      plan: keep(offer, scope),
      digest: shownDigest,
      effect: EFFECTS[scope],
      remains: remainsOf(scope),
    });
    const body = {
      ...choice("facts", digest),
      permanent: true,
      expiresAt: offer.expiresAt,
      facts,
      repeats: again,
      derived: {
        /** False when nobody could look, which is not the same as nothing found. */
        checked: linked !== undefined,
        items: linked?.items ?? [],
        ...(offer.derivedDigest === undefined
          ? {}
          : {
              option: choice("facts-and-derived", hashOf("facts-and-derived", digest, offer.derivedDigest)),
            }),
      },
      reachable: reachable.slice(0, MAX_TRACES),
      moreReachable: Math.max(0, reachable.length - MAX_TRACES),
      limits: LIMITS,
    };
    for (const key of plans.keys()) {
      if (plans.size <= MAX_PLANS) break;
      plans.delete(key);
    }
    return { status: 200, body };
  };

  /** Which of the facts are gone, and which are not. Undefined when the files cannot be read. */
  const tally = async (ids: readonly string[]) => {
    const records = await memory.all().catch(() => undefined);
    if (!records) return undefined;
    const there = new Set(records.filter(({ status }) => status !== "forgotten").map(({ id }) => id));
    return { forgotten: ids.filter((id) => !there.has(id)), left: ids.filter((id) => there.has(id)) };
  };

  /**
   * Entries first, facts last: the facts say which messages the entries were made from. So after a crash in between, a
   * new plan still finds all that is left. A forgetting cut short is finished by the archive when it next opens.
   */
  const carryOut = async (offer: Offer, scope: Scope): Promise<Result> => {
    let removed: string[] = [];
    try {
      if ((await look(offer.ids))?.digest !== offer.digest) return refusal(409, CHANGED);
      if (scope === "facts-and-derived") {
        const done = await derived?.remove(offer.evidence, offer.derivedDigest ?? "");
        if (!done) return refusal(409, CHANGED);
        removed = done;
      }
    } catch {
      log("could not start a confirmed forgetting");
      return refusal(502, "No fact was forgotten. Make a new plan to see what is there, then try again.");
    }
    try {
      await memory.forget(offer.all);
    } catch {
      log("could not finish a confirmed forgetting");
      return {
        status: 502,
        body: {
          error: "Not everything was forgotten. Make a new plan for what is left.",
          scope,
          ...(await tally(offer.all)),
          derivedRemoved: removed,
        },
      };
    } finally {
      changed();
    }
    return {
      status: 200,
      body: { scope, forgotten: offer.all, derivedRemoved: removed, remains: remainsOf(scope) },
    };
  };

  /** Carries out a plan once. Confirming it again, such as after a lost answer, gives the same answer and does nothing. */
  const confirm = async (key: string): Promise<Result> => {
    const held = plans.get(key);
    if (!held || (!held.offer.taken && held.offer.expiresAt <= Date.now()))
      return refusal(410, "This plan has expired or is not known. Make a new one.");
    const { offer, scope } = held;
    if (offer.taken && offer.taken.scope !== scope)
      return refusal(409, "The other choice of this plan was confirmed already. Make a new plan.");
    offer.taken ??= { scope, outcome: carryOut(offer, scope) };
    return offer.taken.outcome;
  };

  return { plan, confirm };
}
