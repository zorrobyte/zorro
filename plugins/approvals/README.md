# Approvals

`/approvals` lists local actions, requests to connected apps, workspace and machine commands,
and steps in Zorro's browser that await the owner. The chat shows the first few as folded cards below the conversation.

This plugin stores nothing and decides nothing.

- `GET /approvals/data` reads `/actions`, `/connections/requests`, `/workspace/activity`, `/machines/requests` and `/computer/state` through
  `zorro.get`, and translates them in `sources.ts`.
- `/connections/state` has the payload and digest of app requests, but also asks Composio about every app. It is read
  when a new request appears, one read at a time, and what it says is kept in memory for ten minutes. After a failure
  the same requests are not asked about again for a minute. Without payload and digest a request has no buttons here,
  only a link to its page.
- Each item carries the plugin's own POST route and the exact body for each decision. The page sends that. The plugin
  that asked still checks the id, the digest, the expiry and the rules.
- A source is `on`, `off` (switched off), `missing` (no plugin) or `error`. An error is never repeated to the page or
  the log, because it can contain anything.
- An approval is not an outcome. After a decision the page says so and links to the history, where the result is.

## Phone alerts

The notify plugin alerts for what `zorro.services.pendingApprovals` lists. Local actions and connected apps add their
requests there themselves. This plugin adds those of the sources marked `relayed` in `sources.ts`, which are workspace
commands, machine commands and browser steps, with `addPendingApprovals`. It passes on only the id and the time, reads the state anew at
each call and keeps no list. So a request leaves the service as soon as its plugin says it was decided or has expired.
Questions in the browser are left out, because they need an answer and not an approval. A source that fails or takes
longer than a third of the usual time counts as empty for that call and does not hold up the others.

A plugin that starts to call `addPendingApprovals` itself has to lose its `relayed` mark in the same change. Otherwise its
requests are counted twice.

## The count in the chat

`approvals.js` runs before `nav.js` and is the only one that asks. It keeps `window.zorroApprovals` as
`{ served, count }` and sends the event `zorro-approvals` when that changes, also right after a decision. `nav.js` shows
the count in the menu and below the cards. When `served` is false, because the plugin is off or none of its sources can
be read, `nav.js` counts local actions from `/actions` instead.

## What the kernel provides

`get` is optional in `src/plugin.ts`. Without it every source is `error`. In `src/kernel.ts`, next to `now` in the
`zorro` object:

```ts
get: (path) => routes[`GET ${path}`]?.(new Request(new URL(path, "http://localhost"))),
```

`routes` is the table the kernel already builds after the plugins have started.

## Another source

Add an adapter to `sources.ts`. It needs a GET route that lists what waits, and a POST route that decides by id.
