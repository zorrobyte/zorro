/**
 * What the owner sees of the library as Feed and Ideas, and what they said about it: the feed brief, hearts, dismissals
 * and what was worth discussing. Opinions refer to entries by id and never copy their text or a conversation, so
 * removing an entry leaves nothing behind.
 */
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { readJson, sendJson } from "../../src/http.ts";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { hasSecret } from "../memory/screen.ts";
import { type IdeaDetail, type Item, isItemId, type Kind, type Source } from "./evidence.ts";
import type { RunView } from "./ideas.ts";

export type Mark = {
  heartedAt?: number;
  dismissedAt?: number;
  /** When the owner said that talking about it was worth it. Opening it in the chat never sets this. */
  discussedAt?: number;
};
/** What the owner can say about an entry, and where it is kept. */
const fields = {
  hearted: "heartedAt",
  dismissed: "dismissedAt",
  discussed: "discussedAt",
} as const satisfies Record<string, keyof Mark>;
type Marks = Readonly<Record<string, Mark>>;
type Brief = { text: string; updatedAt: number };

const tabs = {
  feed: ["feed", "briefing"],
  ideas: ["idea"],
} as const satisfies Record<string, readonly Kind[]>;
type Tab = keyof typeof tabs;
const isTab = (value: unknown): value is Tab => typeof value === "string" && Object.hasOwn(tabs, value);

export const Stream = defineDoc<{
  brief?: Brief;
  marks: Record<string, Mark>;
  /** When the owner turned the feed off. It is on without this. */
  feedOffAt?: number;
  /** The time of the newest entry the owner has seen in each tab, on any device. */
  seen?: { [T in Tab]?: number };
}>({
  kind: "zorro.stream",
  version: 1,
  scope: "session",
  initial: () => ({ marks: {} }),
  checkpointWhen: () => true,
});

const shown: readonly Kind[] = Object.values(tabs).flat();
const isShown = (item: Pick<Item, "kind">) => shown.includes(item.kind);

/** A dismissed idea stays away. A dismissed feed entry comes back once a later review has something new to say. */
export function isDismissed(item: Pick<Item, "id" | "kind" | "at">, marks: Marks) {
  const at = marks[item.id]?.dismissedAt;
  return at !== undefined && (item.kind === "idea" || item.at <= at);
}

/** The strongest thing the owner said about an entry. A dismissal outweighs a heart, and a heart a discussion. */
function opinionOf({ heartedAt, dismissedAt, discussedAt }: Mark) {
  if (dismissedAt !== undefined) return { at: dismissedAt, owner: "dismissed" };
  if (heartedAt !== undefined) return { at: heartedAt, owner: "liked" };
  return discussedAt === undefined ? undefined : { at: discussedAt, owner: "worth discussing" };
}

/**
 * The owner's latest opinions on feed entries and ideas, for the next review to learn from. Only what they said counts:
 * neither having seen an entry nor having opened it in the chat is an opinion.
 */
export function opinions(items: Readonly<Record<string, Item>>, marks: Marks) {
  return Object.entries(marks)
    .flatMap(([id, mark]) => {
      const item = items[id];
      const opinion = opinionOf(mark);
      if (!item || !opinion || (item.kind !== "feed" && item.kind !== "idea")) return [];
      return [{ item, ...opinion }];
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, 20)
    .map(({ item, owner }) => ({
      kind: item.kind,
      title: item.title,
      ...(item.idea ? { category: item.idea.category } : {}),
      owner,
    }));
}

type SourceView = { label: string; quote: string; at?: number; href?: string };
type EntryView = {
  id: string;
  title: string;
  text: string;
  at: number;
  /** Why the owner gets to see this, in the reviewer's words. */
  reason?: string;
  hearted: boolean;
  /** Whether the owner said that talking about it was worth it. */
  discussed: boolean;
  /** Newer than the newest entry of this tab when it was last opened. No entry has a record of its own. */
  unread: boolean;
  sources: SourceView[];
  previous: { text: string; at: number }[];
};
export type FeedEntry = EntryView & { kind: "feed" | "briefing" };
type Offer = Omit<IdeaDetail, "until"> & { expiresAt?: number; run?: RunView };
export type IdeaEntry = EntryView & { kind: "idea" } & Offer;

function sourceView({ kind, id, speaker, url, quote, at }: Source): SourceView {
  const place = (): Pick<SourceView, "label" | "href"> => {
    if (kind === "goal") return { label: "Your goal", href: "/desk#goals" };
    if (kind === "chat")
      return {
        label: speaker === "owner" ? "You, in chat" : "Zorro, in chat",
        ...(/^\d{1,15}$/.test(id) ? { href: `/#thread/main/message/${id}` } : {}),
      };
    const page = url && URL.canParse(url) ? new URL(url) : undefined;
    return page?.protocol === "https:" ? { label: page.hostname, href: page.href } : { label: "Public page" };
  };
  return { ...place(), quote, ...(at === undefined ? {} : { at }) };
}

export function entryView(item: Item, marks: Marks, seen = 0): FeedEntry | IdeaEntry | undefined {
  const { id, kind, title, text, at, reason } = item;
  const entry: EntryView = {
    id,
    title,
    text,
    at,
    ...(reason ? { reason } : {}),
    hearted: marks[id]?.heartedAt !== undefined,
    discussed: marks[id]?.discussedAt !== undefined,
    unread: at > seen,
    sources: item.sources.map(sourceView),
    previous: (item.previous ?? []).map((old) => ({ text: old.text, at: old.at })),
  };
  if (kind === "idea") {
    const { category, includes, how } = item.idea ?? { category: "other" as const, includes: [], how: "" };
    return { ...entry, kind, category, includes, how };
  }
  return kind === "feed" || kind === "briefing" ? { ...entry, kind } : undefined;
}

/** Whether an entry has every word, also in its earlier versions and in what it quotes. */
function mentions({ title, text, reason, sources, previous = [] }: Item, words: readonly string[]) {
  const quotes = sources.map(({ quote }) => quote);
  const earlier = previous.map((old) => old.text);
  const all = [title, text, reason ?? "", ...quotes, ...earlier].join("\n").toLowerCase();
  return words.every((word) => all.includes(word));
}

type LibraryAccess = {
  /** Current entries the owner has not dismissed, newest first. */
  list(): Promise<{ items: readonly Item[]; nextReviewAt?: number }>;
  find(tx: Tx, id: string): Promise<Pick<Item, "kind"> | undefined>;
  /** What the ideas among these entries add to their view. */
  progress(items: readonly Item[]): Promise<Record<string, Pick<IdeaEntry, "expiresAt" | "run">>>;
};

const BRIEF_LIMIT = 2000;
const QUERY_LIMIT = 200;
export const refuse = (error: string, status = 400) => sendJson({ error }, status);

export function streamRoutes(zorro: Zorro, library: LibraryAccess): NonNullable<PluginParts["routes"]> {
  /** Sets or clears one opinion on an entry. The body is `{id, [field]: boolean}`. */
  const marking = (field: keyof typeof fields) => async (request: Request) => {
    const body = await readJson(request, 1000);
    const id = body?.id;
    const on = body?.[field];
    if (!isItemId(id) || typeof on !== "boolean") return refuse("Invalid request.");
    const found = await zorro.harness.commit(async (tx) => {
      const item = await library.find(tx, id);
      if (!item || !isShown(item)) return false;
      const { marks } = await tx.doc(Stream);
      const mark: Mark = { ...marks[id] };
      const key = fields[field];
      if (on) mark[key] = Date.now();
      else delete mark[key];
      if (Object.keys(mark).length) marks[id] = mark;
      else delete marks[id];
      return true;
    }, zorro.ctx);
    return found ? sendJson({ id, [field]: on }) : refuse("Item not found.", 404);
  };

  return {
    "GET /intelligence/stream": async (request) => {
      const query = new URL(request.url).searchParams;
      const tab = query.get("tab") ?? "feed";
      if (!isTab(tab)) return refuse("Unknown tab.");
      const search = query.get("q") ?? "";
      if (search.length > QUERY_LIMIT) return refuse("Search for fewer words.");
      const words = search.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      if (search.trim() && !words.length) return refuse("Search for a word or a number.");
      const kinds: readonly Kind[] = tabs[tab];
      const [{ items, nextReviewAt }, state] = await Promise.all([
        library.list(),
        zorro.harness.snapshot(Stream, zorro.ctx),
      ]);
      // Goal studies go on for the rest of Zorro while the feed is off, but add nothing to it.
      const last = tab === "feed" ? (state?.feedOffAt ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
      const chosen = items.filter(
        (item) => kinds.includes(item.kind) && item.at <= last && mentions(item, words),
      );
      const progress = await library.progress(chosen);
      return sendJson({
        items: chosen.flatMap((item) => {
          const entry = entryView(item, state?.marks ?? {}, state?.seen?.[tab]);
          return entry ? [{ ...entry, ...progress[item.id] }] : [];
        }),
        brief: state?.brief ?? null,
        enabled: state?.feedOffAt === undefined,
        nextReviewAt: nextReviewAt ?? null,
      });
    },
    /** Turning the feed off keeps what is there and stops new entries, also from a review under way. */
    "POST /intelligence/feed": async (request) => {
      const enabled = (await readJson(request, 1000))?.enabled;
      if (typeof enabled !== "boolean") return refuse("Invalid request.");
      await zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Stream);
        if (enabled) delete state.feedOffAt;
        else state.feedOffAt ??= Date.now();
      }, zorro.ctx);
      return sendJson({ enabled });
    },
    /** Marks a tab as seen through the time of one of its entries. An older time changes nothing. */
    "POST /intelligence/seen": async (request) => {
      const body = await readJson(request, 1000);
      const tab = body?.tab;
      const through = body?.through;
      if (!isTab(tab) || typeof through !== "number" || !Number.isSafeInteger(through) || through < 0)
        return refuse("Invalid request.");
      const seen = await zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Stream);
        state.seen ??= {};
        const newest = Math.max(state.seen[tab] ?? 0, Math.min(through, Date.now()));
        state.seen[tab] = newest;
        return newest;
      }, zorro.ctx);
      return sendJson({ tab, through: seen });
    },
    "POST /intelligence/heart": marking("hearted"),
    "POST /intelligence/dismiss": marking("dismissed"),
    "POST /intelligence/discuss": marking("discussed"),
    "POST /intelligence/brief": async (request) => {
      const body = await readJson(request, BRIEF_LIMIT * 8);
      if (typeof body?.text !== "string") return refuse("Invalid request.");
      const text = body.text.trim().toWellFormed();
      if (text.length > BRIEF_LIMIT) return refuse(`Keep the brief under ${BRIEF_LIMIT} characters.`);
      if (hasSecret(text)) return refuse("Leave passwords, keys and card numbers out of the brief.");
      const brief = text ? { text, updatedAt: Date.now() } : undefined;
      await zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Stream);
        if (brief) state.brief = brief;
        else delete state.brief;
      }, zorro.ctx);
      return sendJson({ brief: brief ?? null });
    },
  };
}
