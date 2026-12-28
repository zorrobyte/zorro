import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { local } from "../../src/addresses.ts";
import { readable } from "../web/index.ts";

export function watchUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !url.hostname.includes(".") ||
    /^[\d.]+$/.test(url.hostname)
  )
    throw new Error("Watch URLs must use a public HTTPS hostname with no embedded credentials.");
  return url;
}

export async function readWatchPage(url: URL, abortSignal?: AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(abortSignal ? [abortSignal] : [])]);
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  const [address] = await resolver.resolve4(url.hostname);
  if (!address || local.check(address)) throw new Error("The watch hostname has no usable public address.");
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const req = request(
      url,
      {
        signal,
        family: 4,
        lookup: (_host, _options, callback) => callback(null, address, 4),
        headers: { "user-agent": "Zorro watch", accept: "text/plain,text/html,application/json" },
      },
      async (response) => {
        try {
          if (response.statusCode !== 200) {
            response.destroy();
            throw new Error(`Watch read returned HTTP ${response.statusCode}.`);
          }
          const contentType = String(response.headers["content-type"] ?? "");
          if (!/^(text\/|application\/(json|xml))/i.test(contentType)) {
            response.destroy();
            throw new Error("Watch response must be text.");
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of response) {
            bytes += chunk.length;
            if (bytes > 512 * 1024) {
              response.destroy();
              throw new Error("Watch response exceeds 512 KiB.");
            }
            chunks.push(chunk);
          }
          const body = Buffer.concat(chunks).toString("utf8");
          const text = /html/i.test(contentType) ? readable(body) : body;
          const normalized = text.replace(/\s+/g, " ").trim();
          if (!normalized) throw new Error("Watch returned an empty page.");
          resolve(normalized);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}
