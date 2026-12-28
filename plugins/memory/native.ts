/**
 * Long-term memory in Markdown files: what the plugin does with the archive, the model and the search. The files are the
 * only source. Everything here reads them through the archive, so an edit by hand counts like one made by Zorro.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { Zorro } from "../../src/plugin.ts";
import { Archive } from "./archive.ts";
import { labelKey } from "./archive-format.ts";
import type { Ask, Claim, Evidence, Label, Memory, Page, Standing } from "./claims.ts";
import { extract as extractClaims } from "./extract.ts";
import { reconcile as reconcilePage } from "./reconcile.ts";
import { retrieve } from "./retrieval.ts";
import { stillThere, windows } from "./runtime-evidence.ts";
import { asData, withoutGone } from "./runtime-statements.ts";
import { choosePage, fingerprint, GAP, STANDING, Upkeep } from "./runtime-upkeep.ts";
import { hasSecret } from "./screen.ts";

/** Characters of each standing page that go along with a request. */
const MAX_STANDING = 3_000;
/** How long a search waits for embeddings before it goes by the words alone. */
const EMBED_LIMIT = 5_000;
/** The wait after a failed request to the model, which doubles each time. */
const FIRST_PAUSE = 30_000;
const LONGEST_PAUSE = 30 * 60_000;

/** What went wrong, without the message: it can quote facts, and this is logged and shown. */
export const cause = (error: unknown) => {
  const { name, code } = (error instanceof Error ? error : new Error()) as NodeJS.ErrnoException;
  return typeof code === "string" && /^\w{1,40}$/.test(code) ? `${name} ${code}` : name;
};

export type NativeOptions = {
  ask: Ask;
  log: (message: string) => void;
  /** Ends requests to the model when Zorro stops. */
  signal: AbortSignal;
  embed?: (texts: string[]) => Promise<number[][]>;
  archive?: Pick<Archive, "open" | "records" | "append" | "label" | "page" | "promote" | "forget" | "close">;
  extract?: typeof extractClaims;
  reconcile?: typeof reconcilePage;
  now?: () => number;
};

export type Search = { tokens: number; limit: number };
export type PageEdit = { file: Standing; digest: string; text: string };
export type NativeMemory = ReturnType<typeof createNative>;

export function createNative(zorro: Zorro, options: NativeOptions) {
  const { ask, log, signal, embed } = options;
  const { extract = extractClaims, reconcile = reconcilePage, now = Date.now } = options;
  const { owner, timezone } = zorro.config;
  const archive = options.archive ?? new Archive(zorro.home, timezone, now);

  let ready = false;
  let lastError: string | undefined;
  let failures = 0;
  let pausedUntil = 0;
  let nextLook = 0;
  let shown: { key: string; text: string | undefined } | undefined;

  const isActive = ({ status }: Memory) => status === "active";
  /** One that looks like a secret, such as from a file edited by hand, is for the owner's eyes only. */
  const isUsable = (item: Memory) => isActive(item) && !hasSecret(item.text);
  const all = () => archive.records();
  const active = async () => (await all()).filter(isActive);
  const usable = async () => (await all()).filter(isUsable);

  const failed = (what: string, error: unknown) => {
    if (signal.aborted) return;
    lastError = `${what}: ${cause(error)}`;
    pausedUntil = now() + Math.min(FIRST_PAUSE * 2 ** failures, LONGEST_PAUSE);
    failures++;
  };
  const succeeded = () => {
    lastError = undefined;
    failures = 0;
    pausedUntil = 0;
  };

  /** Embeddings only help. When they fail or take too long, the words decide. */
  const find = async (items: Memory[], queries: string[], { tokens, limit }: Search): Promise<Memory[]> => {
    if (!items.length) return [];
    const bounds = { tokens, limit, now: now(), timeZone: timezone };
    if (embed) {
      const late = new AbortController();
      try {
        return await Promise.race([
          retrieve(items, queries, { ...bounds, embed }),
          wait(EMBED_LIMIT, undefined, { signal: late.signal }).then(() => {
            throw new DOMException("Too slow", "TimeoutError");
          }),
        ]);
      } catch (error) {
        log(`searching without embeddings: ${cause(error)}`);
      } finally {
        late.abort();
      }
    }
    return retrieve(items, queries, bounds);
  };

  const pageOf = async (file: Standing) => archive.page(file);
  const pages = async (): Promise<Page[]> => Promise.all(STANDING.map(pageOf));

  /** Whether a text holds a secret. The ids and URIs it cites are long and random, but none. */
  const holdsSecret = (text: string, records: readonly Memory[]) => {
    let bare = text;
    for (const { id, uri } of records) bare = bare.replaceAll(uri, "").replaceAll(id, "");
    return bare.split("\n").some(hasSecret);
  };

  /** Takes facts that no longer hold off the standing pages at once, without waiting for the model. */
  const scrub = async (gone: Memory[]) => {
    if (!gone.length) return;
    const ids = new Set(gone.map(({ id }) => id));
    const live = (await active()).filter(({ id }) => !ids.has(id));
    for (const file of STANDING) {
      // Once more when the page changed in between.
      for (let attempt = 0; ; attempt++) {
        const page = await pageOf(file);
        const text = withoutGone(page.text, gone, live, owner);
        if (text === page.text || (await archive.promote(page, text, [], now()))) break;
        if (attempt) throw new Error("A standing page kept changing");
      }
    }
  };

  const forget = async (ids: string[]) => {
    const wanted = new Set(ids);
    const gone = (await all()).filter(({ id }) => wanted.has(id));
    if (gone.length !== wanted.size) throw new Error("Some facts are not in memory");
    await archive.forget([...wanted]);
    if ((await active()).some(({ id }) => wanted.has(id))) throw new Error("Some facts are still in use");
    await scrub(gone);
  };

  /** What of the model's answer is kept: facts the owner's present messages support, and that hold no secret. */
  const accept = (claims: Claim[], evidence: Evidence[], there: Set<string>, live: Memory[]) => {
    const owners = new Set(evidence.filter(({ speaker }) => speaker === "owner").map(({ id }) => id));
    return claims.flatMap(({ supersedes, ...claim }): Claim[] => {
      const supported =
        claim.evidence.length > 0 &&
        claim.evidence.every((id) => there.has(id)) &&
        claim.evidence.some((id) => owners.has(id));
      if (!supported || hasSecret(claim.text) || hasSecret(claim.quote)) return [];
      const prior = live.find(({ id }) => id === supersedes);
      return [prior ? { ...claim, supersedes: prior.id } : claim];
    });
  };

  const learnFrom = async (documentId: string, evidence: Evidence[], at: number) => {
    const known = (await all()).filter(({ document_id }) => document_id === documentId);
    if (known.length) {
      // A retry after the facts were already written. What rested on a message removed since goes.
      const given = new Set(evidence.map(({ id }) => id));
      const lost = known.filter((item) => isActive(item) && item.evidence.some((id) => !given.has(id)));
      if (lost.length) await forget(lost.map(({ id }) => id));
      return;
    }
    const said = evidence.filter(({ speaker }) => speaker === "owner").map(({ text }) => text);
    if (!said.length) return;
    const previous = await retrieve(await usable(), said, {
      mode: "messages",
      tokens: 3_000,
      limit: 40,
      now: now(),
      timeZone: timezone,
    });
    const claims: Claim[] = [];
    for (const portion of windows(evidence))
      claims.push(...(await extract(portion, previous, ask, signal, timezone)));
    signal.throwIfAborted();
    const there = await stillThere(zorro, evidence);
    const live = await active();
    const accepted = accept(claims, evidence, there, live);
    if (accepted.length) await archive.append(documentId, accepted, at);
    const replaced = new Set(accepted.map(({ supersedes }) => supersedes));
    await scrub(live.filter(({ id }) => replaced.has(id)));
  };

  return {
    ready: () => ready,
    all,
    active,

    /** Opens the files. A failure leaves memory offline, and the next attempt may do better. */
    async open(): Promise<boolean> {
      if (ready) return true;
      try {
        await archive.open();
        ready = true;
        lastError = undefined;
      } catch (error) {
        lastError = `open: ${cause(error)}`;
      }
      return ready;
    },
    async close(): Promise<void> {
      if (!ready) return;
      ready = false;
      await archive.close();
    },

    /** Facts for the model. */
    search: async (queries: string[], bounds: Search) => find(await usable(), queries, bounds),
    /**
     * Facts for the owner, who also sees those that look like a secret. These are never handed to embeddings. With a
     * label, only the facts that have it.
     */
    async list(query: string, bounds: Search, label?: Label): Promise<Memory[]> {
      const key = label && labelKey(label);
      const items = (await active()).filter(
        ({ about }) => key === undefined || about?.some((other) => labelKey(other) === key),
      );
      if (!query)
        return items.toSorted((a, b) => (a.mentioned_at < b.mentioned_at ? 1 : -1)).slice(0, bounds.limit);
      const secret = items.filter((item) => !isUsable(item));
      const rest = items.filter(isUsable);
      const byWords = (some: Memory[]) =>
        retrieve(some, [query], { ...bounds, now: now(), timeZone: timezone });
      // Embeddings keep vectors for the facts of the last search only, so a part of them goes by the words.
      const found = key === undefined ? await find(rest, [query], bounds) : await byWords(rest);
      // The search is the model's too, so it leaves labels out.
      const labels = new Map(items.map(({ id, about }) => [id, about]));
      return [...found, ...(secret.length ? await byWords(secret) : [])]
        .slice(0, bounds.limit)
        .map((item) => {
          const about = labels.get(item.id);
          return about ? { ...item, about } : item;
        });
    },
    /** Sets the people and groups a fact is about. Only the owner does this. */
    label: (id: string, about: Label[]) => archive.label(id, about),
    /** Those of the facts that still hold in the same words, as they are now. */
    async current(items: readonly Memory[]): Promise<Memory[]> {
      if (!items.length) return [];
      const held = new Map((await usable()).map((item) => [item.id, item]));
      return items.flatMap(({ id, text }) => {
        const item = held.get(id);
        return item?.text === text ? [item] : [];
      });
    },

    /**
     * Writes down what the owner states themselves, word for word and without the model. The same document sent again
     * gives the same facts. A correction puts its fact in the place of the prior one, which stays as history.
     */
    async tell(documentId: string, text: string, prior?: Memory): Promise<Memory[]> {
      const earlier = prior ? [] : (await active()).filter((item) => item.document_id === documentId);
      if (earlier.length) return earlier;
      const line = text.replace(/\s+/g, " ").trim();
      const claim: Claim = {
        text: line,
        kind: prior ? "correction" : "fact",
        salience: "high",
        confidence: 1,
        quote: line,
        evidence: [documentId],
        ...(prior ? { supersedes: prior.id } : {}),
      };
      const stored = (await archive.append(documentId, [claim], now())).filter(isActive);
      if (prior && stored.length) {
        const kept = (await active()).some(({ id }) => id === prior.id);
        if (kept) throw new Error("The prior fact is still in use");
        await scrub([prior]);
      }
      return stored;
    },
    /** Fails unless every fact is known, and out of use afterwards. */
    forget,

    /** Learns from a batch of chat. The learner sends it again until this succeeds. */
    async capture(documentId: string, evidence: Evidence[], at: number): Promise<void> {
      try {
        await learnFrom(documentId, evidence, at);
        await zorro.harness.commit(async (tx) => {
          (await tx.doc(Upkeep)).lastCaptureAt = now();
        }, zorro.ctx);
      } catch (error) {
        failed("learning", error);
        throw error;
      }
      succeeded();
    },
    /** Whether the model failed lately, so that a pass would most likely be wasted. */
    paused: () => now() < pausedUntil,

    /** Lets the model bring one standing page up to date, when that is worth a request. */
    async upkeep(): Promise<void> {
      if (now() < nextLook) return;
      const facts = await usable();
      const looks = (await zorro.harness.snapshot(Upkeep, zorro.ctx))?.pages ?? {};
      const file = choosePage(facts, looks, now());
      if (!file) return;
      nextLook = now() + GAP;
      const seen = fingerprint(facts);
      try {
        const page = await pageOf(file);
        const next = await reconcile(page, facts, ask, now(), signal);
        signal.throwIfAborted();
        // A fact was corrected or forgotten while the model worked, so its page may still hold it.
        if (fingerprint(await usable()) !== seen) return;
        if (next && next.text !== page.text) {
          if (holdsSecret(next.text, await all())) throw new Error("The page would hold a secret");
          // The demoted lines go to the dated source, so what leaves the page is not lost.
          if (!(await archive.promote(page, next.text, next.demoted, now()))) return;
          log(`brought ${file} up to date`);
        }
        const look = { seen: fingerprint(await usable()), at: now() };
        await zorro.harness.commit(async (tx) => {
          const state = await tx.doc(Upkeep);
          state.pages ??= {};
          state.pages[file] = look;
        }, zorro.ctx);
      } catch (error) {
        failed("upkeep", error);
        nextLook = Math.max(nextLook, pausedUntil);
        throw error;
      }
      succeeded();
    },

    pages,
    /** The owner's own version of a page, unless the page changed since they read it. */
    async edit({ file, digest, text }: PageEdit): Promise<"saved" | "changed" | "secret"> {
      if (holdsSecret(text, await all())) return "secret";
      const page = await pageOf(file);
      if (page.digest !== digest) return "changed";
      return (await archive.promote(page, text, [], now())) ? "saved" : "changed";
    },

    /** Both standing pages for the model, cut to size, without anything corrected, expired, forgotten or secret. */
    async standing(): Promise<string | undefined> {
      const [records, current] = await Promise.all([all(), pages()]);
      const states = records.map(({ id, status, text }) => [id, status, text]);
      const key = JSON.stringify([current.map(({ digest }) => digest), states]);
      if (shown?.key === key) return shown.text;
      const live = records.filter(isActive);
      const gone = records.filter((item) => !isActive(item));
      const parts = current.flatMap(({ file, text }) => {
        let kept = "";
        for (const line of asData(withoutGone(text, gone, live, owner)).split("\n")) {
          if (holdsSecret(line, records)) continue;
          if (kept.length + line.length > MAX_STANDING) break;
          kept += `${line}\n`;
        }
        return kept.trim() ? [`[${file}]\n${kept.trim()}`] : [];
      });
      shown = { key, text: parts.length ? parts.join("\n\n") : undefined };
      return shown.text;
    },

    async status() {
      const state = await zorro.harness.snapshot(Upkeep, zorro.ctx);
      const facts = ready
        ? await active().catch((error) => {
            lastError = `reading: ${cause(error)}`;
            return [];
          })
        : [];
      return {
        ready,
        enabled: true,
        claims: facts.length,
        mode: embed ? "hybrid" : "lexical",
        ...(state?.lastCaptureAt === undefined ? {} : { lastCaptureAt: state.lastCaptureAt }),
        ...(lastError === undefined ? {} : { lastError }),
      };
    },
  };
}
