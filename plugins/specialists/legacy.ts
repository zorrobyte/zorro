/**
 * Jobs from specialists.sqlite, the database specialists had of their own before they moved into the main one.
 *
 * SQLite writes beside a database even to read it, so a private copy is opened and the original stays as it is.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Job } from "./index.ts";

/** The job as that database has it, without the ids that only mean something there. */
export type LegacyJob = Omit<Job, "taskId" | "conversationId" | "starts" | "restart">;

export const LegacyJobs = defineDoc<{ jobs: Record<string, LegacyJob> }>({
  kind: "zorro.specialists",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

const fileIn = (home: string) => join(home, "specialists.sqlite");

export const hasLegacyJobs = (home: string) => existsSync(fileIn(home));

/** What to keep of each old job. One that was unfinished is marked so that its request, if still open, starts it over. */
export async function readLegacyJobs(home: string, ctx: Context): Promise<Job[]> {
  // Only this new folder is removed below. Anything else with such a name may be the owner's.
  const folder = mkdtempSync(join(home, "specialists-import-"));
  try {
    const copy = join(folder, "copy.sqlite");
    // The newest commits may still be in the write-ahead log.
    for (const suffix of ["", "-wal"])
      if (existsSync(fileIn(home) + suffix)) copyFileSync(fileIn(home) + suffix, copy + suffix);
    const harness = await Harness.open(
      await openNodeSqliteStorage(copy),
      { models: createModels(), registry: createRegistry(), readOnly: true },
      ctx,
    );
    try {
      const jobs = Object.values((await harness.snapshot(LegacyJobs, ctx))?.jobs ?? {});
      return jobs.map(({ id, role, task, brief, access, status, result, at, webCalls, sources }) => ({
        id,
        role,
        task,
        brief,
        access,
        at,
        webCalls,
        sources: [...sources],
        ...(status === "running"
          ? ({ status: "cancelled", result: "Interrupted by an update of Zorro.", restart: true } as const)
          : { status, result: result ?? "" }),
      }));
    } finally {
      await harness.close(ctx);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
