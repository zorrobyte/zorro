/**
 * What the owner sees of the library as Feed and Ideas, and what they said about it: the feed brief, hearts and
 * dismissals. Opinions refer to entries by id and never copy their text, so removing an entry leaves nothing behind.
 */
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { readJson, sendJson } from "../actions/json.ts";
import { hasSecret } from "../memory/screen.ts";
import { type IdeaDetail, type Item, isItemId, type Kind, type Source } from "./evidence.ts";

export type Mark = { heartedAt?: number; dismissedAt?: number };
type Marks = Readonly<Record<string, Mark>>;
type Brief = { text: string; updatedAt: number };

export const Stream = defineDoc<{ brief?: Brief; marks: Record<string, Mark> }>({
  kind: "zorro.stream",
  version: 1,
  scope: "session",
  initial: () => ({ marks: {} }),
  checkpointWhen: () => true,
});

const tabs = {
  feed: ["feed", "briefing"],
  ideas: ["idea"],
} as const satisfies Record<string, readonly Kind[]>;
type Tab = keyof typeof tabs;

const shown: readonly Kind[] = Object.values(tabs).flat();
const isShown = (item: Pick<Item, "kind">) => shown.includes(item.kind);

/** A dismissed idea stays away. A dismissed feed entry comes back once a later review has something new to say. */
export function isDismissed(item: Pick<Item, "id" | "kind" | "at">, marks: Marks) {
  const at = marks[item.id]?.dismissedAt;
  return at !== undefined && (item.kind === "idea" || item.at <= at);
}

/** The owner's latest opinions on feed entries and ideas, for the next review to learn from. */
export function opinions(items: Readonly<Record<string, Item>>, marks: Marks) {
  return Object.entries(marks)
    .flatMap(([id, { heartedAt, dismissedAt }]) => {
      const item = items[id];
      const at = dismissedAt ?? heartedAt;
      if (!item || at === undefined || (item.kind !== "feed" && item.kind !== "idea")) return [];
      return [{ item, at, owner: dismissedAt === undefined ? "liked" : "dismissed" }];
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
  hearted: boolean;
  sources: SourceView[];
  previous: { text: string; at: number }[];
};
export type FeedEntry = EntryView & { kind: "feed" | "briefing" };
export type IdeaEntry = EntryView & { kind: "idea" } & IdeaDetail;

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

export function entryView(item: Item, marks: Marks): FeedEntry | IdeaEntry | undefined {
  const { id, kind, title, text, at } = item;
  const entry: EntryView = {
    id,
    title,
    text,
    at,
    hearted: marks[id]?.heartedAt !== undefined,
    sources: item.sources.map(sourceView),
    previous: (item.previous ?? []).map((old) => ({ text: old.text, at: old.at })),
  };
  if (kind === "idea") {
    const detail: IdeaDetail = item.idea ?? { category: "other", includes: [], how: "" };
    return { ...entry, kind, ...detail };
  }
  return kind === "feed" || kind === "briefing" ? { ...entry, kind } : undefined;
}

type LibraryAccess = {
  /** Current entries the owner has not dismissed, newest first. */
  list(): Promise<{ items: readonly Item[]; nextReviewAt?: number }>;
  find(tx: Tx, id: string): Promise<Pick<Item, "kind"> | undefined>;
};

const BRIEF_LIMIT = 2000;
const refuse = (error: string, status = 400) => sendJson({ error }, status);

export function streamRoutes(zorro: Zorro, library: LibraryAccess): NonNullable<PluginParts["routes"]> {
  /** Sets or clears one opinion on an entry. The body is `{id, [field]: boolean}`. */
  const marking = (field: "hearted" | "dismissed") => async (request: Request) => {
    const body = await readJson(request, 1000);
    const id = body?.id;
    const on = body?.[field];
    if (!isItemId(id) || typeof on !== "boolean") return refuse("Invalid request.");
    const found = await zorro.harness.commit(async (tx) => {
      const item = await library.find(tx, id);
      if (!item || !isShown(item)) return false;
      const { marks } = await tx.doc(Stream);
      const mark: Mark = { ...marks[id] };
      const key = field === "hearted" ? "heartedAt" : "dismissedAt";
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
      const tab = new URL(request.url).searchParams.get("tab") ?? "feed";
      if (!Object.hasOwn(tabs, tab)) return refuse("Unknown tab.");
      const kinds: readonly Kind[] = tabs[tab as Tab];
      const [{ items, nextReviewAt }, state] = await Promise.all([
        library.list(),
        zorro.harness.snapshot(Stream, zorro.ctx),
      ]);
      return sendJson({
        items: items
          .filter((item) => kinds.includes(item.kind))
          .flatMap((item) => entryView(item, state?.marks ?? {}) ?? []),
        brief: state?.brief ?? null,
        nextReviewAt: nextReviewAt ?? null,
      });
    },
    "POST /intelligence/heart": marking("hearted"),
    "POST /intelligence/dismiss": marking("dismissed"),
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
