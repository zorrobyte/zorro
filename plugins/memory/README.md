# Memory

Long-term memory in Markdown files, inside the backend. The plugin learns from what the owner writes, recalls matching facts before each reply, and keeps two short standing files. [docs/memory.md](../../docs/memory.md) is the guide for owners and operators. This page is about how it works.

- The dated files in `memory/` are the only source of facts. They are read on every use and parsed again only when they changed. No index is stored.
- `USER.md` and `MEMORY.md` are made from them, and the owner can edit both.
- Pi Durable holds operational state: positions, pauses, due times, and hashes of what a page was last compared with. It holds no facts.

## Files

| Part | Where |
| --- | --- |
| Plugin, tools and prompt sections | `index.ts` |
| Everything memory does, over the files and the model | `native.ts` |
| Reading, adding, replacing and forgetting on disk | `archive*.ts` |
| What the owner said, and when it is due | `learn.ts`, `capture-state.ts` |
| Screening, and answers to an offer to forget | `screen.ts`, `consent.ts` |
| Messages to facts | `extract*.ts`, `runtime-evidence.ts` |
| Facts to standing files | `reconcile.ts`, `reconciliation-*.ts`, `runtime-upkeep.ts` |
| Search | `retrieval.ts`, `rank-*.ts`, `runtime-recall.ts` |
| Optional embeddings, see [deploy/embeddings.md](../../deploy/embeddings.md) | `embeddings.ts`, `encode.py` |
| Requests to the model | `model.ts`, `structured.ts` |
| People and groups | `people.ts`, `people-ui.ts` |
| Pages and API | `page.ts`, `memory-ui.ts`, `manage.ts`, `runtime-routes.ts`, `sources.ts` |
| The owner's copy of their memory | `export.ts` |

## The dated files

A fact is a bullet, followed by a comment with its data:

```md
- My sister Ada lives in Lyon. <!-- zorro:memory {"op":"claim","id":"m-…","doc":"owner-…","at":…} -->
```

The example is shortened. A `claim` also has its kind, salience, confidence, quote and evidence, and `validUntil`, `supersedes` or `about` when they apply. The visible words count, so the owner can edit them. A bullet without a comment is a fact too, a note by the owner.

| `op` | Meaning |
| --- | --- |
| `claim` | A fact |
| `seen` | A known fact was said again |
| `done` | A document was taken in: the facts it led to, and those that ended with it |
| `demoted` | A line that left a standing file. History, not a fact |
| `forgotten` | The marker of a forgotten fact: ids, times and a hash of its words |

- Status is worked out on reading: `active`, `superseded`, `expired` or `forgotten`. Forgotten wins over every other line.
- Documents are named `chat-<first message id>`, `owner-<request id>` or `import-<hash of the words>`. Each counts once, so a retry does not add facts twice.
- A damaged comment fails the whole read, because it may be what says that a fact ended.
- Files are replaced as a whole, and only if nobody changed them since they were read. They have mode 0600, the folder 0700. Links are refused.
- `memory/.forget.json` lists the ids being forgotten and goes when that is done. If a crash comes in between, the next start finishes the work.

## People and groups

The owner can say whom a fact is about. The labels are part of the comment of that fact:

```json
"about":[{"type":"person","name":"Ada"},{"type":"group","name":"Choir"}]
```

- Only the owner sets them, on `/knowledge` or by hand in the file. No name is taken from the words of a fact, and the model neither sets labels nor sees them.
- `GET /knowledge/people` counts the active facts per name on each request. Nothing about people is stored anywhere else, so what is corrected, expired or forgotten is out of the view at once.
- Names are the same when only case or spacing differs. Two people called Ada need two names, such as "Ada (sister)".
- A fact that replaces another takes over its labels, also when it was learned from a chat. The owner can change them.
- Labelling rewrites the comment in place. A note without a comment gets one, and keeps its id and words. A note with an HTML comment of the owner's own is refused.
- A fact has up to 20 labels, each up to 100 characters. A label of another shape counts as a damaged comment.

## Learning

Learning looks up existing facts for up to eight recent owner messages. Each message gets a separate search. Their best matches share a single budget of 40 facts and about 3,000 tokens, so a late correction can replace the earlier fact. Ordinary recall still treats extra queries as rephrasings of one question.

The server uses the configured owner time zone for dates in extraction, import, the archive and search. An inclusive end date lasts until the next local midnight, including on daylight-saving changes. An explicit timestamp expires at that instant.

- Each chat has its own position. One that fails holds up no other.
- `plugins.memory.captureFromNow: true` moves every position past what is in the chats, once per home. The mark `startedFromNow` is stored in the same commit, so later starts ignore the option. Batches under way are dropped, and pauses stay. Only `true` counts. See [the guide](../../docs/memory.md#upgrade-a-home-with-older-chats).
- A batch is due after two quiet minutes, after 15 minutes at most, or at once when the chat's context was summarised.
- Only the owner's own words are evidence. A reply under 120 characters comes with the question of Zorro's before it, unless tools or other input were involved.
- The model extracts claims, a second request reviews them, and at most one repair follows. Code then drops claims without an owner message that may still be used, and claims with a secret.
- Permission is checked before the request and again after the answer (`stillThere`). A message no longer counts if it was deleted or hidden, its chat was deleted, or learning was paused there or everywhere, also when it was resumed since. The batch is then done and does not come again.
- A failure keeps the batch and pauses background work for 30 seconds, doubling up to 30 minutes. Chat, search and the owner's own changes go on.

## Standing files

At most one file is looked at every 15 minutes, when the active facts have changed or after seven days. The model proposes line edits that cite facts, code applies them to a copy, and a review compares both. Edits that fail the review are dropped. The result is thrown away when the file or the facts changed meanwhile.

`USER.md` is held to 40 lines and 4,000 bytes, `MEMORY.md` to 120 lines and 12,000 bytes. About 3,000 characters of each go into the prompt of the owner's chats, without lines that look like a secret or restate a fact that was corrected or has expired.

Lines that upkeep removes are not recorded in the dated files at present.

## Recall and tools

Matching facts, at most 12, go along with each owner message in `<memory>`. Other plugins use `zorro.services.recall(query)`.

| Tool | What it does |
| --- | --- |
| `memory_search` | Finds active facts, with their ids and URIs |
| `memory_get` | Explains the fact at a URI: status, date, quote, source, and what replaced it |
| `memory_forget` | Offers to forget facts, then does so once the owner agreed |

With the chat plugin on, `memory_search` may end with "Past conversations": up to five messages from the owner's other chats, newest first, each with a link and the ids `chat_read` takes.

- They come from the search behind `chat_search`, through `zorro.services.pastChats`. There is no index of them, and they are never added to a message unasked.
- They appear only while Zorro answers the owner's own message from the app. Reminders, mail, channels and background work get facts alone.
- A message has to hold every meaningful word of the query, or of one of its other phrasings.
- The current chat, archived and deleted chats, and hidden or deleted messages are left out. So are messages that look like a secret or ask not to be remembered.
- They are not facts, so `memory_forget` does not take their ids.

Without the chat plugin, or when that search fails, the answer has facts only.

`memory_forget` accepts a yes only when all of this holds:

- it is for exactly the facts that were offered, in the same chat, within ten minutes, and their wording has not changed
- the owner answered after Zorro's message, and everything they wrote since is a plain yes in English. "Yes, but keep the first one" is not
- the run was started by the owner, not by mail, a reminder or other input

An offer is used up by the first attempt and does not survive a restart.

## API

| Route | Body or query | Result |
| --- | --- | --- |
| `GET /knowledge` | | The page |
| `GET /knowledge/facts` | `q`, and `person` or `group`, all optional | `{facts}` |
| `GET /knowledge/people` | | `{people: [{name, facts}], groups: [{name, facts}]}`, with the number of facts |
| `POST /knowledge/label` | `{id, about: [{type, name}]}`, all labels of the fact | `{stored}` |
| `POST /knowledge/add` | `{text, requestId}` | `{stored}` |
| `POST /knowledge/correct` | `{id, text, requestId}` | `{stored}` |
| `POST /knowledge/forget` | `{ids, confirm: true}` | `{forgotten, remains}` |
| `POST /knowledge/check` | `{text}` | `{status: "new" \| "similar" \| "known", facts}` |
| `POST /knowledge/import` | `{text, confirm: true}` | `{status: "stored" \| "known" \| "unrecorded", facts}` |
| `GET /knowledge/export` | | `{version: 1, files: [{path, text}]}`, as a download |
| `GET /memory/status` | | `{ready, enabled, claims, mode, lastCaptureAt?, lastError?}` |
| `GET /memory/capture` | | `{enabled, threads: [{id, title, enabled, dueAt?, reason?}]}` |
| `POST /memory/capture` | `{enabled, id?}`, all chats without `id` | The same |
| `GET /memory/pages` | | `{pages: [{file, text, digest}]}` |
| `POST /memory/pages` | `{file, digest, text}` | `{pages}` |

A fact is `{id, text, at?, source?, origin?, about?, secret?}`. `origin` is `{label, href?}` and leads to the first message of the batch the fact came from, or to the chat when that message was deleted. `secret` marks one that looks like a secret: the owner sees it, the model does not.

Errors are `{error}`:

| Code | Meaning |
| --- | --- |
| 400 | Something is missing or malformed |
| 404 | There is no such chat, or the plugin is off |
| 409 | A confirmation is missing, the fact is no longer active, nothing was recorded from a correction, or a page could not be replaced |
| 413 | A fact over 1,000 characters, a page over 16,000, or more than 64 MiB to export |
| 422 | It looks like a secret, or asks not to be remembered |
| 502 | The files could not be read or written. A change may still have been made |
| 503 | The files are not open yet. Nothing was changed |

`lastError` and the log name the kind of error only, never its message, which could quote the owner.

## Export

`GET /knowledge/export` downloads `zorro-memory.json` with what memory holds now, in full and never cached. It has no access check of its own: like the other routes here, it relies on the app's sign-in, and on a backend that listens on this machine only.

- `files` has `USER.md`, `MEMORY.md`, then `memory/YYYY-MM-DD.md`, oldest first. Paths are relative to the home. Files that are missing, or have nothing current in them, are left out.
- A dated file has every active fact in its present words, and the owner's own notes and text as written. The archive's comments are not included, and so neither are ids, quotes, times, `validUntil`, labels and links to chats. Facts that were corrected, have expired or were forgotten are left out, and so are earlier lines of standing files.
- Standing files are as on disk, without lines that restate a fact that no longer holds. This is the filter the prompt uses.
- Facts that look like a secret are included, because the owner sees them too. Treat the file as private.
- Nothing else in the home is read. A link, a damaged file or one that is not UTF-8 fails the whole export with 502, rather than leaving something out unnoticed.
- The files are read between two looks at the facts, and again if those changed in between, up to five times.
- Over 64 MiB on disk it answers 413 and exports nothing.

It is a copy to read or move, not a backup. Zorro has no import for it.

## Limits

- Screening goes by patterns, mostly English ones.
- Forgetting reaches the dated files and the standing files, nothing else. The guide [lists what stays](../../docs/memory.md#forget-something).
- With `plugins.memory: false` none of these routes and tools exist, and the files stay as they are.
