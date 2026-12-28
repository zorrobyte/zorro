import type { Server } from "node:http";
import { serve } from "./server.ts";

/** Shorter than the 60 seconds that the services in deploy/ allow, so that Zorro ends itself and says why. */
export const STOP_DEADLINE = 45_000;

interface App {
  fetch(request: Request): Response | Promise<Response>;
  close(): Promise<void>;
  closed: Promise<{ kind: string; error?: unknown }>;
}

export type Service = Pick<App, "close" | "closed">;

/** An error that also tells where it happened. The original text comes first. */
export const during = (step: string, cause: unknown) =>
  new Error(`${cause instanceof Error ? cause.message : String(cause)} (while ${step})`, { cause });

/** Waits for the work, but not forever. */
export async function within(work: Promise<void>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Stopping took longer than ${milliseconds / 1000} seconds`)),
      milliseconds,
    );
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Collects how to undo what was opened. `run` does that once, last first, and a failing step does not stop the rest. */
export function createTeardown() {
  const steps: (() => unknown)[] = [];
  let running: Promise<void> | undefined;
  const undo = async () => {
    const errors: unknown[] = [];
    for (const step of steps.toReversed()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Not everything stopped cleanly");
  };
  return {
    add: (step: () => unknown) => {
      steps.push(step);
    },
    run: () => (running ??= undo()),
  };
}

/** Puts an open app on its port. Closing cuts off the requests that are still running. */
export async function listen(app: App, port: number): Promise<Service & { server: Server }> {
  let server: Server;
  try {
    server = await serve(port, app.fetch);
  } catch (error) {
    await within(app.close(), STOP_DEADLINE).catch((cleanup) =>
      console.error("Startup cleanup failed", cleanup),
    );
    throw during(`opening port ${port}`, error);
  }
  return {
    server,
    closed: app.closed,
    close: () => {
      server.close();
      server.closeAllConnections();
      return app.close();
    },
  };
}

/**
 * Runs the service as this process: starts it, waits for a signal or a failure, closes it and exits. The exit code is
 * 0 only if nothing went wrong. A signal during the start takes effect once the start is through.
 */
export async function run(start: () => Promise<Service>, deadline = STOP_DEADLINE): Promise<never> {
  const stop = Promise.withResolvers<void>();
  let code = 0;
  const fail = (what: string) => (error: unknown) => {
    console.error(what, error);
    code = 1;
    stop.resolve();
  };
  // These stay until the exit, so that a repeated signal or a late error does not cut the cleanup short.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.resolve());
  // Unhandled rejections end up here too.
  process.on("uncaughtException", fail("Background error:"));

  const started = start();
  started.then(({ closed }) => {
    closed.then((end) => {
      if (end.kind === "failed") fail("Harness failed:")(end.error);
    }, fail("Harness failed:"));
  }, fail("Zorro could not start:"));

  await stop.promise;
  const stopped = started.then(
    (service) => service.close(),
    () => {},
  );
  await within(stopped, deadline).catch(fail("Shutdown failed:"));
  // Not left to the event loop: an abandoned request can keep that busy forever.
  process.exit(code);
}
