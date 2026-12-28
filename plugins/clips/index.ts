/**
 * Video clips from images in the library, made on this computer with ffmpeg. Off unless configured:
 *
 *   plugins:
 *     clips:
 *       enabled: true
 *       ffmpeg: /usr/bin/ffmpeg   # absolute path; needs libx264 and aac
 *       timeoutSeconds: 600       # optional; for each run of ffmpeg
 *
 * The owner chooses the images, and optionally a narration, at /clips. Each request becomes a durable clip that work.ts
 * makes and keeps in the library. There is no tool for the model.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readJson, sendJson } from "../../src/http.ts";
import type { Plugin } from "../../src/plugin.ts";
import { Problem } from "../library/images.ts";
import { faultOf } from "../render/faults.ts";
import { Refusal } from "../render/request.ts";
import { createFfmpeg } from "./ffmpeg.ts";
import { openFolders } from "./folders.ts";
import { checkPicture, soundOf } from "./inputs.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { parseWanted, type Wanted } from "./request.ts";
import { readSettings } from "./settings.ts";
import { type Clip, Clips, copyOf, settle, viewOf } from "./state.ts";
import { createWork } from "./work.ts";

const MAX_ACTIVE = 5;
const MAX_BODY = 64 * 1024;
const HEADERS = {
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const plugin: Plugin = (zorro, options) => {
  const { ctx } = zorro;
  const settings = readSettings(options);
  const ffmpeg =
    "problem" in settings ? undefined : createFfmpeg(settings, (message) => zorro.log("clips", message));
  const folders = openFolders(zorro.home);
  const work = createWork({ zorro, folders, ...(ffmpeg ? { ffmpeg } : {}) });
  const script = readFileSync(join(import.meta.dirname, "app.js"), "utf8");

  const problem = async (): Promise<string | undefined> => {
    if ("problem" in settings) return settings.problem;
    if (!zorro.services.artifacts || !zorro.services.clips)
      return "The library plugin offers no place to keep clips.";
    return ffmpeg?.problem();
  };
  const read = async () => (await zorro.harness.snapshot(Clips, ctx))?.clips ?? {};
  const show = (clip: Clip) => viewOf(clip, work.isMaking(clip.id));

  const checkRoom = (clips: Record<string, Clip>) => {
    if (Object.values(clips).filter(({ status }) => status === "active").length >= MAX_ACTIVE)
      throw new Refusal(`${MAX_ACTIVE} clips are already being made. Wait for one or cancel it.`, 409);
  };
  const chosen = (clips: Record<string, Clip>, id: unknown): Clip => {
    if (typeof id !== "string" || !Object.hasOwn(clips, id)) throw new Refusal("There is no such clip.", 404);
    return clips[id]!;
  };

  const create = async ({ requestId, ...spec }: Wanted): Promise<Clip> => {
    /** The clip this request already made. */
    const earlier = (clips: Record<string, Clip>): Clip | undefined => {
      const found =
        requestId === undefined
          ? undefined
          : Object.values(clips).find((clip) => clip.requestId === requestId);
      const known = found && copyOf(found);
      if (known && !isDeepStrictEqual(known.spec, spec))
        throw new Refusal("That request id was already used for another clip.", 409);
      return known;
    };
    const known = earlier(await read());
    if (known) return known;

    const off = await problem();
    const { artifacts, clips: library } = zorro.services;
    if (off !== undefined || !artifacts || !library) throw new Refusal(off ?? "Clips are switched off.", 409);
    const versions = new Map<string, number>();
    for (const { image } of spec.cards) {
      if (versions.has(image)) continue;
      const stored = await artifacts.readImage(image);
      if (!stored) throw new Refusal(`There is no image ${image} in the library.`, 404);
      checkPicture(stored.bytes, stored.ext);
      versions.set(image, stored.version);
    }
    let narrationVersion: number | undefined;
    if (spec.narration !== undefined) {
      const stored = await library.readAudio(spec.narration);
      if (!stored) throw new Refusal(`There is no sound file ${spec.narration} in the library.`, 404);
      soundOf(stored.bytes);
      narrationVersion = stored.version;
    }

    const id = crypto.randomUUID();
    return zorro.harness.commit(async (tx) => {
      const { clips } = await tx.doc(Clips);
      const made = earlier(clips);
      if (made) return made;
      checkRoom(clips);
      const clip: Clip = {
        id,
        spec,
        versions: spec.cards.map(({ image }) => versions.get(image)!),
        ...(narrationVersion === undefined ? {} : { narrationVersion }),
        ...(requestId === undefined ? {} : { requestId }),
        at: Date.now(),
        taskId: await work.create(tx, id),
        runs: 0,
        status: "active",
      };
      clips[id] = clip;
      return copyOf(clip);
    }, ctx);
  };

  /** One that waits for its turn ends at once; the one being made is interrupted. */
  const cancel = async (id: unknown): Promise<Clip> => {
    const clip = await zorro.harness.commit(async (tx) => {
      const { clips } = await tx.doc(Clips);
      const found = chosen(clips, id);
      if (found.status !== "active") return copyOf(found);
      const now = Date.now();
      found.cancelAt ??= now;
      if (!work.isMaking(found.id)) settle(clips, found, { status: "cancelled" }, now);
      return copyOf(found);
    }, ctx);
    if (clip.status === "active") work.interrupt(clip.id);
    return clip;
  };

  /** Makes a clip that failed or was cancelled after all, from the same versions of the same files. */
  const restart = async (id: unknown): Promise<Clip> => {
    const { status } = chosen(await read(), id);
    if (status === "failed" || status === "cancelled") {
      const off = await problem();
      if (off !== undefined) throw new Refusal(off, 409);
    }
    return zorro.harness.commit(async (tx) => {
      const { clips } = await tx.doc(Clips);
      const clip = chosen(clips, id);
      if (clip.status === "done") throw new Refusal("That clip is already made.", 409);
      // Pressed twice.
      if (clip.status === "active") return copyOf(clip);
      checkRoom(clips);
      clip.taskId = await work.create(tx, clip.id);
      clip.status = "active";
      clip.runs = 0;
      delete clip.cancelAt;
      delete clip.endedAt;
      delete clip.error;
      return copyOf(clip);
    }, ctx);
  };

  const post = (run: (body: Record<string, unknown>) => Promise<Clip>) => async (request: Request) => {
    try {
      const body = await readJson(request, MAX_BODY);
      if (!body) throw new Refusal("Expected a JSON object.");
      return sendJson({ clip: show(await run(body)) });
    } catch (error) {
      if (error instanceof Refusal) return sendJson({ error: error.message }, error.status);
      if (error instanceof Problem) return sendJson({ error: error.message }, 400);
      zorro.log("clips", `a request failed: ${faultOf(error)}`);
      return sendJson({ error: "Something went wrong with making clips." }, 500);
    }
  };

  return {
    extension: { tasks: [work.task] },

    routes: {
      "GET /clips": () =>
        new Response(PAGE, {
          headers: {
            ...HEADERS,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY,
          },
        }),
      "GET /clips/app.js": () =>
        new Response(script, { headers: { ...HEADERS, "content-type": "text/javascript; charset=utf-8" } }),
      "GET /clips/jobs": async () => {
        const off = await problem();
        const clips = Object.values(await read()).sort((a, b) => b.at - a.at);
        return sendJson({
          enabled: off === undefined,
          ...(off === undefined ? {} : { problem: off }),
          clips: clips.map(show),
        });
      },
      "POST /clips": post((body) => create(parseWanted(body))),
      "POST /clips/cancel": post(({ id }) => cancel(id)),
      "POST /clips/restart": post(({ id }) => restart(id)),
    },

    async start() {
      if ("problem" in settings && options.enabled === true) zorro.log("clips", settings.problem);
      await zorro.harness.commit(async (tx) => {
        const { clips } = await tx.doc(Clips);
        const open = Object.values(clips).filter(({ status }) => status === "active");
        const tasks = await Promise.all(open.map((clip) => tx.task(clip.taskId)));
        for (const [index, clip] of open.entries()) {
          const task = tasks[index];
          if (task && task.state.status !== "terminal" && !task.abortRequested) continue;
          clip.taskId = await work.create(tx, clip.id);
        }
      }, ctx);
      if (ffmpeg)
        await folders
          .sweep()
          .catch((error) =>
            zorro.log(
              "clips",
              `could not sweep: ${error instanceof Problem ? error.message : faultOf(error)}`,
            ),
          );
    },
  };
};
export default plugin;
