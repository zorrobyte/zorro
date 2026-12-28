/** The records of the library: what is stored about each artifact, and the only code that changes it. */
import { createHash } from "node:crypto";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import type { openFiles } from "./files.ts";
import { type FileType, MAX_CONTENT } from "./formats.ts";
import type { Facts } from "./inspect.ts";

type Author = "owner" | "zorro";

/** The latest state of an artifact, without its content. */
export type Item = {
  id: string;
  title: string;
  type: FileType;
  /** The extension, where the type does not settle it. */
  ext?: string;
  /** When the content last changed, in epoch milliseconds. */
  at: number;
  createdAt: number;
  version: number;
  size: number;
  by: Author;
  /** Lets a create be retried without making a second artifact. */
  requestId?: string;
};
type Trashed = Item & { deletedAt: number };
/** A file on disk. */
type FileRef = { blob: string; size: number; sha: string; pages?: number; width?: number; height?: number };
export type Version = {
  version: number;
  type: FileType;
  ext?: string;
  /** The text itself, or the source a file was made from; empty for an uploaded file. */
  content: string;
  file?: FileRef;
  /** The words in an uploaded file, for search and the model. */
  text?: string;
  at: number;
  size: number;
  by: Author;
};
export type Draft = {
  title: string;
  type: FileType;
  content: string;
  ext?: string;
  text?: string;
  file?: FileRef;
  id?: string;
  requestId?: string;
};
export type Failure = { error: string; status: number };
/** `drop` names files on disk that nothing refers to any more once the change is committed. */
type Saved = { item: Item; drop: string[] };

export const MAX_VERSIONS = 30;
export const MAX_FILE = 50 * 1024 * 1024;
export const MAX_TITLE = 200;
export const TRASH_DAYS = 30;
const MAX_HISTORY = 4 * MAX_CONTENT;
const MAX_FILE_HISTORY = 4 * MAX_FILE;
const MAX_ITEMS = 500;
export const ID = /^[0-9a-f]{12}$/;
export const DAY = 24 * 60 * 60 * 1000;

export const Index = defineDoc<{ items: Record<string, Item> }>({
  kind: "zorro.library",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => true,
});

// Deleted artifacts keep their content where it is; only their entry moves here.
export const Trash = defineDoc<{ items: Record<string, Trashed> }>({
  kind: "zorro.library-trash",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => true,
});

// Content is spread over several docs, so a save rewrites a small part of the library and the prompt never loads it.
export const Contents = Array.from({ length: 32 }, (_, shard) =>
  defineDoc<{ artifacts: Record<string, Record<string, Version>> }>({
    kind: `zorro.library-content-${shard}`,
    version: 1,
    scope: "session",
    initial: () => ({ artifacts: {} }),
    checkpointWhen: () => true,
  }),
);
const contentsOf = (id: string) => Contents[Number.parseInt(id.slice(0, 2), 16) % Contents.length]!;

export const fail = (error: string, status = 400): Failure => ({ error, status });
export const missing = fail("That artifact is not in the library.", 404);
export const noVersion = fail("That version is no longer kept.", 404);
export const tooBig = fail("Files can be at most 50 MB.", 413);

export function cleanTitle(value: unknown): string | Failure {
  if (typeof value !== "string") return fail("Give the artifact a title.");
  const title = value
    .toWellFormed()
    .replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return fail("Give the artifact a title.");
  if (title.length > MAX_TITLE) return fail(`Keep the title under ${MAX_TITLE} characters.`);
  return title;
}

const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** The named files that no kept version uses. Versions can share one after an old version is restored. */
const unused = (versions: Record<string, Version>, blobs: string[]) => {
  const kept = new Set(Object.values(versions).map((entry) => entry.file?.blob));
  return blobs.filter((blob) => !kept.has(blob));
};

/** Creates an artifact or adds a version. Saving the same content again only updates the title. */
export async function store(tx: Tx, draft: Draft, by: Author, at: number): Promise<Saved | Failure> {
  const { items } = await tx.doc(Index);
  const retried =
    draft.requestId === undefined
      ? undefined
      : Object.values(items).find((item) => item.requestId === draft.requestId)?.id;
  const known = draft.id ?? retried;
  if (known !== undefined && !Object.hasOwn(items, known)) return missing;
  const existing = known === undefined ? undefined : items[known]!;
  if (!existing && Object.keys(items).length >= MAX_ITEMS)
    return fail(`The library is full (${MAX_ITEMS} artifacts). Delete some first.`, 409);

  let id = known ?? newId();
  if (!existing) {
    const trash = (await tx.doc(Trash)).items;
    while (Object.hasOwn(items, id) || Object.hasOwn(trash, id)) id = newId();
  }
  const { artifacts } = await tx.doc(contentsOf(id));
  if (!Object.hasOwn(artifacts, id)) artifacts[id] = {};
  const versions = artifacts[id]!;
  const own = draft.file ? [draft.file.blob] : [];
  if (existing) {
    const latest = versions[String(existing.version)];
    // A made file is the same when its source is; an uploaded one when its bytes are.
    const same =
      latest?.type === draft.type &&
      latest.content === draft.content &&
      (draft.content !== "" || latest.file?.sha === draft.file?.sha);
    if (same) {
      if (existing.title !== draft.title) existing.title = draft.title;
      return { item: { ...existing }, drop: unused(versions, own) };
    }
  }

  const version = (existing?.version ?? 0) + 1;
  const size = draft.file?.size ?? Buffer.byteLength(draft.content);
  // Editing a .csv leaves it a .csv.
  const ext = draft.ext ?? (draft.type === "text" && existing?.type === "text" ? existing.ext : undefined);
  const named = ext === undefined ? {} : { ext };
  versions[String(version)] = {
    version,
    type: draft.type,
    ...named,
    content: draft.content,
    ...(draft.file ? { file: { ...draft.file } } : {}),
    ...(draft.text ? { text: draft.text } : {}),
    at,
    size,
    by,
  };
  const kept = Object.values(versions)
    .map((entry) => ({
      version: entry.version,
      text: Buffer.byteLength(entry.content) + Buffer.byteLength(entry.text ?? ""),
      file: entry.file?.size ?? 0,
      blob: entry.file?.blob,
    }))
    .sort((a, b) => a.version - b.version);
  let count = kept.length;
  let text = kept.reduce((sum, entry) => sum + entry.text, 0);
  let bytes = kept.reduce((sum, entry) => sum + entry.file, 0);
  const trimmed: string[] = [];
  for (const old of kept) {
    if (old.version === version) break;
    if (count <= MAX_VERSIONS && text <= MAX_HISTORY && bytes <= MAX_FILE_HISTORY) break;
    delete versions[String(old.version)];
    count--;
    text -= old.text;
    bytes -= old.file;
    if (old.blob) trimmed.push(old.blob);
  }

  const requestId = existing?.requestId ?? draft.requestId;
  const item: Item = {
    id,
    title: draft.title,
    type: draft.type,
    ...named,
    at,
    createdAt: existing?.createdAt ?? at,
    version,
    size,
    by,
    ...(requestId === undefined ? {} : { requestId }),
  };
  items[id] = item;
  return { item: { ...item }, drop: unused(versions, trimmed) };
}

/**
 * Creates an artifact unless its request already made one, which then stays as it is: a late retry must not undo what
 * the owner did since, whether that was a new title, a new version or moving it to the trash.
 */
export async function storeOnce(
  tx: Tx,
  draft: Draft & { requestId: string },
  by: Author,
  at: number,
): Promise<Saved | Failure> {
  const { items } = await tx.doc(Index);
  const trash = (await tx.doc(Trash)).items;
  const made = [...Object.values(items), ...Object.values(trash)].find(
    (item) => item.requestId === draft.requestId,
  );
  if (made) return { item: { ...made }, drop: draft.file ? [draft.file.blob] : [] };
  return store(tx, draft, by, at);
}

/** Makes an older version the latest one again, as a new version. */
export async function revert(
  tx: Tx,
  id: string,
  number: number,
  by: Author,
  at: number,
): Promise<Saved | Failure> {
  const { items } = await tx.doc(Index);
  if (!Object.hasOwn(items, id)) return missing;
  const versions = (await tx.doc(contentsOf(id))).artifacts[id] ?? {};
  const old = Object.hasOwn(versions, String(number)) ? versions[String(number)]! : undefined;
  if (!old) return noVersion;
  const draft: Draft = {
    id,
    title: items[id]!.title,
    type: old.type,
    content: old.content,
    ...(old.ext === undefined ? {} : { ext: old.ext }),
    ...(old.text === undefined ? {} : { text: old.text }),
    ...(old.file ? { file: { ...old.file } } : {}),
  };
  return store(tx, draft, by, at);
}

export async function discard(tx: Tx, id: string, at: number): Promise<Item | Failure> {
  const { items } = await tx.doc(Index);
  if (!Object.hasOwn(items, id)) return missing;
  const item = { ...items[id]! };
  (await tx.doc(Trash)).items[id] = { ...item, deletedAt: at };
  delete items[id];
  return item;
}

export const expired = (item: Trashed, now: number) => item.deletedAt + TRASH_DAYS * DAY <= now;

export async function recover(tx: Tx, id: string, now: number): Promise<Item | Failure> {
  const trash = (await tx.doc(Trash)).items;
  if (!Object.hasOwn(trash, id) || expired(trash[id]!, now))
    return fail("That artifact is not in the trash.", 404);
  const { items } = await tx.doc(Index);
  if (Object.keys(items).length >= MAX_ITEMS)
    return fail(`The library is full (${MAX_ITEMS} artifacts). Delete some first.`, 409);
  const { deletedAt: _, ...item } = { ...trash[id]! };
  items[id] = item;
  delete trash[id];
  return { ...item };
}

/** Deletes trashed artifacts for good; returns how many, and their files. */
export async function purge(
  tx: Tx,
  chosen: (item: Trashed) => boolean,
): Promise<{ count: number; drop: string[] }> {
  const trash = (await tx.doc(Trash)).items;
  const ids = Object.values(trash)
    .filter(chosen)
    .map((item) => item.id);
  const drop: string[] = [];
  for (const id of ids) {
    const { artifacts } = await tx.doc(contentsOf(id));
    for (const { file } of Object.values(artifacts[id] ?? {})) if (file) drop.push(file.blob);
    delete artifacts[id];
    delete trash[id];
  }
  return { count: ids.length, drop: [...new Set(drop)] };
}

export type Records = ReturnType<typeof openRecords>;

/** Finding an artifact, and saving one together with its file. */
export function openRecords(zorro: Zorro, files: ReturnType<typeof openFiles>) {
  return {
    /** An artifact with its kept versions, and the one asked for (the latest by default). */
    async find(id: string, wanted?: string) {
      if (!ID.test(id)) return undefined;
      const index = await zorro.harness.snapshot(Index, zorro.ctx);
      if (!index || !Object.hasOwn(index.items, id)) return undefined;
      const item = index.items[id]!;
      const versions = (await zorro.harness.snapshot(contentsOf(id), zorro.ctx))?.artifacts[id];
      if (!versions) return undefined;
      const key = wanted ?? String(item.version);
      return { item, versions, chosen: Object.hasOwn(versions, key) ? versions[key] : undefined };
    },

    /**
     * Writes the file first and its record second, so no record ever names a missing file. If the commit throws,
     * whether it happened is unknown: the file stays, and the next start removes it if nothing refers to it.
     */
    async persist<D extends Draft, T extends { drop: string[] }>(
      draft: D,
      made: { bytes?: Buffer; facts?: Facts },
      commit: (draft: D) => Promise<T | Failure>,
    ): Promise<T | Failure> {
      const { bytes, facts: known = {} } = made;
      if (!bytes) {
        const result = await commit(draft);
        if (!("error" in result)) await files.remove(result.drop);
        return result;
      }
      const { text, ...facts } = known;
      const sha = createHash("sha256").update(bytes).digest("hex");
      const blob = await files.write(bytes);
      const result = await commit({
        ...draft,
        ...(text ? { text } : {}),
        file: { blob, size: bytes.length, sha, ...facts },
      });
      await files.remove("error" in result ? [blob] : result.drop);
      return result;
    },
  };
}
