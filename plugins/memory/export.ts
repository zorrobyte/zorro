/** The owner's copy of what memory holds now: the dated sources and both standing pages, as Markdown in one JSON file. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PRIVATE_HEADERS } from "../../src/http.ts";
import type { PluginParts } from "../../src/plugin.ts";
import { Files } from "./archive-files.ts";
import { FOLDER, isDate, parseSource } from "./archive-format.ts";
import type { Memory } from "./claims.ts";
import { refuse, whileOpen } from "./manage.ts";
import type { NativeMemory } from "./native.ts";
import { withoutGone } from "./runtime-statements.ts";
import { STANDING } from "./runtime-upkeep.ts";

export type MemoryExport = { version: 1; files: { path: string; text: string }[] };

/** Bytes on disk that one export reads. More is refused as a whole, never cut. */
const MAX_BYTES = 64 * 1024 * 1024;
const ATTEMPTS = 5;

class TooLarge extends Error {}

/**
 * A dated source as the owner would read it: their own text, and the facts in use without the archive's comments. Empty
 * when nothing but the heading is left.
 */
function currentSource(path: string, day: string, text: string, active: ReadonlyMap<string, Memory>): string {
  const entries = new Map(parseSource(path, day, text).map((entry) => [entry.line, entry]));
  const kept = text.split("\n").flatMap((line, index) => {
    const entry = entries.get(index + 1);
    if (!entry) return [line];
    if ("note" in entry) return active.has(entry.note) ? [line] : [];
    if (entry.meta.op !== "claim") return [];
    const fact = active.get(entry.meta.id);
    // An editor or a sync tool can have left the same line twice. The archive counts one of them.
    if (fact?.path !== path || fact.line !== entry.line) return [];
    return [`- ${entry.text.replaceAll("<!--", "\\<!--")}`];
  });
  return kept.some((line) => line.trim() && line.trim() !== `# ${day}`) ? kept.join("\n") : "";
}

export function exportRoutes(options: {
  memory: NativeMemory;
  home: string;
  owner: string;
  log: (message: string) => void;
  maxBytes?: number;
}): NonNullable<PluginParts["routes"]> {
  const { memory, home, owner, log, maxBytes = MAX_BYTES } = options;

  const read = async (records: readonly Memory[]): Promise<MemoryExport["files"]> => {
    // It refuses links, oversized files and anything that is not UTF-8. A new one each time, so no text stays behind.
    const disk = new Files(home);
    let left = maxBytes;
    const load = async (path: string) => {
      const text = (await disk.read(path)) ?? "";
      left -= Buffer.byteLength(text);
      if (left < 0) throw new TooLarge();
      return text;
    };
    const live = records.filter(({ status }) => status === "active");
    const gone = records.filter(({ status }) => status !== "active");
    const active = new Map(live.map((fact) => [fact.id, fact]));
    const files: MemoryExport["files"] = [];
    const add = (path: string, text: string) => {
      if (text.trim()) files.push({ path, text });
    };
    for (const file of STANDING) add(file, withoutGone(await load(file), gone, live, owner));
    for (const name of (await readdir(join(home, FOLDER))).sort()) {
      const day = name.slice(0, -".md".length);
      if (!name.endsWith(".md") || !isDate(day)) continue;
      const path = `${FOLDER}/${name}`;
      add(path, currentSource(path, day, await load(path), active));
    }
    return files;
  };

  /** Asking for the facts waits for changes under way. When they are the same afterwards, none came in between. */
  const snapshot = async (): Promise<MemoryExport> => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const before = await memory.all();
      const files = await read(before);
      if (isDeepStrictEqual(before, await memory.all())) return { version: 1, files };
    }
    throw new Error("Memory kept changing");
  };

  /** One export is read at a time, so that several requests do not hold as many copies while reading. */
  let last: Promise<void> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = last.then(work);
    last = result.then(
      () => {},
      () => {},
    );
    return result;
  };

  return {
    "GET /knowledge/export": whileOpen(memory, log, async () => {
      try {
        return Response.json(await inTurn(snapshot), {
          headers: {
            ...PRIVATE_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "content-disposition": 'attachment; filename="zorro-memory.json"',
          },
        });
      } catch (error) {
        if (!(error instanceof TooLarge)) throw error;
        return refuse("Memory is too large for one download. Copy the files from Zorro's home instead.", 413);
      }
    }),
  };
}
