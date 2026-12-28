/**
 * The owner's long-term memory: Markdown files they can read and edit. Facts are only ever added to the dated sources in
 * memory/; MEMORY.md and USER.md are short standing pages made from them. There is no index or database beside these.
 * Forgetting is the one thing that takes words out of a source.
 */
import { calendar } from "../usage/ledger.ts";
import { Changed, Files } from "./archive-files.ts";
import {
  ArchiveError,
  bare,
  blockOf,
  checkClaim,
  claimId,
  clean,
  demotionId,
  digestOf,
  FOLDER,
  formatLine,
  isDocument,
  isLabels,
  isTime,
  keyOf,
  parseSource,
  STANDING,
  tidyLabels,
} from "./archive-format.ts";
import { bury, matcher, withoutTraces } from "./archive-scrub.ts";
import { byText, fold, type Source, type State } from "./archive-state.ts";
import type { Claim, Label, Memory, Page, Standing } from "./claims.ts";
import { holds, relabel } from "./people.ts";

/** Ids that are being forgotten, and nothing else. It is there only until all their words are gone. */
const PENDING = `${FOLDER}/.forget.json`;
const MAX_CLAIMS = 500;
const MAX_PAGE = 64 * 1024;
const ATTEMPTS = 5;

/** These facts, without those that were forgotten. */
const shown = ({ records }: State, ids: Iterable<string>): Memory[] =>
  [...ids].flatMap((id) => {
    const record = records.get(id);
    return record && record.status !== "forgotten" ? [record] : [];
  });

/** Whether a page would say anew what has ended or was forgotten. What it says already is not held against it. */
function revives(state: State, current: string, next: string): boolean {
  const before = new Set(current.split("\n").map((line) => keyOf(bare(line))));
  const known = byText(state);
  return next.split("\n").some((line) => {
    const key = keyOf(bare(line));
    if (!key || before.has(key)) return false;
    const record = known.get(key);
    return record ? record.status !== "active" : state.blocks.has(blockOf(key));
  });
}

export class Archive {
  private readonly files: Files;
  private readonly dayOf: (at: number) => string;
  private readonly now: () => number;
  private parsed: ReadonlyMap<string, Source> = new Map();
  /** The end of the queue. One operation runs at a time, so none sees another half done. */
  private queue: Promise<unknown> = Promise.resolve();
  private opened = false;
  private closed = false;
  /** Goes up when something is forgotten. A page read before that may have led to a text that still says it. */
  private epoch = 0;
  private readonly issued = new WeakMap<Page, number>();

  constructor(home: string, timezone: string, now = () => Date.now()) {
    this.files = new Files(home);
    this.dayOf = calendar(timezone);
    this.now = now;
  }

  /** Clears up after a crash, and finishes a forgetting that it cut short. */
  async open(): Promise<void> {
    await this.enqueue(async () => {
      if (this.closed) throw new ArchiveError("The archive is closed");
      await this.files.prepare();
      await this.finishForgetting();
      this.opened = true;
    });
  }

  /** Every fact, whatever its status, oldest first. */
  async records(): Promise<Memory[]> {
    return this.exclusive(async () =>
      [...(await this.load()).records.values()].sort(
        (a, b) =>
          Date.parse(a.mentioned_at) - Date.parse(b.mentioned_at) ||
          (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line),
      ),
    );
  }

  /**
   * Records what a document says and returns those facts, new or known. A document counts once: given again, whatever
   * its claims are by then, it changes nothing and returns what is left of its facts.
   */
  async append(documentId: string, claims: Claim[], at: number): Promise<Memory[]> {
    if (!isDocument(documentId)) throw new ArchiveError("A document id is not valid");
    if (!isTime(at)) throw new ArchiveError("A time is not valid");
    if (claims.length > MAX_CLAIMS) throw new ArchiveError("A document has too many claims");
    const checked = claims.map(checkClaim);
    return this.exclusive(() =>
      this.retrying(async () => {
        const state = await this.load();
        const done = state.documents.get(documentId);
        if (done) return shown(state, done);
        const { lines, ids } = this.entriesFor(state, documentId, checked, at);
        await this.log(state, lines, at);
        return shown(await this.load(), ids);
      }),
    );
  }

  private entriesFor(state: State, doc: string, claims: readonly Claim[], at: number) {
    const known = byText(state);
    const lines: string[] = [];
    const ids = new Set<string>();
    const ended = new Set<string>();
    const fresh = new Map<string, string>();
    for (const [index, { text, ...claim }] of claims.entries()) {
      const target = claim.supersedes === undefined ? undefined : state.records.get(claim.supersedes);
      if (claim.supersedes !== undefined && !target)
        throw new ArchiveError("A claim supersedes a fact that does not exist");
      // Said before the owner had it forgotten, and only learned from now.
      if (at <= (state.blocks.get(blockOf(text)) ?? -1)) continue;

      const key = keyOf(text);
      const same = known.get(key);
      const lastSaid = same ? (state.said.get(same.id) ?? 0) : 0;
      const outdated = target !== undefined && (state.said.get(target.id) ?? 0) > at;
      if (target && !outdated && target.id !== same?.id) ended.add(target.id);

      const repeated = fresh.get(key);
      if (repeated !== undefined) {
        ids.add(repeated);
        continue;
      }
      if (same?.status === "active" && !ended.has(same.id)) {
        if (same.validUntil === claim.validUntil) {
          lines.push(formatLine({ op: "seen", id: same.id, doc, at }));
          ids.add(same.id);
          continue;
        }
        if (at < lastSaid) {
          ids.add(same.id);
          continue;
        }
        // The same words, but true for another time: the newest statement counts.
        ended.add(same.id);
        claim.supersedes ??= same.id;
      } else if (same && at <= Math.max(lastSaid, state.ended.get(same.id) ?? 0)) {
        // An old document does not bring back what has ended since.
        ids.add(same.id);
        continue;
      }

      const id = claimId(doc, index);
      if (outdated) {
        // The fact it would replace was said later, so this one is history from the start.
        delete claim.supersedes;
        ended.add(id);
      }
      // What replaces a fact keeps its labels, until the owner changes them.
      claim.about ??= state.records.get(claim.supersedes ?? "")?.about;
      lines.push(formatLine({ op: "claim", id, doc, at, ...claim }, text));
      fresh.set(key, id);
      ids.add(id);
    }
    lines.push(formatLine({ op: "done", doc, at, ids: [...ids], ended: [...ended] }));
    return { lines, ids };
  }

  /**
   * Sets whom a fact in use is about, in the line of the fact itself, and returns it. Nothing changes when it is no
   * longer in use, or is a note that has a comment of the owner's own.
   */
  async label(id: string, about: Label[]): Promise<Memory | "gone" | "commented"> {
    if (!isLabels(about)) throw new ArchiveError("A label is not valid");
    const labels = tidyLabels(about);
    return this.exclusive(() =>
      this.retrying(async () => {
        const { records, sources } = await this.load();
        if (records.get(id)?.status !== "active") return "gone";
        const [found, ...others] = [...sources].filter(([, source]) => holds(source, id));
        // Two files cannot be replaced at once, and an id with two contents would make the archive unreadable.
        if (!found || others.length) throw new ArchiveError("A fact is in more than one file");
        const [path, source] = found;
        const next = relabel(source, id, labels);
        if (next === undefined) return "commented";
        if (next !== source.text) await this.files.replace(path, source.text, next);
        return (await this.load()).records.get(id) ?? "gone";
      }),
    );
  }

  async page(file: Standing): Promise<Page> {
    this.checkStanding(file);
    return this.exclusive(async () => {
      const text = (await this.files.read(file)) ?? "";
      const page = { file, text, digest: digestOf(text) };
      this.issued.set(page, this.epoch);
      return page;
    });
  }

  /**
   * Replaces a standing page, unless it is no longer the one that `page` was read from. Lines that leave it are put in
   * the dated source first, once. False means that nothing was replaced: read the page again and start over.
   */
  async promote(page: Page, next: string, demoted: string[], at: number): Promise<boolean> {
    this.checkStanding(page.file);
    if (!isTime(at)) throw new ArchiveError("A time is not valid");
    if (Buffer.byteLength(next) > MAX_PAGE) throw new ArchiveError(`${page.file} would be too long`);
    return this.exclusive(async () => {
      if ((this.issued.get(page) ?? this.epoch) !== this.epoch) return false;
      const current = await this.files.read(page.file);
      if (digestOf(current ?? "") !== page.digest) return false;
      if (revives(await this.load(), current ?? "", next)) return false;
      await this.retrying(async () => {
        const state = await this.load();
        const lines = new Map<string, string>();
        for (const line of demoted) {
          const text = clean(bare(line));
          const id = demotionId(page, text);
          if (!text || state.demotions.has(id) || state.blocks.has(blockOf(text))) continue;
          lines.set(id, formatLine({ op: "demoted", id, file: page.file, at }, text));
        }
        await this.log(state, [...lines.values()], at);
      });
      if (next === (current ?? "")) return true;
      try {
        await this.files.replace(page.file, current, next);
        return true;
      } catch (error) {
        if (error instanceof Changed) return false;
        throw error;
      }
    });
  }

  /**
   * Takes the words of these facts out of the sources and both standing pages. Fails without changing anything when an
   * id is unknown. When it fails later on, the next `forget` or `open` finishes it.
   */
  async forget(ids: string[]): Promise<void> {
    await this.exclusive(async () => {
      const { records } = await this.load();
      const wanted = new Set(ids);
      const unknown = [...wanted].filter((id) => !records.has(id)).length;
      if (unknown) throw new ArchiveError(`${unknown} of ${wanted.size} facts do not exist`);
      const live = [...wanted].filter((id) => records.get(id)!.status !== "forgotten");
      if (live.length) {
        // The same words can be there more than once, as a fact that ended and was true again later.
        const keys = new Set(live.map((id) => keyOf(records.get(id)!.text)));
        const all = new Set(await this.pending());
        for (const { id, text, status } of records.values())
          if (status !== "forgotten" && keys.has(keyOf(text))) all.add(id);
        await this.files.replace(PENDING, await this.files.read(PENDING), `${JSON.stringify([...all])}\n`);
      }
      await this.finishForgetting();
    });
  }

  private async pending(): Promise<string[]> {
    const text = await this.files.read(PENDING);
    if (text === undefined) return [];
    try {
      const ids: unknown = JSON.parse(text);
      if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return ids;
    } catch {
      // Reported below, like any other content that is not a list of ids.
    }
    throw new ArchiveError(`${PENDING} is damaged`);
  }

  private async finishForgetting(): Promise<void> {
    const ids = new Set(await this.pending());
    if (!ids.size) return;
    this.epoch++;
    const gone = this.now();
    await this.retrying(() => this.scrub(ids, gone));
    await this.files.remove(PENDING);
  }

  /** The facts go last. Until then they can be read, so a crash before that leaves all it takes to start over. */
  private async scrub(ids: ReadonlySet<string>, gone: number): Promise<void> {
    const state = await this.load();
    const targets = shown(state, ids);
    if (!targets.length) return;
    const remaining = [...state.records.values()].filter(
      ({ id, status }) => status === "active" && !ids.has(id),
    );
    const says = matcher(targets, remaining);
    for (const file of STANDING) {
      const text = await this.files.read(file);
      if (text === undefined) continue;
      const lines = text.split("\n");
      const kept = lines.filter((line) => !says(bare(line)));
      if (kept.length < lines.length) await this.files.replace(file, text, kept.join("\n"));
    }
    await this.rewrite((source) => withoutTraces(source, ids, (line) => says(bare(line))));
    await this.rewrite((source) => bury(source, ids, gone, blockOf));
  }

  private async rewrite(change: (source: Source) => string): Promise<void> {
    for (const [path, source] of (await this.load()).sources) {
      const next = change(source);
      if (next !== source.text) await this.files.replace(path, source.text, next);
    }
  }

  /** Waits for what is under way. */
  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private checkStanding(file: Standing): void {
    if (!STANDING.includes(file)) throw new ArchiveError("There is no such standing page");
  }

  /** Reads the sources, and parses those that changed. */
  private async load(): Promise<State> {
    const sources = new Map<string, Source>();
    for (const [path, text] of await this.files.sources()) {
      const known = this.parsed.get(path);
      const day = path.slice(FOLDER.length + 1, -".md".length);
      sources.set(path, known?.text === text ? known : { day, text, entries: parseSource(path, day, text) });
    }
    this.parsed = sources;
    return fold(sources, { now: this.now(), dayOf: this.dayOf });
  }

  /** Adds lines to the source of a day, all of them or none. */
  private async log({ sources }: State, lines: readonly string[], at: number): Promise<void> {
    if (!lines.length) return;
    const day = this.dayOf(at);
    const path = `${FOLDER}/${day}.md`;
    const before = sources.get(path)?.text;
    const start = before ?? `# ${day}\n\n`;
    const gap = start && !start.endsWith("\n") ? "\n" : "";
    await this.files.replace(path, before, `${start}${gap}${lines.join("\n")}\n`);
  }

  /** Starts over when the owner saves a file in between. */
  private async retrying<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Changed)) throw error;
        if (attempt === ATTEMPTS) throw new ArchiveError("The memory files keep changing");
      }
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (!this.opened || this.closed) return Promise.reject(new ArchiveError("The archive is not open"));
    return this.enqueue(work);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
}
