import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

/** Serves a fetch-style handler on this machine only. */
export function serve(
  port: number,
  handler: (request: Request) => Response | Promise<Response>,
): Promise<Server> {
  const server = createServer(async (incoming, outgoing) => {
    const gone = new AbortController();
    outgoing.on("close", () => gone.abort());
    try {
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const response = await handler(
        new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url}`, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          signal: gone.signal,
          ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
        }),
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) outgoing.write(chunk);
      outgoing.end();
    } catch (error) {
      if (gone.signal.aborted) return;
      console.error(`${incoming.method} ${incoming.url}:`, error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end("Something went wrong");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
