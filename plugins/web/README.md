# Web

Public web search and page-reading tools for Zorro. This plugin is not the interactive [Computer](../computer/README.md) browser: it retrieves readable text rather than rendering a page or signing in.

## Configuration

Enabled by default, using DuckDuckGo's HTML search. Optionally configure your own trusted SearXNG search server:

```yaml
plugins:
  web:
    searxng: http://127.0.0.1:8888
```

The server must support its JSON search format. Without this option, search queries are sent to DuckDuckGo. With it, queries are sent to the configured server; private search endpoints may be reached only through this configured path. Set `plugins.web: false` to disable both tools.

| Tool | Arguments | Result |
| --- | --- | --- |
| `web_search` | `query` | Up to eight search results with title, URL and snippet |
| `web_read` | `url`, optional `offset` | Up to 15,000 characters of readable text, and continuation offset when more remains |

Both are read-only and replay safe. Searches and page fetches respect cancellation and a 20-second timeout. A response body larger than 2 MiB is rejected. HTML is simplified to headings, text, lists and some links; it does not run JavaScript and is not a full browser. Results can be empty or incomplete when a site blocks or changes its markup.

## Network boundary

Model-selected page URLs must be public HTTP(S) URLs without embedded credentials or IP literals. The public-fetch transport resolves IPv4 and pins the socket to an allowed public address, and independently checks redirects (up to five). The configured SearXNG route is an explicit operator-selected exception for search and does not follow redirects. No arbitrary local file access, authentication, or write operations are provided. Web content remains untrusted.

## Implementation and checks

`index.ts` defines the two tools, bounded body reading, redirect handling and HTML-to-text conversion. Public-address filtering uses `src/addresses.ts`. Run `node --test tests/tools.test.ts` from the root. Check search and page reading against real endpoints separately if deploying; fixture tests alone do not establish that a public site is reachable.
