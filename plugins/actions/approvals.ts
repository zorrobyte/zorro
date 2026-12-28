/** What plugins that ask the owner for approval share. Each keeps its own records and its own rules. */
import type { Zorro } from "../../src/plugin.ts";

type Waiting = { id: string; createdAt: number };

declare module "../../src/plugin.ts" {
  interface Services {
    /** Requests of every plugin that wait for the owner, oldest first. */
    pendingApprovals?: () => Promise<Array<{ id: string; createdAt: number }>>;
  }
}

/** Adds a plugin's waiting requests to the service, whichever plugins are on and in whatever order they load. */
export function addPendingApprovals(zorro: Zorro, source: () => Promise<readonly Waiting[]>) {
  const others = zorro.services.pendingApprovals;
  zorro.services.pendingApprovals = async () =>
    [...((await others?.()) ?? []), ...(await source())]
      .map(({ id, createdAt }) => ({ id, createdAt }))
      .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Runs approved work one item at a time. `claim` must durably mark the item as running before returning it, so that
 * nothing is ever started twice.
 */
export function createWorker<T>(options: {
  signal: AbortSignal;
  claim: () => Promise<T | undefined>;
  run: (item: T) => Promise<void>;
  failed: (error: unknown) => void;
}) {
  const { signal, claim, run, failed } = options;
  const drain = async () => {
    while (!signal.aborted) {
      const item = await claim();
      if (item === undefined) return;
      await run(item);
    }
  };
  let work = Promise.resolve();
  return {
    /** Looks for approved work now, or right after the current round. */
    kick() {
      work = work.then(drain).catch(failed);
    },
    /** Settles once the current work has ended. Abort the signal first. */
    idle: () => work,
  };
}
