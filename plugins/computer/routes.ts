/** Requests from the page at /computer. Only here does the owner decide, take over and clear up. */
import { readFile } from "node:fs/promises";
import { readJson } from "../../src/http.ts";
import type { PluginParts } from "../../src/plugin.ts";
import { clearProfile, downloadPath, type OwnerInput, VIEWPORT } from "./browser.ts";
import type { Decision, Desk } from "./desk.ts";
import type { History } from "./history.ts";
import { attachment, json, PRIVATE, page, refuse } from "./http.ts";
import type { Live } from "./live.ts";
import { publicUrl } from "./network.ts";
import { parseCookies } from "./policy.ts";
import { messageOf } from "./results.ts";
import type { Session } from "./session.ts";
import type { Store } from "./state.ts";
import type { Tasks } from "./tasks.ts";
import { MAX_UPLOAD, type Uploads } from "./uploads.ts";
import type { View } from "./view.ts";
import { MAX_TEXT } from "./worker.ts";

type Routes = NonNullable<PluginParts["routes"]>;

const MAX_IMPORT = 4 * 1024 * 1024;
const KEYS = new Set(
  "Enter Tab Escape Backspace Delete ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown Space".split(
    " ",
  ),
);

function parseInput(body: Record<string, unknown>, blockedHosts: string[]): OwnerInput {
  const { type } = body;
  const number = (name: string, low: number, high: number) => {
    const value = body[name];
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new Error(`Expected a number for ${name}.`);
    return Math.min(high, Math.max(low, value));
  };
  const point = () => ({ x: number("x", 0, VIEWPORT.width - 1), y: number("y", 0, VIEWPORT.height - 1) });
  if (type === "click") return { type, ...point() };
  if (type === "scroll") return { type, ...point(), dy: number("dy", -4_000, 4_000) };
  if (type === "text" && typeof body.text === "string" && body.text && body.text.length <= 10_000)
    return { type, text: body.text };
  if (type === "key" && typeof body.key === "string" && KEYS.has(body.key)) return { type, key: body.key };
  if (type === "open" && typeof body.url === "string") {
    const text = body.url.trim();
    return { type, url: publicUrl(/^[a-z]+:/i.test(text) ? text : `https://${text}`, blockedHosts).href };
  }
  if (type === "back" || type === "forward" || type === "reload") return { type };
  throw new Error("That is not something the browser can do.");
}

export function createRoutes(options: {
  directory: string;
  blockedHosts: string[];
  store: Store;
  session: Session;
  desk: Desk;
  history: History;
  live: Live;
  tasks: Tasks;
  uploads: Uploads;
  view(): Promise<View>;
  log(message: string): void;
}): Routes {
  const { directory, blockedHosts, store, session, desk, history, live, tasks, uploads, view, log } = options;

  /** Nothing in the answer means it went well. Whatever happened, everyone watching sees the new state. */
  const post =
    (limit: number, handle: (body: Record<string, unknown>) => Promise<Response | undefined>) =>
    async (request: Request) => {
      const body = await readJson(request, limit);
      if (!body) return refuse("Expected a JSON object.");
      try {
        return (await handle(body)) ?? json({ ok: true });
      } catch (error) {
        return refuse(messageOf(error), 409);
      } finally {
        live.refresh();
      }
    };

  return {
    "GET /computer": page,
    "GET /computer/state": async () => json(await view()),
    "GET /computer/live": (request) => live.stream(request),

    "GET /computer/shot": async (request) => {
      const path = await history.picture(new URL(request.url).searchParams.get("id") ?? "");
      if (!path) return refuse("That picture is no longer kept.", 404);
      return new Response(await readFile(path), { headers: { ...PRIVATE, "content-type": "image/jpeg" } });
    },

    "GET /computer/file": async (request) => {
      const id = new URL(request.url).searchParams.get("id");
      const file = (await store.read())?.files.find((item) => item.id === id);
      if (!file) return refuse("That file is no longer kept.", 404);
      return attachment(file, downloadPath(directory, file.id));
    },

    "POST /computer/decide": post(4_096, async ({ id, decision }) => {
      if (typeof decision !== "string" || !["once", "task", "always", "deny"].includes(decision))
        return refuse("Expected a decision.");
      const asked = desk.pending;
      if (!asked || asked.id !== id || asked.kind !== "approval")
        return refuse("That request is no longer open.", 409);
      const lasting = decision === "task" || decision === "always";
      if (lasting && !asked.standing) return refuse("This kind of step needs your approval each time.");
      const taskId = decision === "task" ? session.task : undefined;
      // Settled before anything is awaited: another decision could arrive while the permission is stored.
      asked.settle({ type: decision as Decision });
      if (lasting)
        await store.commit(({ permissions }) => {
          for (const site of (asked.site ?? "").split(", "))
            if (!permissions.some((item) => item.site === site && item.taskId === taskId))
              permissions.push({
                id: crypto.randomUUID(),
                site,
                createdAt: Date.now(),
                ...(taskId ? { taskId } : {}),
              });
        });
      return undefined;
    }),

    "POST /computer/answer": post(16_384, async ({ id, text }) => {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT)
        return refuse("Write an answer.");
      const asked = desk.pending;
      if (!asked || asked.id !== id || asked.kind !== "question")
        return refuse("That question is no longer open.", 409);
      asked.settle({ type: "answer", text: text.trim() });
      return undefined;
    }),

    "POST /computer/control": post(1_024, async ({ to }) => {
      if (to !== "owner" && to !== "zorro") return refuse("Expected who takes control.");
      if (to === desk.control) return undefined;
      uploads.cancel();
      if (to === "owner") {
        desk.take();
        live.refresh();
        try {
          await session.use();
        } catch (error) {
          desk.release();
          throw error;
        }
        // What the owner does is theirs: only that they were there is recorded.
        await history.record({
          kind: "owner",
          summary: "You took control",
          status: "done",
          ...session.ofTask(),
        });
        return undefined;
      }
      session.dialog?.settle({ accept: false });
      session.blocked = undefined;
      desk.release();
      const asked = desk.pending;
      if (asked?.kind === "question") asked.settle({ type: "returned" });
      await session.browser?.save().catch((error) => log(messageOf(error)));
      await history.record({
        kind: "owner",
        summary: "You handed control back",
        status: "done",
        ...session.ofTask(),
      });
      return undefined;
    }),

    "POST /computer/input": post(65_536, async (body) => {
      if (desk.control !== "owner") return refuse("Take control first.", 409);
      if (session.acting) return refuse("Zorro is finishing a step. Try again in a moment.", 409);
      const input = parseInput(body, blockedHosts);
      // It may change what the owner was shown.
      uploads.cancel();
      await (await session.use()).input(input);
      return undefined;
    }),

    "POST /computer/upload/start": post(1_024, async () => json({ ok: true, upload: await uploads.start() })),

    // Base64 takes a third more. The rest leaves room to tell the owner that a file is too large.
    "POST /computer/upload/send": post(2 * MAX_UPLOAD, async (body) =>
      json({ ok: true, outcome: await uploads.send(body) }),
    ),

    "POST /computer/upload/cancel": post(1_024, async ({ id }) =>
      uploads.cancel(String(id)) ? undefined : refuse("That upload is no longer open.", 409),
    ),

    "POST /computer/dialog": post(16_384, async ({ accept, text }) => {
      if (typeof accept !== "boolean" || (text !== undefined && typeof text !== "string"))
        return refuse("Expected an answer.");
      const { dialog } = session;
      if (!dialog) return refuse("That message is no longer open.", 409);
      dialog.settle({ accept, ...(text === undefined ? {} : { text }) });
      return undefined;
    }),

    "POST /computer/stop": post(1_024, async () =>
      (await tasks.stop()) ? undefined : refuse("No task is running.", 409),
    ),

    "POST /computer/clear": post(1_024, async () => {
      if (tasks.busy) return refuse("Stop the task first.", 409);
      uploads.cancel();
      await session.shut();
      desk.release();
      await clearProfile(directory);
      await history.forgetPictures();
      await history.record({
        kind: "owner",
        summary: "You cleared all logins and browsing data",
        status: "done",
      });
      return undefined;
    }),

    "POST /computer/import": post(MAX_IMPORT, async ({ cookies }) => {
      const list = parseCookies(cookies);
      const taken = await (await session.use()).importCookies(list);
      await history.record({ kind: "owner", summary: `You imported cookies (${taken})`, status: "done" });
      return json({ ok: true, imported: taken });
    }),

    "POST /computer/revoke": post(1_024, async ({ id }) => {
      const found = await store.commit(({ permissions }) => {
        const index = permissions.findIndex((item) => item.id === id);
        return index < 0 ? undefined : { ...permissions.splice(index, 1)[0]! };
      });
      if (!found) return refuse("That permission is already gone.", 404);
      await history.record({
        kind: "owner",
        site: found.site,
        summary: `You withdrew the permission for ${found.site}`,
        status: "done",
      });
      return undefined;
    }),

    "POST /computer/file/delete": post(1_024, async ({ id }) =>
      (await history.deleteFile(id)) ? undefined : refuse("That file is already gone.", 404),
    ),
  };
}
