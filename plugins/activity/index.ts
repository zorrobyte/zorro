/**
 * What Zorro did and what came of it, newest first: at /activity for the owner and at /activity/data for programs.
 *
 * It keeps no records. Each look reads what the other plugins recorded and translates it, so a plugin that is off or
 * fails leaves a gap here, and the answer names it.
 */
import { sendJson } from "../../src/http.ts";
import type { Plugin, Zorro } from "../../src/plugin.ts";
import { within } from "../approvals/sources.ts";
import { alerts, notices } from "./notices.ts";
import { servePage } from "./page.ts";
import { pageOf, parseQuery } from "./query.ts";
import { actions, computer, connections, machines, workspace } from "./requests.ts";
import { type Entry, entryLink, type Reading, type Source, type SourceReport } from "./types.ts";
import { jobs, specialists } from "./work.ts";

const SOURCES: readonly Source[] = [
  jobs,
  notices,
  alerts,
  specialists,
  actions,
  connections,
  workspace,
  computer,
  machines,
];

export type ActivityData = {
  now: number;
  /** False when a source could not be read, so that something may be missing. */
  complete: boolean;
  sources: SourceReport[];
  items: Entry[];
  /** How many entries match the filters, on all pages together. */
  total: number;
  next?: string;
};

type Options = {
  /** Reads the other plugins' GET routes; the kernel's own by default. */
  get?: Zorro["get"];
  clock?: () => number;
  /** How long one source may take, in milliseconds, before the others are shown without it. */
  patience?: number;
};

/** Drops links to entries that are no longer kept, and lets what a run asked for point back at the run. */
function connect(entries: Entry[]): Entry[] {
  const known = new Map(entries.map((entry) => [entry.key, entry]));
  for (const entry of entries)
    entry.links = entry.links.filter((link) => link.type === "page" || known.has(link.key));
  for (const run of entries.filter(({ kind }) => kind === "job"))
    for (const link of run.links)
      if (link.type === "entry") known.get(link.key)!.links.push(entryLink("The run that asked", run.key));
  return entries;
}

export function createActivityPlugin({
  get: given,
  clock = Date.now,
  patience = 6_000,
}: Options = {}): Plugin {
  return (zorro) => {
    const get = given ?? zorro.get;
    const failing = new Set<string>();

    const read: Reading["get"] = async (path) => {
      if (!get) throw new Error("There is no way to read other plugins");
      const response = await get(path);
      if (!response || response.status === 404) return undefined;
      if (!response.ok) throw new Error("The plugin refused");
      return response.json();
    };

    /** One source that fails or hangs does not hide the others. Its error can hold anything, so it is not repeated. */
    const check = async (
      source: Source,
      now: number,
    ): Promise<{ report: SourceReport; entries: Entry[] }> => {
      const { id, name, keeps, plugin } = source;
      const report = (state: SourceReport["state"]): SourceReport => ({ id, name, keeps, state });
      // Its old records are still in the database, but the owner switched the plugin off.
      if (zorro.config.plugins[plugin] === false) return { report: report("off"), entries: [] };
      try {
        const found = await within(source.read({ zorro, now, get: read }), patience);
        if (Array.isArray(found) && !found.every(({ at }) => Number.isSafeInteger(at) && at >= 0))
          throw new Error("A record has no time");
        failing.delete(id);
        return Array.isArray(found)
          ? { report: report("on"), entries: found }
          : { report: report(found), entries: [] };
      } catch {
        // The page can ask often, so it is logged once for each failure.
        if (!failing.has(id)) zorro.log("activity", `could not read ${id}`);
        failing.add(id);
        return { report: report("error"), entries: [] };
      }
    };

    return {
      routes: {
        "GET /activity": servePage,
        "GET /activity/data": async (request) => {
          const query = parseQuery(new URL(request.url).searchParams);
          if (typeof query === "string") return sendJson({ error: query }, 400);
          const now = clock();
          // All of them, whatever the filter: links go from one source to another.
          const checked = await Promise.all(SOURCES.map((source) => check(source, now)));
          const sources = checked.map(({ report }) => report);
          const data: ActivityData = {
            now,
            complete: sources.every(({ state }) => state !== "error"),
            sources,
            ...pageOf(connect(checked.flatMap(({ entries }) => entries)), query),
          };
          return sendJson(data);
        },
      },
    };
  };
}

export default createActivityPlugin();
