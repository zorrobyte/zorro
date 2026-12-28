/**
 * What was made from the messages behind a fact, found by source id alone and never by similar words. It works on the
 * documents of plugins/intelligence and keeps to what Remove does there: the id of an entry is remembered so that it
 * does not return, and its messages are no longer used. Unlike Remove it goes no further than these messages.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Zorro } from "../../src/plugin.ts";
import { type Item, type Kind, kinds, sourceId } from "../intelligence/evidence.ts";
import { Runs } from "../intelligence/ideas.ts";
import { Library } from "../intelligence/index.ts";
import { Stream } from "../intelligence/stream.ts";
import { Commitments } from "../proactive/commitments.ts";
import { digestOf } from "./archive-format.ts";
import type { Derived, Trace } from "./cleanup.ts";
import { hasSecret } from "./screen.ts";

const PLACES: Partial<Record<Kind, string>> = {
  feed: "/desk#feed",
  briefing: "/desk#feed",
  idea: "/desk#ideas",
  reflection: "/desk#reflections",
};
const MAX_TITLE = 100;

const titleOf = (title: string) => (hasSecret(title) ? "Title withheld" : title.slice(0, MAX_TITLE));

/** Also those of its earlier versions, which are shown with it. */
const sourcesOf = ({ sources, previous = [] }: Item) =>
  [...(sources ?? []), ...previous.flatMap((old) => old.sources)].map(sourceId);

const citing = (items: Readonly<Record<string, Item>>, cited: ReadonlySet<string>) =>
  Object.values(items)
    .filter((item) => sourcesOf(item).some((source) => cited.has(source)))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

const isRemovable = ({ kind }: Item) => PLACES[kind] !== undefined;

/** Changes with anything the owner would see of these entries. */
const digest = (items: readonly Item[]) =>
  digestOf(
    JSON.stringify(
      items.map((item) => [
        item.id,
        item.kind,
        item.title,
        item.text,
        item.at,
        sourcesOf(item),
        (item.previous ?? []).map(({ text }) => text),
      ]),
    ),
  );

/** How a review names a chat message as its source. */
const message = (id: string | number) => sourceId({ kind: "chat", id: String(id) });

/** A fact the owner typed or imported rests on no message, so nothing cites it. */
const citedBy = (evidence: readonly string[]) =>
  new Set(evidence.filter((id) => /^\d{1,15}$/.test(id)).map(message));

export function derivedFrom(zorro: Zorro): Derived {
  return {
    async find(evidence) {
      const { harness, ctx, home } = zorro;
      const cited = citedBy(evidence);
      const [library, started, commitments] = await Promise.all([
        harness.snapshot(Library, ctx),
        harness.snapshot(Runs, ctx),
        harness.snapshot(Commitments, ctx),
      ]);
      const found = citing(library?.items ?? {}, cited);
      const items = found.filter(isRemovable);
      const traces: Trace[] = [];
      for (const item of found) {
        const title = titleOf(item.title);
        if (!kinds.includes(item.kind)) traces.push({ kind: "old-note", title });
        else if (!isRemovable(item)) traces.push({ kind: "skill", title });
        // Its message was sent to the chat, and stays there whatever becomes of the idea.
        else if (started?.runs[item.id]) traces.push({ kind: "started-idea", title, href: "/#thread/main" });
      }
      for (const { title, evidence: quoted } of Object.values(commitments?.items ?? {}))
        if (quoted.some((entry) => entry.kind === "chat" && cited.has(message(entry.entryId))))
          traces.push({ kind: "commitment", title: titleOf(title), href: "/feedback" });
      if (existsSync(join(home, "hindsight")))
        traces.push({ kind: "old-memory", title: "Files of the memory service used before" });
      return {
        items: items.map(({ id, kind, title }) => ({ id, kind, title: titleOf(title), href: PLACES[kind]! })),
        digest: digest(items),
        traces,
      };
    },

    remove(evidence, expected) {
      const cited = citedBy(evidence);
      return zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Library);
        const items = citing(state.items, cited).filter(isRemovable);
        if (!items.length || digest(items) !== expected) return undefined;
        const ids = items.map(({ id }) => id);
        const { marks } = await tx.doc(Stream);
        const { runs } = await tx.doc(Runs);
        for (const source of cited) state.excludedSources[source] = true;
        for (const id of ids) {
          state.forgottenItems[id] = true;
          delete state.items[id];
          delete marks[id];
          delete runs[id];
        }
        // A review under way read these messages before, so what it found is thrown away.
        state.revision++;
        return ids;
      }, zorro.ctx);
    },
  };
}
