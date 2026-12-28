/** The live view: state and pictures for everyone who has /computer open. */
import { setTimeout as delay } from "node:timers/promises";
import { PRIVATE } from "./http.ts";
import { messageOf } from "./results.ts";
import type { Session } from "./session.ts";

const FRAME_INTERVAL = 600;
const PING_INTERVAL = 20_000;

type Viewer = { send(event: unknown, optional?: boolean): void; close(): void };

export interface Live {
  /** Whether anybody is watching. */
  readonly watched: boolean;
  /** Tells everyone watching. Changes during an update go into one more. */
  refresh(): void;
  /** Takes the picture away, because there is no page any more. */
  blank(): void;
  /** A stream of events for one more viewer. */
  stream(request: Request): Promise<Response>;
  close(): void;
}

export function createLive(options: {
  view(): Promise<unknown>;
  session: Session;
  closing: AbortSignal;
  log(message: string): void;
}): Live {
  const { view, session, closing, log } = options;
  const viewers = new Set<Viewer>();
  let picture: string | undefined;

  let updating = false;
  let stale = false;
  const update = async () => {
    if (updating) return;
    updating = true;
    while (stale && viewers.size && !closing.aborted) {
      stale = false;
      try {
        const event = { type: "state", state: await view() };
        for (const viewer of viewers) viewer.send(event);
      } catch (error) {
        log(messageOf(error));
      }
    }
    updating = false;
  };
  const refresh = () => {
    stale = true;
    void update();
  };

  let filming = false;
  /** Pictures of the page, only while somebody watches. */
  const film = async () => {
    if (filming) return;
    filming = true;
    let address = "";
    try {
      while (viewers.size && !closing.aborted) {
        const current = session.browser;
        // A page with an open dialog cannot be drawn.
        if (current && !session.dialog) {
          const shot = await current.screenshot().catch(() => undefined);
          const data = shot?.toString("base64");
          if (data && data !== picture && current === session.browser) {
            picture = data;
            for (const viewer of viewers) viewer.send({ type: "picture", data }, true);
          }
          if (current === session.browser && current.url() !== address) {
            address = current.url();
            session.title = await current.title();
            refresh();
          }
        }
        await delay(FRAME_INTERVAL, undefined, { signal: closing }).catch(() => {});
      }
    } finally {
      filming = false;
    }
  };

  return {
    get watched() {
      return viewers.size > 0;
    },
    refresh,
    blank() {
      picture = undefined;
      for (const viewer of viewers) viewer.send({ type: "picture" });
    },
    async stream(request) {
      const encoder = new TextEncoder();
      const first = await view();
      let end = () => {};
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const viewer: Viewer = {
              send(event, optional = false) {
                const room = controller.desiredSize ?? 0;
                // A slow line skips pictures. One that cannot keep up at all reconnects.
                if (optional && room <= 6) return;
                if (room <= 0) return end();
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              },
              close: () => end(),
            };
            const ping = setInterval(() => viewer.send({ type: "ping" }), PING_INTERVAL);
            end = () => {
              if (!viewers.delete(viewer)) return;
              clearInterval(ping);
              request.signal.removeEventListener("abort", end);
              try {
                controller.close();
              } catch {
                // The other side closed it first.
              }
            };
            viewers.add(viewer);
            viewer.send({ type: "state", state: first });
            if (picture) viewer.send({ type: "picture", data: picture });
            request.signal.addEventListener("abort", end);
            if (request.signal.aborted) end();
            else {
              // Something may have changed since the first state was read.
              refresh();
              void film();
            }
          },
          cancel: () => end(),
        },
        new CountQueuingStrategy({ highWaterMark: 8 }),
      );
      return new Response(stream, { headers: { ...PRIVATE, "content-type": "text/event-stream" } });
    },
    close() {
      for (const viewer of [...viewers]) viewer.close();
    },
  };
}
