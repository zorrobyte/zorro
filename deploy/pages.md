# Public pages

A static page from Spaces can have a public link, which anyone who has it can open without signing in. You approve each page yourself, see the [Spaces README](../plugins/spaces/README.md). This guide is about the part that answers those links. It is optional and off by default.

The app then opens a second port that serves one address, `GET /published/space?token=…`, and nothing else. The app itself stays behind its sign-in and does not change.

## Before you start

- You have a public HTTPS host name for this alone, such as `pages.example.com`. It must differ from the app's address. Another port on the app's name also works, but browsers share cookies between the ports of a name, so prefer a name of its own.
- The app's own address can stay on a private network. Only this one has to be public.

## Set it up

The same origin goes in two places. It is the exact HTTPS address, in lowercase and without a slash at the end.

1. In `~/.zorro/config.yaml`, for the links the backend makes:

   ```yaml
   plugins:
     spaces: { publicOrigin: https://pages.example.com }
   ```

2. In `~/.zorro/app.env`, for the port that answers them:

   ```ini
   ZORRO_PAGES_ORIGIN=https://pages.example.com
   ZORRO_PAGES_PORT=7803
   ```

   Both are needed, and there is no default port. It must differ from the ports of the app and the backend.

3. Add the site from [Caddyfile.pages.example](Caddyfile.pages.example) to your proxy, with your name and port.
4. Restart the backend and the app. The app's log then has a line about public pages.

With another proxy, pass on the address and the `Host` header unchanged, add no compression or cache, and keep the query out of every log, also the error log. The token in it is all that protects a page.

If a setting is missing or wrong, the app stops at once and says which one, so it never runs half set up.

**The app cannot tell whether the two origins are the same.** The backend's public answers do not name its origin. If they differ, Zorro shows links that do not work: they lead to the other address, or get a 404 here because of the `Host` header. Without `publicOrigin`, every link gets a 404.

## Check it

On the machine that runs Zorro, in bash or zsh:

```sh
none=$(printf '0%.0s' {1..64})
curl -si -H 'Host: pages.example.com' "http://127.0.0.1:7803/published/space?token=$none"
curl -s -o /dev/null -w '%{http_code}\n' "https://pages.example.com/published/space?token=$none"
curl -s -o /dev/null -w '%{http_code}\n' https://pages.example.com/history
curl -s -o /dev/null -w '%{http_code}\n' -I "https://pages.example.com/published/space?token=$none"
```

The first three must give 404. The last must give 404 from the example proxy, or 405 from Zorro if yours lets `HEAD` through. If `/history` gives anything else, take the site down.

Then publish a page, and open its link in a private window. This also shows that both origins are the same.

| Answer | Meaning |
| --- | --- |
| 200 | The approved page |
| 404 | The link is wrong or has ended, the `Host` header is not that of `ZORRO_PAGES_ORIGIN`, or `publicOrigin` is not set |
| 405 | Something other than `GET` |
| 503 | The backend is away, slow or busy, or its answer was not a public page |

To turn it off, remove both lines from `app.env`, restart the app and take the site out of the proxy. To end a single link, use Spaces.

## What it does

- It accepts only the exact address, as sent. Other spellings, such as `/x/../published/space` or an encoded letter, get the same 404 as a link that has ended.
- The backend gets the token and nothing else: no cookies, no other headers and no network address of the visitor.
- Visitors get the page with fixed headers, among them a policy without scripts, forms or outside content, and `no-store`. An answer of the backend that does not have this policy is never shown.
- It writes nothing to the log about requests, also when they fail.

## Limits

- Whoever has a link can pass it on. It works until you end or replace it.
- At most 16 requests wait for the backend at a time, and the others get a 503. There is no limit for each visitor. If someone floods the address, limit the rate at the proxy or a firewall.
- The [doctor](doctor.md) does not check these settings.
- The automated tests use a real backend, app and public port on one machine. They do not run Caddy, so check the proxy as above.
