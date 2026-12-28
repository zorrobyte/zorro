/** Search the web and read pages. */
import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";

const PAGE = 15_000;

export function readable(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|noscript|svg|template|iframe|nav|footer)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, " ")
    .replace(/<a\s[^>]*href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<h[1-6][^>]*>/gi, "\n\n# ")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<(br|\/p|\/div|\/tr|\/h[1-6]|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Math.min(Number(code), 0x10ffff)))
    .replace(/&(\w+);/g, (all, name) => entities[name] ?? all)
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const plugin: Plugin = (_zorro, options) => {
  const get = (url: string) =>
    fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; personal assistant)",
        accept: "text/html,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(20_000),
    });
  /** Private SearXNG when configured, else DuckDuckGo's plain HTML page. */
  const search = async (query: string): Promise<string> => {
    if (options.searxng) {
      const response = await get(`${options.searxng}/search?format=json&q=${encodeURIComponent(query)}`);
      const { results } = (await response.json()) as {
        results: { title: string; url: string; content?: string }[];
      };
      return results
        .slice(0, 8)
        .map((r) => `${r.title}\n${r.url}\n${r.content ?? ""}`)
        .join("\n\n");
    }
    const html = await (await get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`)).text();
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
          execute: async ({ query }) => say((await search(query)) || "No results."),
        }),
        defineTool({
          name: "web_read",
          description: "Read a web page as text.",
          parameters: obj({
            url: str(),
            offset: opt(num({ description: "Where to continue in a long page" })),
          }),
          replay: "safe",
          execute: async ({ url, offset = 0 }) => {
            const response = await get(url);
            const body = await response.text();
            const text = /html/.test(response.headers.get("content-type") ?? "") ? readable(body) : body;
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
