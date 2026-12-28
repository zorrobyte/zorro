# Activity

`/activity` shows what Zorro did and what came of it, newest first. It stores nothing: each look derives the list from
what the other plugins recorded.

| Route | |
| --- | --- |
| `GET /activity` | The page. `#<key>` opens one entry |
| `GET /activity/data` | The entries as JSON |

`/activity/data` takes these filters. Anything else, or a wrong value, is answered with 400.

| Filter | |
| --- | --- |
| `kind` | `job`, `notice`, `specialist`, `approval`, `action`; several with commas |
| `state` | `waiting`, `active`, `done`, `attention`, `ended`; several with commas |
| `source` | `jobs`, `notices`, `alerts`, `specialists`, `actions`, `connections`, `workspace`, `computer`, `machines`. Separate several with commas |
| `from`, `to` | Milliseconds since 1970, both included |
| `key` | One entry |
| `limit` | 1 to 100, default 30 |
| `cursor` | `next` of the page before. New entries do not shift the pages after it |

## What it says, and what it does not

- A run is listed only when the schedule's history has it. Planned and overdue times are never read.
- An approval and its result are two entries that link to each other. There is no result before the work was started.
- Machine entries show the machine label, decision, times and exit code where available. Follow the link to see the exact command and output in Machines.
- `status` is the plugin's own word, `state` groups it, and `summary` says what it does not prove.
- Every entry has its `origin`. Where a plugin does not record one, it says so.
- Emails, addresses, arguments, commands, chat messages, briefs, answers, results and error texts are left out. Titles
  are fixed texts, except the owner's task titles and the names of app tools. Links lead to the page with the rest.
- Each source is `on`, `off` (switched off), `missing` (no plugin) or `error`. With an `error`, `complete` is false.
  What went wrong is not repeated, because it can contain anything.
- It reaches back only as far as the plugins keep records. `keeps` says how far for each source.

## Another source

Add a `Source` that reads a fixed GET route or a document, and list it in `index.ts` and in `SOURCE_IDS`.
