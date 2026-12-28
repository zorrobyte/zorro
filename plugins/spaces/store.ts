/**
 * What is known about each Space, in Zorro's database. The files themselves are blobs on disk that are written once
 * and never changed; the records here only name them. Every change returns the blobs that nothing names any more.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";

export const FILE_NAMES = ["html", "css", "js"] as const;
export type FileName = (typeof FILE_NAMES)[number];
export type Author = "owner" | "zorro";
export type FileRef = { blob: string; size: number; sha: string };
export type Files = Partial<Record<FileName, FileRef>>;
export type Version = { version: number; files: Files; size: number; at: number; by: Author };
/** A frozen copy of a draft. Its files and state are blobs of their own, so later edits cannot reach it. */
export type Snapshot = {
  token: string;
  title: string;
  icon: string;
  version: number;
  stateRevision: number;
  files: Files;
  state?: FileRef;
  at: number;
};
/** A page anyone can see. The finished document is a blob of its own, exactly as the owner approved it. */
export type PublicLink = {
  token: string;
  title: string;
  version: number;
  /** Of what the owner approved. */
  digest: string;
  page: FileRef;
  at: number;
};
type SpaceRecord = {
  versions: Record<string, Version>;
  state?: FileRef;
  snapshot?: Snapshot;
  publicLink?: PublicLink;
};

/** The latest facts about a Space, without its files. */
export type Item = {
  id: string;
  title: string;
  icon: string;
  pinned: boolean;
  version: number;
  /** Counts saves of the state, so a page knows whether what it shows is still the latest. */
  stateRevision: number;
  size: number;
  by: Author;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
  published?: Pick<Snapshot, "token" | "title" | "icon" | "version" | "stateRevision" | "at">;
  publicLink?: Omit<PublicLink, "page">;
  /** Counts the public links that ended, so that an approval from before cannot bring one back. */
  publicEnded?: number;
  /** Lets the owner's page retry a create without making a second Space. */
  requestId?: string;
};
export type Draft = {
  id?: string;
  requestId?: string;
  title?: string;
  icon?: string;
  /** A file that is left out stays as it is; null removes it. */
  files: Partial<Record<FileName, FileRef | null>>;
  /** The version the change was made from. */
  base?: number;
};
export type Failure = { error: string; status: number };
export type Change = { item: Item; drop: string[] };

export const MAX_SOURCE = 1024 * 1024;
export const MAX_STATE = 256 * 1024;
export const MAX_VERSIONS = 30;
export const MAX_SPACES = 200;
export const TRASH_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_ICON = "✨";
const ID = /^[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{60}$/;
const PUBLIC_QUERY = /^\?token=([0-9a-f]{64})$/;

export const Index = defineDoc<{ items: Record<string, Item> }>({
  kind: "zorro.spaces",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => true,
});

// Spread over several docs, so a save rewrites a small part and the prompt never loads the histories.
export const Shards = Array.from({ length: 16 }, (_, shard) =>
  defineDoc<{ records: Record<string, SpaceRecord> }>({
    kind: `zorro.spaces-records-${shard}`,
    version: 1,
    scope: "session",
    initial: () => ({ records: {} }),
    checkpointWhen: () => true,
  }),
);
export const shardOf = (id: string) => Shards[Number.parseInt(id.slice(0, 2), 16) % Shards.length]!;

/**
 * Space id to the id of the side chat the owner chose for it: see chat.ts. Apart from the items, so that nothing that
 * shows, copies or publishes a Space can take it along.
 */
export const Chats = defineDoc<{ chats: Record<string, string> }>({
  kind: "zorro.spaces-chats",
  version: 1,
  scope: "session",
  initial: () => ({ chats: {} }),
  checkpointWhen: () => true,
});

export const fail = (error: string, status = 400): Failure => ({ error, status });
export const missing = fail("There is no such Space.", 404);
const noVersion = fail("That version is no longer kept.", 404);
export const outdated = fail("This Space was changed somewhere else in the meantime. Reload it first.", 409);
const full = fail(`There are already ${MAX_SPACES} Spaces. Delete some first.`, 409);

/** A copy that shares nothing with the document it comes from. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const lookup = (items: Readonly<Record<string, Item>>, id: string) =>
  ID.test(id) && Object.hasOwn(items, id) ? items[id] : undefined;
/** The item, unless it is in the trash. */
export const live = (items: Readonly<Record<string, Item>>, id: string) => {
  const item = lookup(items, id);
  return item?.deletedAt === undefined ? item : undefined;
};
const countLive = (items: Record<string, Item>) =>
  Object.values(items).filter((item) => item.deletedAt === undefined).length;

const refsIn = (files: Files): FileRef[] => FILE_NAMES.flatMap((name) => files[name] ?? []);
const blobsIn = (files: Files) => refsIn(files).map((file) => file.blob);
export function blobsOf(record: Readonly<SpaceRecord>): string[] {
  const { versions, state, snapshot, publicLink } = record;
  return [
    ...Object.values(versions).flatMap((version) => blobsIn(version.files)),
    ...(state ? [state.blob] : []),
    ...(snapshot ? blobsIn(snapshot.files) : []),
    ...(snapshot?.state ? [snapshot.state.blob] : []),
    ...(publicLink ? [publicLink.page.blob] : []),
  ];
}
/** The candidates that the record does not name. Versions and the snapshot share the blobs they have in common. */
function unused(record: SpaceRecord, candidates: string[]): string[] {
  const kept = new Set(blobsOf(record));
  return [...new Set(candidates)].filter((blob) => !kept.has(blob));
}

/** A live Space with its record, both as copies to change and pass to `put`. */
async function take(tx: Tx, id: string): Promise<{ item: Item; record: SpaceRecord } | undefined> {
  const item = live((await tx.doc(Index)).items, id);
  const record = item && (await tx.doc(shardOf(id))).records[id];
  return record && { item: plain(item), record: plain(record) };
}
async function put(tx: Tx, item: Item, record: SpaceRecord): Promise<void> {
  (await tx.doc(Index)).items[item.id] = plain(item);
  (await tx.doc(shardOf(item.id))).records[item.id] = plain(record);
}

const newId = () => randomBytes(6).toString("hex");

/** Creates a Space or adds a version. Saving the same files again adds none. */
export async function save(tx: Tx, draft: Draft, by: Author, at: number): Promise<Change | Failure> {
  const { items } = await tx.doc(Index);
  const retried =
    draft.requestId === undefined
      ? undefined
      : Object.values(items).find((item) => item.requestId === draft.requestId)?.id;
  const known = draft.id ?? retried;
  const existing = known === undefined ? undefined : await take(tx, known);
  if (known !== undefined && !existing) return missing;
  if (!existing && countLive(items) >= MAX_SPACES) return full;

  const previous = existing?.record.versions[String(existing.item.version)]?.files ?? {};
  const files: Files = {};
  for (const name of FILE_NAMES) {
    const given = draft.files[name];
    const file =
      given === undefined || given?.sha === previous[name]?.sha ? previous[name] : (given ?? undefined);
    if (file) files[name] = { ...file };
  }
  if (!files.html) return fail("A Space needs HTML.");
  const size = refsIn(files).reduce((sum, file) => sum + file.size, 0);
  if (size > MAX_SOURCE) return fail("A Space can be at most 1 MiB of HTML, CSS and JavaScript.", 413);
  const title = draft.title ?? existing?.item.title;
  if (title === undefined) return fail("Give the Space a title.");

  const same = !!existing && FILE_NAMES.every((name) => files[name]?.sha === previous[name]?.sha);
  // A save that was stored but whose answer got lost is repeated with the old base, and is no conflict.
  if (existing && !same && draft.base !== undefined && draft.base !== existing.item.version) return outdated;

  let id = existing?.item.id ?? newId();
  while (!existing && Object.hasOwn(items, id)) id = newId();
  const record: SpaceRecord = existing?.record ?? { versions: {} };
  const candidates = Object.values(draft.files).flatMap((file) => (file ? [file.blob] : []));
  const item: Item = {
    ...(existing?.item ?? { id, pinned: false, version: 0, stateRevision: 0, createdAt: at, updatedAt: at }),
    title,
    icon: draft.icon ?? existing?.item.icon ?? DEFAULT_ICON,
    size,
    by: (same && existing?.item.by) || by,
    ...(existing || draft.requestId === undefined ? {} : { requestId: draft.requestId }),
  };
  if (!same) {
    item.version++;
    item.updatedAt = at;
    record.versions[String(item.version)] = { version: item.version, files, size, at, by };
    const oldest = Object.values(record.versions).sort((a, b) => a.version - b.version);
    for (const old of oldest.slice(0, Math.max(0, oldest.length - MAX_VERSIONS))) {
      delete record.versions[String(old.version)];
      candidates.push(...blobsIn(old.files));
    }
  }
  await put(tx, item, record);
  return { item, drop: unused(record, candidates) };
}

/** Makes an older version the latest one again, as a new version. The state stays as it is. */
export async function restore(tx: Tx, id: string, version: number, by: Author, at: number) {
  const old = (await take(tx, id))?.record.versions;
  if (!old) return missing;
  const files = Object.hasOwn(old, String(version)) ? old[String(version)]!.files : undefined;
  if (!files) return noVersion;
  const all = Object.fromEntries(FILE_NAMES.map((name) => [name, files[name] ?? null]));
  return save(tx, { id, files: all }, by, at);
}

export async function describe(
  tx: Tx,
  id: string,
  facts: Partial<Pick<Item, "title" | "icon" | "pinned">>,
): Promise<Change | Failure> {
  const { items } = await tx.doc(Index);
  const item = live(items, id);
  if (!item) return missing;
  Object.assign(item, facts);
  return { item: plain(item), drop: [] };
}

/** Replaces the saved state. With a base, only if nobody else saved since. */
export async function saveState(
  tx: Tx,
  id: string,
  state: FileRef,
  at: number,
  base?: number,
): Promise<Change | Failure> {
  const found = await take(tx, id);
  if (!found) return missing;
  const { item, record } = found;
  if (record.state?.sha === state.sha) return { item, drop: unused(record, [state.blob]) };
  if (base !== undefined && base !== item.stateRevision) return outdated;
  const candidates = record.state ? [record.state.blob] : [];
  record.state = state;
  item.stateRevision++;
  item.updatedAt = at;
  await put(tx, item, record);
  return { item, drop: unused(record, candidates) };
}

/** Freezes the draft as the published snapshot. Publishing again updates what the same link shows. */
export async function publish(tx: Tx, id: string, at: number, base?: number): Promise<Change | Failure> {
  const found = await take(tx, id);
  if (!found) return missing;
  const { item, record } = found;
  if (base !== undefined && base !== item.version) return outdated;
  const latest = record.versions[String(item.version)];
  if (!latest) return noVersion;
  const before = record.snapshot;
  const facts = {
    // The id in front finds the Space; the rest is what makes the link impossible to guess.
    token: before?.token ?? `${id}${randomBytes(24).toString("hex")}`,
    title: item.title,
    icon: item.icon,
    version: item.version,
    stateRevision: item.stateRevision,
    at,
  };
  record.snapshot = { ...facts, files: latest.files, ...(record.state ? { state: record.state } : {}) };
  item.published = facts;
  await put(tx, item, record);
  const old = before ? [...blobsIn(before.files), ...(before.state ? [before.state.blob] : [])] : [];
  return { item, drop: unused(record, old) };
}

/** What the owner approved, with the finished page that belongs to it. */
export type Approved = Pick<PublicLink, "title" | "version" | "digest" | "page"> & { ended: number };

/**
 * Makes the approved page public, or lets the public link show it from now on. The version's files never change, so
 * the draft is still the approved one if these facts are. Repeating an approval that is in effect changes nothing.
 */
export async function publishPublic(
  tx: Tx,
  id: string,
  { ended, ...approved }: Approved,
  at: number,
): Promise<Change | Failure> {
  const found = await take(tx, id);
  if (!found) return missing;
  const { item, record } = found;
  const { version, title, publicEnded = 0 } = item;
  if (version !== approved.version || title !== approved.title || publicEnded !== ended) return outdated;
  const before = record.publicLink;
  if (before?.digest === approved.digest) return { item, drop: unused(record, [approved.page.blob]) };
  setPublic(item, record, { ...approved, token: before?.token ?? newPublicToken(), at });
  await put(tx, item, record);
  return { item, drop: before ? unused(record, [before.page.blob]) : [] };
}

/** Replaces the public link that has this token. When it was replaced already, there is nothing left to do. */
export async function rotatePublic(tx: Tx, id: string, token: string): Promise<Change | Failure> {
  const found = await take(tx, id);
  if (!found) return missing;
  const { item, record } = found;
  const { publicLink } = record;
  if (!publicLink) return fail("This Space has no public link.", 404);
  if (publicLink.token === token) {
    setPublic(item, record, { ...publicLink, token: newPublicToken() });
    await put(tx, item, record);
  }
  return { item, drop: [] };
}

/** Unlike the other tokens this one contains no id, because strangers get to see it. */
const newPublicToken = () => randomBytes(32).toString("hex");
function setPublic(item: Item, record: SpaceRecord, link: PublicLink) {
  const { page: _, ...facts } = link;
  record.publicLink = link;
  item.publicLink = facts;
}

type LinkKind = "private" | "public";
/** Ends links for good: publishing later makes a new one. */
async function end(tx: Tx, id: string, kinds: readonly LinkKind[]): Promise<Change | Failure> {
  const found = await take(tx, id);
  if (!found) return missing;
  const { item, record } = found;
  const before = blobsOf(record);
  if (kinds.includes("private")) {
    delete record.snapshot;
    delete item.published;
  }
  if (kinds.includes("public") && record.publicLink) {
    delete record.publicLink;
    delete item.publicLink;
    item.publicEnded = (item.publicEnded ?? 0) + 1;
  }
  await put(tx, item, record);
  return { item, drop: unused(record, before) };
}
export const revoke = (tx: Tx, id: string) => end(tx, id, ["private"]);
export const revokePublic = (tx: Tx, id: string) => end(tx, id, ["public"]);

/** Moves a Space to the trash, which also ends its links. */
export async function discard(tx: Tx, id: string, at: number): Promise<Change | Failure> {
  const revoked = await end(tx, id, ["private", "public"]);
  if ("error" in revoked) return revoked;
  const item = { ...revoked.item, deletedAt: at };
  (await tx.doc(Index)).items[id] = plain(item);
  return { item, drop: revoked.drop };
}

export const expired = (item: Item, now: number) =>
  item.deletedAt !== undefined && item.deletedAt + TRASH_DAYS * DAY <= now;

export async function recover(tx: Tx, id: string, now: number): Promise<Change | Failure> {
  const { items } = await tx.doc(Index);
  const item = lookup(items, id);
  if (item?.deletedAt === undefined || expired(item, now))
    return fail("That Space is not in the trash.", 404);
  if (countLive(items) >= MAX_SPACES) return full;
  delete item.deletedAt;
  return { item: plain(item), drop: [] };
}

/** Deletes trashed Spaces for good. */
export async function purge(
  tx: Tx,
  chosen: (item: Item) => boolean,
): Promise<{ count: number; drop: string[] }> {
  const { items } = await tx.doc(Index);
  const ids = Object.values(items)
    .filter((item) => item.deletedAt !== undefined && chosen(item))
    .map((item) => item.id);
  const drop: string[] = [];
  for (const id of ids) {
    const { records } = await tx.doc(shardOf(id));
    if (records[id]) drop.push(...blobsOf(records[id]));
    delete records[id];
    delete items[id];
    delete (await tx.doc(Chats)).chats[id];
  }
  return { count: ids.length, drop: [...new Set(drop)] };
}

/** The Space a link belongs to, judged by its form alone. */
export const idOfToken = (token: string) => (TOKEN.test(token) ? token.slice(0, 12) : undefined);
/** The token of a public address. There is one way to write it: nothing more, nothing encoded, nothing twice. */
export const publicTokenOf = (query: string) => PUBLIC_QUERY.exec(query)?.[1];
export const sameToken = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
