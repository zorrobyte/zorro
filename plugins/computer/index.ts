/**
 * Zorro's own browser: persistent, watched and shared with the owner. Off unless configured:
 *
 *   plugins:
 *     computer:
 *       enabled: true
 *       executable: /usr/bin/google-chrome-stable
 *
 * The chat hands over a task. A separate conversation, which has the browser tools and nothing else, works on it in the
 * background, and its questions and result come back to that chat, or to the main one if it was deleted. That
 * conversation reads untrusted pages, so what it may do is decided in code: the owner approves steps in the page at
 * /computer, and no model can.
 *
 * This file only puts the parts together.
 */
import { join } from "node:path";
import type { Plugin, PluginParts, Zorro } from "../../src/plugin.ts";
import { type OpenBrowser, openBrowser } from "./browser.ts";
import { chatExtension } from "./chat.ts";
import { createDesk } from "./desk.ts";
import { disabledPlugin } from "./disabled.ts";
import { createHistory } from "./history.ts";
import { createLive } from "./live.ts";
import { messageOf } from "./results.ts";
import { createRoutes } from "./routes.ts";
import { createSession } from "./session.ts";
import { readSettings, type Settings } from "./settings.ts";
import { openStore } from "./state.ts";
import { createSteps } from "./steps.ts";
import { createTasks } from "./tasks.ts";
import { createUploads } from "./uploads.ts";
import { viewOf } from "./view.ts";
import { createWorker } from "./worker.ts";

function enabledPlugin(zorro: Zorro, settings: Settings, open: OpenBrowser): PluginParts {
  const { owner, timezone } = zorro.config;
  const { executable, blockedHosts, maxSteps } = settings;
  const directory = join(zorro.home, "computer");
  const controller = new AbortController();
  const closing = controller.signal;
  const log = (message: string) => zorro.log("computer", message);

  // The parts refer to each other, but only once something happens, which is after all of them exist.
  const changed = () => live.refresh();
  const store = openStore(zorro);
  const history = createHistory({ store, directory, changed });
  const desk = createDesk({
    zorro,
    patience: settings.approvalMinutes * 60_000,
    watched: () => live.watched,
    asker: async () => (await store.read())?.tasks.find((task) => task.id === session.task)?.from,
    changed,
  });
  const session = createSession({
    open,
    settings: { directory, executable, timezone, blockedHosts },
    closing,
    ownerControls: () => desk.control === "owner",
    needed: () => tasks.busy || live.watched || desk.control === "owner",
    downloaded: (file) => void history.keepFile(file).catch((error) => log(messageOf(error))),
    emptied: () => live.blank(),
    changed,
    log,
  });
  const view = () => viewOf(owner, store, session, desk);
  const live = createLive({ view, session, closing, log });
  const tasks = createTasks({ zorro, store, session, maxSteps, closing, changed });
  const steps = createSteps({
    owner,
    store,
    session,
    desk,
    history,
    closing,
    cancelled: tasks.cancelled,
    changed,
  });
  const worker = createWorker({ owner, blockedHosts, session, desk, history, steps });
  const uploads = createUploads({ session, desk, history, log });

  return {
    extension: chatExtension({ zorro, store, desk, tasks, worker, maxSteps, view }),
    privateExtension: worker,
    routes: createRoutes({
      directory,
      blockedHosts,
      store,
      session,
      desk,
      history,
      live,
      tasks,
      uploads,
      view,
      log,
    }),
    start: () => tasks.resume(),
    async stop() {
      controller.abort(new Error("Zorro is stopping."));
      live.close();
      await tasks.settled();
      await session.shut();
    },
  };
}

/** The plugin with the browser it uses; tests bring their own. */
export function createComputerPlugin(open: OpenBrowser): Plugin {
  return (zorro, options) => {
    const settings = readSettings(options);
    return "problem" in settings
      ? disabledPlugin(zorro, settings.problem, options.enabled === true)
      : enabledPlugin(zorro, settings, open);
  };
}

export default createComputerPlugin(openBrowser);
