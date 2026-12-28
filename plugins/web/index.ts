/** Search the web and read pages. */
import { resolve4 } from "node:dns";
import { isIP } from "node:net";
import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { Agent } from "undici";
import { local } from "../../src/addresses.ts";
import { type Plugin, say } from "../../src/plugin.ts";

// Pin the connection to an approved address so a model-selected URL cannot read the local API.
const publicWeb = new Agent({
  autoSelectFamily: false,
  connect: {
    family: 4,
    lookup: (host, _opts, callback) => {
      resolve4(host, (error, answers) => {
        const ip = answers?.find((address) => !local.check(address));
        if (error || !ip) callback(error ?? new Error("No public IPv4 address"), "", 4);
        else callback(null, ip, 4);
      });
    },
  },
});
const PAGE = 15_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

async function responseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("The web response exceeds the 2 MiB limit.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export function readable(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|noscript|svg|template|iframe|nav|footer)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, " ")
    .replace(/<a\s[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<h[1-6][^>]*>/gi, "\n\n# ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|\/p|\/div|\/tr|\/h[1-6]|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Math.min(Number(code), 0x10ffff)))
    .replace(/&(\w+);/g, (all, name) => (Object.hasOwn(entities, name) ? entities[name]! : all))
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const plugin: Plugin = (_zorro, options) => {
  const get = async (url: string, abortSignal?: AbortSignal, privateSearch = false) => {
    const address = new URL(url);
    if (address.protocol !== "http:" && address.protocol !== "https:")
      throw new Error("Web tools require an HTTP or HTTPS URL.");
    const timeout = AbortSignal.timeout(20_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
    let target = address;
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (
        target.username ||
        target.password ||
        !["http:", "https:"].includes(target.protocol) ||
        (!privateSearch &&
          (isIP(target.hostname) || target.hostname.startsWith("[") || !target.hostname.includes(".")))
      )
        throw Error("Choose a public website without credentials.");
      const response = await fetch(target, {
        redirect: "manual",
        ...(!privateSearch ? { dispatcher: publicWeb } : {}),
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; personal assistant)",
          accept: "text/html,*/*;q=0.8",
        },
        signal,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || privateSearch) throw Error("Unexpected web redirect.");
      target = new URL(location, target);
    }
    throw Error("Too many redirects.");
  };
  /** Private SearXNG when configured, else DuckDuckGo's plain HTML page. */
  const search = async (query: string, abortSignal?: AbortSignal): Promise<string> => {
    if (options.searxng) {
      const endpoint = `${String(options.searxng).replace(/\/$/, "")}/search`;
      const response = await get(`${endpoint}?format=json&q=${encodeURIComponent(query)}`, abortSignal, true);
      if (!response.ok) throw new Error(`Web search failed (HTTP ${response.status}).`);
      const { results } = JSON.parse(await responseText(response)) as {
        results: { title: string; url: string; content?: string }[];
      };
      return results
        .slice(0, 8)
        .map((r) => `${r.title}\n${r.url}\n${r.content ?? ""}`)
        .join("\n\n");
    }
    const response = await get(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      abortSignal,
    );
    if (!response.ok) throw new Error(`Web search failed (HTTP ${response.status}).`);
    const html = await responseText(response);
    const found = html.matchAll(
      /class="result__a" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g,
    );
    return [...found]
      .map(([, href, title, snippet]) => {
        const link = new URL(href!.replaceAll("&amp;", "&"), "https://duckduckgo.com");
        return `${readable(title!)}\n${link.searchParams.get("uddg") ?? link.href}\n${readable(snippet!)}`;
      })
      .filter((result) => !result.includes("duckduckgo.com/y.js"))
      .slice(0, 8)
      .join("\n\n");
  };
  return {
    extension: {
      tools: [
        defineTool({
          name: "web_search",
          description: "Search the web. Use it for anything current or that you are not sure of.",
          parameters: obj({ query: str() }),
          replay: "safe",
          execute: async ({ query }, _api, ctx) =>
            say((await search(query, ctx.abortSignal)) || "No results."),
        }),
        defineTool({
          name: "web_read",
          description: "Read a web page as text.",
          parameters: obj({
            url: str(),
            offset: opt(num({ description: "Where to continue in a long page" })),
          }),
          replay: "safe",
          execute: async ({ url, offset = 0 }, _api, ctx) => {
            if (!Number.isSafeInteger(offset) || offset < 0)
              return { ...say("The offset must be a nonnegative integer."), isError: true };
            const response = await get(url, ctx.abortSignal);
            const body = await responseText(response);
            const text = /html/i.test(response.headers.get("content-type") ?? "") ? readable(body) : body;
            const more = text.length > offset + PAGE ? `\n\n[continues: offset ${offset + PAGE}]` : "";
            return {
              ...say(text.slice(offset, offset + PAGE) + more || "Empty page."),
              isError: !response.ok,
            };
          },
        }),
      ],
    },
  };
};
export default plugin;
