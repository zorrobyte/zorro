/**
 * Everything that waits for the owner, in one place. It keeps no records and decides nothing: it reads what the other
 * plugins show, and the page sends each decision to the plugin that asked.
 */
import type { Plugin, Zorro } from "../../src/plugin.ts";
import { sendJson } from "../actions/json.ts";
import { page } from "./page.ts";
import { createSources, type Item, type Read, type Source, within } from "./sources.ts";

type Options = {
  /** Reads the other plugins' GET routes; the kernel's own by default. */
  get?: Zorro["get"];
  clock?: () => number;
  /** How long one source may take, in milliseconds, before the others are shown without it. */
  patience?: number;
};

export function createApprovalsPlugin({
  get: given,
  clock = Date.now,
  patience = 6_000,
}: Options = {}): Plugin {
  return (zorro) => {
    const get = given ?? zorro.get;
    const sources = createSources();
    const failing = new Set<string>();

    const read: Read = async (path) => {
      if (!get) throw new Error("There is no way to read other plugins");
      const response = await get(path);
      if (!response || response.status === 404) return undefined;
      if (!response.ok) throw new Error("The plugin refused");
      return response.json();
    };

    /** One source that fails or hangs does not hide the others. Its error can hold anything, so it is not repeated. */
    const check = async ({ id, name, links, read: load }: Source) => {
      let state: "on" | "off" | "missing" | "error" = "on";
      let items: Item[] = [];
      try {
        const found = await within(load(read, clock()), patience);
        if (Array.isArray(found)) items = found;
        else state = found;
        failing.delete(id);
      } catch {
        state = "error";
        // Pages ask every few seconds, so it is logged once for each failure.
        if (!failing.has(id)) zorro.log("approvals", `could not read ${id}`);
        failing.add(id);
      }
      return { source: { id, name, state, links }, items };
    };

    return {
      routes: {
        "GET /approvals": page,
        "GET /approvals/data": async () => {
          const checked = await Promise.all(sources.map(check));
          return sendJson({
            sources: checked.map(({ source }) => source),
            // Oldest first, so a new request never moves the buttons of one being read.
            items: checked
              .flatMap(({ items }) => items)
              .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.key < b.key ? -1 : 1)),
          });
        },
      },
      start() {
        if (!get) zorro.log("approvals", "the kernel has no get(), so nothing can be listed");
      },
    };
  };
}

export default createApprovalsPlugin();
