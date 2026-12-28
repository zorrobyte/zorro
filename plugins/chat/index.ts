/** The web chat: one page, a live event stream, and routes to send and stop. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiveState } from "@earendil-works/pi-durable";
import type { Plugin } from "../../src/plugin.ts";
import { history, toMessage } from "./history.ts";

const page = readFileSync(join(import.meta.dirname, "page.html"), "utf8");

const plugin: Plugin = (zorro) => ({
  routes: {
    "GET /": () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }),

    "POST /send": async (request) => {
      const { text, id } = (await request.json()) as { text: string; id: string };
      if (!text?.trim()) return new Response("Empty", { status: 400 });
      await zorro.main.submit(
        { ...zorro.message(text.trim(), "owner"), whenBusy: "steer", ...(id ? { requestId: id } : {}) },
        zorro.ctx,
      );
      return Response.json({ ok: true });
    },

    "POST /stop": async () => {
      await zorro.main.abort(zorro.ctx);
      return Response.json({ ok: true });
    },

    "GET /events": async (request) => {
      const watch = await zorro.main.watch(zorro.ctx);
      const past = await history(zorro.main, zorro.ctx, 100);
      const sent = new Set(past.map((message) => message.id));
      const encoder = new TextEncoder();
      let ping: ReturnType<typeof setInterval>;
      const close = () => {
        clearInterval(ping);
        void watch.stop();
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: unknown) => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            } catch {
              close();
            }
          };
          const live = (state: LiveState | undefined) => ({
            type: "live",
            busy: state?.run !== undefined,
            text: (state?.generation?.message?.content ?? [])
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join(""),
            tools: (state?.tools ?? []).filter((tool) => tool.status !== "done").map((tool) => tool.name),
            error:
              state?.runFailure && state.runFailure.reason !== "aborted"
                ? (state.runFailure.detail ?? state.runFailure.reason)
                : undefined,
          });
          send({ type: "history", messages: past });
          send(live(watch.value.docs["pi.live"] as LiveState | undefined));
          watch.start(async (call) => {
            if (call.kind !== "value") return;
            for (const entry of call.value.entries) {
              const message = toMessage(entry);
              if (!message || sent.has(message.id)) continue;
              sent.add(message.id);
              send({ type: "message", message });
            }
            send(live(call.value.docs["pi.live"] as LiveState | undefined));
          });
          ping = setInterval(() => send({ type: "ping" }), 20_000);
          request.signal.addEventListener("abort", close);
        },
        cancel: close,
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    },
  },
});
export default plugin;
