/**
 * Real image generation and editing through friday-media, which runs on this machine. Off unless configured:
 *
 *   plugins:
 *     render:
 *       enabled: true
 *       tokenEnv: FRIDAY_INTERNAL_TOKEN   # name of the variable in secrets.env that holds Friday's token
 *       url: http://127.0.0.1:7720        # optional; loopback only
 *       pollSeconds: 3                    # optional
 *
 * A request becomes a durable render: work.ts sends it, follows it and keeps the image in the library, where the
 * gallery shows it. The outcome comes back to the chat that asked, as a message.
 */
import { defineTool, section, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { readJson, sendJson } from "../actions/json.ts";
import { type Origin, originOf } from "../actions/origin.ts";
import { faultOf } from "./faults.ts";
import { createFriday } from "./friday.ts";
import { openPictures, Problem, type Size, sizeLike, toInput } from "./pictures.ts";
import { MAX_SEED, parseWanted, Refusal, type Wanted } from "./request.ts";
import { readSettings } from "./settings.ts";
import { type ConversationId, copyOf, isOpen, type Render, RenderReceipt, Renders, viewOf } from "./state.ts";
import { createWork, wake } from "./work.ts";

const HOUR = 3_600_000;
/** Friday pauses its jobs during calls and shares the GPU, so a job may rightly wait for long. */
const PATIENCE = 6 * HOUR;
const MAX_ACTIVE = 10;
const MAX_BODY = 64 * 1024;
const OWN_WORDS = /^(Friday could not make it|Friday media refused the job):.*$/s;
const RENDER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Caller = {
  by: Render["by"];
  from: ConversationId;
  origin(tx: Tx): Promise<Origin>;
  /** The tool call, whose replay must find the same render. */
  call?: ToolExecutionApi["taskId"];
};

const plugin: Plugin = (zorro, options) => {
  const { ctx } = zorro;
  const { owner } = zorro.config;
  const settings = readSettings(options);
  const service = "problem" in settings ? undefined : { friday: createFriday(settings), poll: settings.poll };
  const pictures = openPictures(zorro.home);
  const work = createWork({ zorro, pictures, service });
  const closing = new AbortController();

  const problem = () => {
    if ("problem" in settings) return settings.problem;
    return zorro.services.artifacts ? undefined : "The library plugin offers no place to keep images.";
  };
  const read = async () => (await zorro.harness.snapshot(Renders, ctx))?.renders ?? {};
  const newest = async () =>
    Object.values(await read())
      .sort((a, b) => b.at - a.at)
      .map(viewOf);

  const create = async (wanted: Wanted, caller: Caller): Promise<Render> => {
    if (caller.call !== undefined) {
      const id = (await zorro.harness.snapshot(RenderReceipt, caller.call, ctx))?.id;
      const known = id === undefined ? undefined : (await read())[id];
      if (known) return copyOf(known);
    }
    const off = problem();
    if (off) throw new Refusal(off, 409);

    let size: Size = wanted.size ?? { width: 1024, height: 1024 };
    let image: Render["image"];
    if (wanted.image !== undefined) {
      const stored = await zorro.services.artifacts!.readImage(wanted.image);
      if (!stored) throw new Refusal(`There is no image ${wanted.image} in the library.`, 404);
      try {
        const picture = await toInput(stored.bytes, stored.ext);
        if (!wanted.size) size = sizeLike(picture);
      } catch (error) {
        if (error instanceof Problem) throw new Refusal(error.message);
        throw error;
      }
      image = { id: wanted.image, version: stored.version };
    }

    const id = crypto.randomUUID();
    const seed = wanted.seed ?? Math.floor(Math.random() * (MAX_SEED + 1));
    return zorro.harness.commit(async (tx) => {
      const { renders } = await tx.doc(Renders);
      const receipt = caller.call === undefined ? undefined : await tx.doc(RenderReceipt, caller.call);
      const known =
        receipt?.id !== undefined
          ? renders[receipt.id]
          : wanted.requestId !== undefined
            ? Object.values(renders).find((render) => render.requestId === wanted.requestId)
            : undefined;
      if (known) return copyOf(known);
      if (Object.values(renders).filter((render) => render.status === "active").length >= MAX_ACTIVE)
        throw new Refusal(`${MAX_ACTIVE} images are already being made. Wait for one or cancel it.`, 409);
      const origin = await caller.origin(tx);
      const at = Date.now();
      const render: Render = {
        id,
        kind: image ? "image.edit" : "image.generate",
        title: wanted.title,
        prompt: wanted.prompt,
        ...size,
        seed,
        ...(image ? { image } : {}),
        by: caller.by,
        origin,
        from: caller.from,
        ...(wanted.requestId === undefined ? {} : { requestId: wanted.requestId }),
        at,
        deadline: at + PATIENCE,
        taskId: await work.create(tx, id),
        tries: 0,
        status: "active",
        reported: false,
      };
      renders[id] = render;
      if (receipt) receipt.id = id;
      return copyOf(render);
    }, ctx);
  };

  /** Asks for a cancel. The task carries it out, also when Friday cannot be reached right now. */
  const cancel = (id: unknown): Promise<Render> =>
    zorro.harness.commit(async (tx) => {
      const { renders } = await tx.doc(Renders);
      if (typeof id !== "string" || !RENDER_ID.test(id) || !Object.hasOwn(renders, id))
        throw new Refusal("There is no such render.", 404);
      const render = renders[id]!;
      if (render.status !== "active" || render.cancelAt !== undefined) return copyOf(render);
      render.cancelAt = Date.now();
      const copy = copyOf(render);
      await wake(tx, render);
      return copy;
    }, ctx);

  /** An unexpected fault in words that may be shown. */
  const shown = (error: unknown) => {
    zorro.log("render", `a request failed: ${faultOf(error)}`);
    return "Something went wrong with image rendering.";
  };
  const post = (run: (body: Record<string, unknown>) => Promise<Render>) => async (request: Request) => {
    try {
      const body = await readJson(request, MAX_BODY);
      if (!body) throw new Refusal("Expected a JSON object.");
      return sendJson({ render: viewOf(await run(body)) });
    } catch (error) {
      if (error instanceof Refusal) return sendJson({ error: error.message }, error.status);
      return sendJson({ error: shown(error) }, 500);
    }
  };

  /** For tools: a refusal is an answer the model can act on. */
  const answer = async (run: () => Promise<string>) => {
    try {
      return say(await run());
    } catch (error) {
      if (error instanceof Refusal) return { ...say(error.message), isError: true };
      throw new Error(shown(error));
    }
  };
  /** The chat that asked, or the main one when it was background work the owner does not read. */
  const chatFor = async (id: ConversationId) =>
    ((await zorro.services.threads?.()) ?? []).some((thread) => thread.id === id) ? id : zorro.main.id;
  const order = (input: Record<string, unknown>, api: Pick<ToolExecutionApi, "taskId" | "conversationId">) =>
    answer(async () => {
      const given = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      const { id, title } = await create(parseWanted(given), {
        by: "zorro",
        from: await chatFor(api.conversationId),
        origin: (tx) => originOf(tx, api.taskId, zorro.main.id, () => undefined),
        call: api.taskId,
      });
      return `Accepted ${JSON.stringify(title)} as render ${id}. It is not made yet: the outcome will arrive here as a message.`;
    });

  const common = {
    title: opt(str({ description: "Short title for the library" })),
    width: opt(num({ description: "With height: multiples of 16 from 256 to 2048, such as 1344 by 768" })),
    height: opt(num()),
    seed: opt(num({ description: "Only to repeat an earlier result" })),
  };

  return {
    extension: {
      tasks: [work.task],
      ...(service
        ? {
            sections: [
              section(
                "render",
                () =>
                  `You can make real pictures on ${owner}'s own GPU: image_generate from a description, image_edit from an image in the library. They work in the background and the outcome arrives as a message, so say you are on it and carry on. An image exists only once that message says so. For diagrams and simple shapes library_create is quicker.`,
              ),
            ],
            tools: [
              defineTool({
                name: "image_generate",
                description:
                  "Make a new picture, such as a photo or an illustration, in the background. It is kept in the library.",
                parameters: obj({
                  prompt: str({ description: "What the picture shows, in detail" }),
                  ...common,
                }),
                replay: "safe",
                execute: (input, api) => order({ ...input }, api),
              }),
              defineTool({
                name: "image_edit",
                description:
                  "Make a changed copy of an image in the library, in the background. The original stays as it is. Without a size it keeps the shape of the original.",
                parameters: obj({
                  image: str({ description: "Library id of the image" }),
                  prompt: str({ description: "What to change and what to keep" }),
                  ...common,
                }),
                replay: "safe",
                execute: (input, api) => order({ ...input }, api),
              }),
              defineTool({
                name: "image_status",
                description: "See which pictures are being made and how the last ones ended.",
                parameters: obj({}),
                replay: "safe",
                execute: async () => {
                  const lines = (await newest()).slice(0, 10).map((render) => {
                    const note = render.error ?? render.trouble;
                    const kept = render.result ? `, library id ${render.result.id}` : "";
                    return `- ${render.id}: ${JSON.stringify(render.title)} ${render.status}${kept}${note ? ` (${JSON.stringify(note)})` : ""}`;
                  });
                  return say(lines.join("\n") || "No pictures yet.");
                },
              }),
              defineTool({
                name: "image_cancel",
                description: `Stop making a picture. Only when ${owner} asks.`,
                parameters: obj({ id: str({ description: "Id of the render" }) }),
                replay: "safe",
                execute: ({ id }) =>
                  answer(async () => {
                    const { status } = await cancel(id);
                    return status === "active" ? "It is being cancelled." : `It had ended already: ${status}`;
                  }),
              }),
            ],
          }
        : {}),
    },

    routes: {
      "GET /renders": async () => {
        const off = problem();
        return sendJson({
          enabled: off === undefined,
          ...(off === undefined ? {} : { problem: off }),
          ...(service ? { friday: await service.friday.health(closing.signal) } : {}),
          renders: await newest(),
        });
      },
      "POST /renders": post((body) =>
        create(parseWanted(body), {
          by: "owner",
          from: zorro.main.id,
          origin: async () => ({
            attended: true,
            task: `render:${crypto.randomUUID()}`,
            source: "owner",
            conversation: zorro.main.id,
          }),
        }),
      ),
      "POST /renders/cancel": post(({ id }) => cancel(id)),
    },

    async start() {
      if ("problem" in settings && options.enabled === true) zorro.log("render", settings.problem);
      const active = await zorro.harness.commit(async (tx) => {
        const { renders } = await tx.doc(Renders);
        // Earlier versions kept Friday's own words here.
        for (const render of Object.values(renders))
          if (render.error && OWN_WORDS.test(render.error))
            render.error = render.error.replace(OWN_WORDS, "$1.");
        const open = Object.values(renders).filter(isOpen);
        const tasks = await Promise.all(open.map((render) => tx.task(render.taskId)));
        for (const [index, render] of open.entries()) {
          const task = tasks[index];
          if (task && task.state.status !== "terminal" && !task.abortRequested) continue;
          delete render.wakeKey;
          render.taskId = await work.create(tx, render.id);
        }
        return new Set(open.filter((render) => render.status === "active").map((render) => render.id));
      }, ctx);
      await pictures
        .sweep(active)
        .catch((error) =>
          zorro.log(
            "render",
            `could not sweep: ${error instanceof Problem ? error.message : faultOf(error)}`,
          ),
        );
    },
    stop: () => closing.abort(),
  };
};
export default plugin;
