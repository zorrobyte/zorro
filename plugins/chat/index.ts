import { type LiveState, section } from "@earendil-works/pi-durable";
import { type ChatItem, toItem } from "../../src/history.ts";
import type { Plugin } from "../../src/plugin.ts";
import { readSource } from "./branch.ts";
import { channelLink } from "./channel.ts";
import { exportRoutes } from "./export.ts";
import { mediaInput, mediaRoutes } from "./media.ts";
import { ChatError, createThreads, entryId, Marks, marksView, Threads } from "./threads.ts";
import { createTranscripts } from "./transcripts.ts";

const PAGE = 50;

type Stream = { conversationId: number; send(event: unknown): void; close(): void };

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= 256;
const optionalText = (value: unknown, limit: number): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > limit) throw new ChatError(400, "Invalid text");
  return value.trim() || undefined;
};
const threadOf = (value: unknown): string | undefined => {
  if (value === undefined || typeof value === "string") return value;
  throw new ChatError(400, "Invalid thread");
};
const isEmoji = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 16 && /^\p{Extended_Pictographic}\S*$/u.test(value);

type Body = Record<string, unknown>;
const json = async (request: Request | Response): Promise<Body> => {
  const body = await request.json().catch(() => null);
  if (body === null || typeof body !== "object" || Array.isArray(body))
    throw new ChatError(400, "Expected JSON");
  return body;
};
/** Answers a `ChatError` with its status. */
const guard = (handler: (request: Request) => Promise<Response>) => async (request: Request) => {
  try {
    return await handler(request);
  } catch (error) {
    if (error instanceof ChatError) return new Response(error.message, { status: error.status });
    throw error;
  }
};
const ok = (extra: object = {}) => Response.json({ ok: true, ...extra });

const live = (state: LiveState | undefined) => {
  const slots = [...(state?.tools ?? []), ...(state?.nestedTools ?? [])];
  const tools = slots.filter((tool) => tool.status !== "done");
  const parked = tools.filter((tool) => tool.status === "sleeping" || tool.status === "waiting");
  return {
    type: "live",
    busy: state?.run !== undefined,
    text: (state?.generation?.message?.content ?? [])
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join(""),
    tools: tools.map((tool) => tool.name),
    /** Every step under way is parked: it waits for an answer, a signal or a time. */
    waiting: tools.length > 0 && parked.length === tools.length,
    compacting: (state?.compactions ?? []).length > 0,
    error:
      state?.runFailure && !["aborted", "reset"].includes(state.runFailure.reason)
        ? (state.runFailure.detail ?? state.runFailure.reason)
        : undefined,
  };
};

const plugin: Plugin = (zorro) => {
  const threads = createThreads(zorro);
  zorro.services.threads = threads.all;
  zorro.services.branchPoint = threads.branchPoint;
  zorro.services.chatTitleForAgent = threads.titleForZorro;
  zorro.services.channelChat = (provider, binding) =>
    threads.channel(channelLink(provider, binding), "Telegram");
  const streams = new Set<Stream>();
  const busy = new Map<number, boolean>();
  let detach: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const isChat = (id: number) => id === zorro.main.id || threads.isThread(id);
  const transcripts = createTranscripts(zorro, threads, isChat);
  zorro.services.pastChats = transcripts.pastChats;

  /** Sends the thread list to every open page, once a burst of changes is over. */
  const announce = () => {
    if (timer || stopped || !streams.size) return;
    timer = setTimeout(async () => {
      timer = undefined;
      try {
        const event = { type: "threads", threads: await threads.list() };
        for (const stream of [...streams]) stream.send(event);
      } catch (error) {
        if (!stopped) zorro.log("chat", `could not list threads: ${error}`);
      }
    }, 100);
  };

  return {
    extension: {
      sections: [
        section("chat_format", ({ conversationId }) =>
          isChat(conversationId)
            ? [
                "Your replies are shown as Markdown: headings, lists, tables, code blocks and links.",
                "Give the source of every claim that comes from the web, as a link or as a footnote: [^1] in the text and [^1]: https://… on its own line at the end.",
                "When a short choice would settle something, end with one line of options to tap: [[First option]] [[Second option]]. The one they tap comes back as their reply.",
                "For a checklist use lines like - [ ] item. They can tick items, and you will be told.",
                "To show a place, product or similar as a card, use a quote whose first line is only a link: > [Name](https://…) followed by > lines with details.",
              ].join("\n")
            : undefined,
        ),
        ...(transcripts.sections ?? []),
      ],
      tools: transcripts.tools,
      hooks: transcripts.hooks,
    },

    async start() {
      await threads.start();
      const observation = zorro.harness.observeCommits({
        advance({ changes }) {
          for (const change of changes) {
            // The list hears of a change before anything else here, whether or not a page is open.
            if (change.type === "entry") {
              threads.listCache.changed(change.value.conversationId);
              if (isChat(change.value.conversationId)) announce();
            } else if (change.type === "document" && change.kind === "change") {
              const { record, value, conversationId } = change;
              if (record.kind === Threads.definition.kind) announce();
              if (conversationId === undefined || !isChat(conversationId)) continue;
              if (record.kind === Marks.definition.kind) {
                threads.listCache.changed(conversationId, true);
                const event = { type: "marks", marks: marksView(value as Parameters<typeof marksView>[0]) };
                for (const stream of [...streams])
                  if (stream.conversationId === conversationId) stream.send(event);
                announce();
              } else if (record.kind === "pi.live") {
                const now = (value as LiveState).run !== undefined;
                if (busy.get(conversationId) !== now) {
                  threads.listCache.changed(conversationId);
                  announce();
                  if (!now && threads.isThread(conversationId)) threads.settleTitle(conversationId);
                }
                busy.set(conversationId, now);
              }
            }
          }
        },
        // Also after an error above: no change is heard from then on, so nothing may be kept.
        end: () => threads.listCache.close(),
      });
      // Not before, as `threads.start` may still have changed something.
      threads.listCache.follow();
      detach = () => {
        observation.detach();
        threads.listCache.close();
      };
    },

    async stop() {
      stopped = true;
      clearTimeout(timer);
      detach?.();
      for (const stream of [...streams]) stream.close();
      // The harness closes after this, and stopping a deleted thread needs it open.
      await threads.stop();
    },

    routes: {
      ...mediaRoutes(zorro),
      ...exportRoutes(threads),

      "GET /health": () => Response.json({ ok: true }),

      /**
       * Accepts a message, which is stored by the time this answers. Zorro's work on it goes on afterwards, whether or
       * not the client is still there. With an `id` the request can be repeated: see README.md.
       */
      "POST /send": guard(async (request) => {
        const body = await request.json().catch(() => null);
        const attachments: unknown = body?.attachments ?? [];
        if (
          typeof body?.text !== "string" ||
          (body.id !== undefined && !isId(body.id)) ||
          !Array.isArray(attachments) ||
          attachments.length > 20 ||
          !attachments.every(isId)
        )
          return new Response("Invalid message", { status: 400 });
        const text = body.text.trim();
        if (!text && !attachments.length) return new Response("Empty", { status: 400 });
        const accepted = await threads.send({
          thread: threadOf(body.thread),
          text,
          id: body.id,
          replyTo: body.replyTo === undefined ? undefined : entryId(body.replyTo),
          attachments,
          media: async () => {
            if (!attachments.length) return [];
            return mediaInput(zorro, attachments).catch((error) => {
              zorro.log("chat", `could not read an attachment: ${error}`);
              throw new ChatError(400, "Could not read an attachment. Attach it again.");
            });
          },
        });
        return ok(accepted);
      }),

      /** Whether a message sent with this `id` was accepted, and how far Zorro is with it. */
      "GET /send/status": guard(async (request) => {
        const query = new URL(request.url).searchParams;
        const id = query.get("id");
        if (!isId(id)) throw new ChatError(400, "Invalid id");
        return ok(await threads.sendStatus(query.get("thread") ?? undefined, id));
      }),

      /** Stops the work in one thread; in the main chat when the body is empty or names none. */
      "POST /stop": guard(async (request) => {
        const source = await request.text();
        // A body that was cut off must not stop another chat than the one it was for.
        const body: Body = source.trim() ? await json(new Response(source)) : {};
        await (await threads.open(threadOf(body.thread))).abort(zorro.ctx);
        return ok();
      }),

      "GET /threads": async () => Response.json({ threads: await threads.list() }),

      /** Makes a blank side chat, or with a `source` one that continues from that message: see README.md. */
      "POST /threads": guard(async (request) => {
        const body = await json(request);
        const title = optionalText(body.title, 120) ?? "";
        if (body.source === undefined) return ok({ id: await threads.create(title) });
        const source = readSource(body.source);
        if (!source) throw new ChatError(400, "Invalid source");
        if (!isId(body.requestId)) throw new ChatError(400, "Invalid request id");
        return ok({ id: await threads.branch({ source, title, requestId: body.requestId }) });
      }),

      /** Names, pins, archives, restores or deletes a thread. Only the given fields change. */
      "POST /threads/update": guard(async (request) => {
        const { id, title, pinned, archived, deleted } = await json(request);
        if (!isId(id)) throw new ChatError(400, "Invalid thread");
        const flag = (value: unknown) => {
          if (value !== undefined && typeof value !== "boolean")
            throw new ChatError(400, "Expected true or false");
          return value;
        };
        const name = optionalText(title, 120);
        if (title !== undefined && !name) throw new ChatError(400, "A thread needs a name");
        if (deleted === false) throw new ChatError(400, "A deleted thread cannot come back");
        await threads.update(id, {
          title: name,
          pinned: flag(pinned),
          archived: flag(archived),
          deleted: flag(deleted),
        });
        return ok();
      }),

      /** Marks a thread read through a message, or unread from its newest reply on with `unread: true`. */
      "POST /threads/read": guard(async (request) => {
        const { id, through, unread } = await json(request);
        if (!isId(id)) throw new ChatError(400, "Invalid thread");
        await threads.markRead(id, unread === true ? "none" : entryId(through));
        return ok();
      }),

      /** A page of messages: the newest, those `before` or `after` one, or those `around` one. */
      "GET /history": guard(async (request) => {
        const query = new URL(request.url).searchParams;
        const limit = Number(query.get("limit") ?? PAGE);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ChatError(400, "Invalid limit");
        const id = (name: string) => (query.has(name) ? entryId(query.get(name)) : undefined);
        const at = { before: id("before"), after: id("after"), around: id("around") };
        const conversation = await threads.open(query.get("thread"));
        return Response.json(await threads.page(conversation, limit, at));
      }),

      "GET /search": guard(async (request) => {
        const query = new URL(request.url).searchParams;
        const words = query.get("q")?.trim() ?? "";
        if (!words || words.length > 200) throw new ChatError(400, "Invalid search");
        const before = query.has("before") ? entryId(query.get("before")) : undefined;
        return Response.json(await threads.search(words, query.get("thread") ?? undefined, before));
      }),

      /** Starts a fresh context, or summarises the one there is. The messages stay visible. */
      "POST /context": guard(async (request) => {
        const body = await json(request);
        const thread = threadOf(body.thread);
        const note = optionalText(body.note, 4000);
        if (body.action === "reset") {
          await (await threads.openToWrite(thread)).reset(note, zorro.ctx);
          return ok();
        }
        if (body.action === "compact") return ok({ compacted: await threads.compact(thread, note) });
        throw new ChatError(400, "Expected reset or compact");
      }),

      /** `delete`, or `hide` from Zorro and `show` again. 409 while Zorro works, unless `stop` is set. */
      "POST /messages/context": guard(async (request) => {
        const { thread, id, action, turn, stop } = await json(request);
        if (action !== "delete" && action !== "hide" && action !== "show")
          throw new ChatError(400, "Expected delete, hide or show");
        await threads.changeContext(threadOf(thread), entryId(id), {
          action,
          turn: turn === true,
          stop: stop === true,
        });
        return ok();
      }),

      /** Sets the owner's reaction to a message; without an emoji, takes it back. */
      "POST /messages/react": guard(async (request) => {
        const { thread, id, emoji } = await json(request);
        if (emoji !== undefined && !isEmoji(emoji)) throw new ChatError(400, "Expected one emoji");
        await threads.react(threadOf(thread), entryId(id), emoji);
        return ok();
      }),

      "POST /messages/check": guard(async (request) => {
        const { thread, id, index, checked } = await json(request);
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0)
          throw new ChatError(400, "Invalid item");
        if (typeof checked !== "boolean") throw new ChatError(400, "Expected true or false");
        await threads.check(threadOf(thread), entryId(id), index, checked);
        return ok();
      }),

      "GET /events": guard(async (request) => {
        const conversation = await threads.open(new URL(request.url).searchParams.get("thread"));
        const watch = await conversation.watch(zorro.ctx);
        const read = async () => {
          const page = await threads.page(conversation, 100);
          // Read again: a mark set while the page was read is not in it, and its event came before this stream.
          return { page, marks: await threads.marks(conversation) };
        };
        const { page, marks } = await read().catch(async (error) => {
          await watch.stop();
          throw error;
        });
        const past = {
          ...page,
          marks,
          messages: page.messages.filter((item) => !marks.deleted.includes(item.id)),
        };
        // Everything up to here is in the page, or is nothing the owner sees.
        let newest = Math.max(Number(page.messages.at(-1)?.id ?? 0), watch.value.entries.at(-1)?.id ?? 0);
        const encoder = new TextEncoder();
        let ping: ReturnType<typeof setInterval>;
        let closed = false;
        let streamController: ReadableStreamDefaultController<Uint8Array>;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          streams.delete(self);
          request.signal.removeEventListener("abort", close);
          clearInterval(ping);
          void watch.stop();
        };
        const close = () => {
          if (closed) return;
          cleanup();
          streamController.close();
        };
        const send = (event: unknown) => {
          if (closed) return;
          // EventSource reconnects with fresh history if a stalled client falls behind.
          if ((streamController.desiredSize ?? 0) <= 0) return close();
          try {
            streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            close();
          }
        };
        const self: Stream = { conversationId: conversation.id, send, close };
        const stream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              streamController = controller;
              streams.add(self);
              send({ type: "history", thread: threads.threadId(conversation), ...past });
              send(live(watch.value.docs["pi.live"] as LiveState | undefined));
              announce();
              watch.start(async (call) => {
                if (call.kind !== "value") return close();
                // A burst pushed entries out of the window before they were sent.
                if ((call.value.before ?? 0) > newest) return close();
                const fresh: ChatItem[] = [];
                for (const entry of call.value.entries) {
                  if (entry.id <= newest) continue;
                  newest = entry.id;
                  const item = toItem(entry);
                  if (item) fresh.push(item);
                }
                try {
                  for (const item of fresh)
                    send({ type: "message", message: await threads.forClient(conversation, item) });
                } catch (error) {
                  // These entries count as sent by now. The history of the next connection has them.
                  if (!closed) zorro.log("chat", `could not send a message to a page: ${error}`);
                  return close();
                }
                send(live(call.value.docs["pi.live"] as LiveState | undefined));
              });
              ping = setInterval(() => send({ type: "ping" }), 20_000);
              request.signal.addEventListener("abort", close);
              // The client may have left, or Zorro begun to stop, while the history was read.
              if (request.signal.aborted || stopped) close();
            },
            cancel: cleanup,
          },
          new CountQueuingStrategy({ highWaterMark: 64 }),
        );
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }),
    },
  };
};
export default plugin;
