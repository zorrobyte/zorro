# Importer

`/import-memory` brings what another assistant knows about the owner into Zorro's memory. There are two ways in, and one list to choose from.

**An answer.** The owner copies a prompt, sends it to the other assistant and pastes what it answers. `parse.ts` splits that into statements. It reads Markdown lists, headings, dated lines, plain lines and JSON. No model is asked.

**An export of chats.** The owner chooses a file. `file.ts` opens it, `chats.ts` reads the chats and `select.ts` picks the messages the owner wrote. The page shows them, and names the model of the main chat. Only when the owner presses the button does `summary.ts` ask that model for facts, one part of the messages at a time.

Either way the owner edits the wording and chooses what to keep. Each statement is compared with what memory has. After a confirmation the chosen ones are saved one by one, word for word. That can be stopped, and continues where it ended.

The plugin stores nothing. Files are read in memory and dropped with the answer, and the page keeps its lists until it is closed. The only place a fact goes is the memory plugin's Markdown files. Chats are not brought over.

| Route | Plugin | Body | Result |
| --- | --- | --- | --- |
| `GET /import-memory` | importer | | The page |
| `POST /import-memory/preview` | importer | `{text}` | `{kind: "facts", items: [{text, category?, status}], skipped, left}` |
| `POST /import-memory/upload` | importer | The file itself | The same, or `{kind: "chats", source: {formats, chats, unread}, parts: [[{text, chat, at?}]], skipped: {secret, private, long, quoted}, left, model}` |
| `POST /import-memory/summarize` | importer | `{messages, model}`, one of the parts | `{model, items: [{text, source: {quote, chat, at?}, status}], left, dropped}` |
| `POST /knowledge/check` | memory | `{text}` | `{status: "new" \| "similar" \| "known", facts}` |
| `POST /knowledge/import` | memory | `{text, confirm: true}` | `{status: "stored" \| "known" \| "unrecorded", facts}` |

## Files

The kind of file is told by its content, not its name.

| From | What is read |
| --- | --- |
| ChatGPT | `conversations.json`, also in numbered pieces. Only the version of a chat that was shown last |
| Claude | `conversations.json` |
| Gemini | The Gemini file of "My Activity" in Google Takeout, exported as JSON, with English entries ("Prompted …") |
| Meta AI | Chats in a Meta export that are between the owner and "Meta AI". Chats with people are never read |
| Text | A copied chat with labels for both sides, such as `You:` and `ChatGPT said:`. Other text is read like a pasted answer |

JSON of another shape is refused. Entries that are not a chat are counted and shown.

| Limit | |
| --- | --- |
| File | 100 MB |
| ZIP | 20,000 files, 100 MB for one unpacked file and 150 MB for all, measured on what really comes out |
| Message | 8,000 characters. Longer ones are left out |
| Part | 24,000 characters, 200 messages |
| Parts | 10, from the newest chats. The page says how many messages are past that |

An archive is refused when it holds another archive, or a path that is absolute or leads out of it. Only the files named above are unpacked.

## What a model sees

Only the owner's own messages, never the other assistant's answers. Messages with a secret, those that ask not to be kept, and quoted or pasted text are left out in code before that.

The facts come from memory's own `extract`, which needs an exact quote from the owner for each and reviews them in a second request. The page shows the quote with its chat and date. Facts that no longer hold are dropped. So are dates that the owner did not write, when the export does not say when a message was sent.

If the model of the main chat has changed since the page named it, nothing is sent and the page asks again.

## Screening and duplicates

Secrets and statements that ask not to be remembered are blocked in the list, and again by the memory plugin when they are checked or imported.

Two statements are the same when their words match in order, apart from case, punctuation, articles, simple verb forms and how the owner is named. Those are never imported twice. Statements that share most of their words are shown next to the known fact and left unticked, because one can be a correction of the other.

Each imported statement is one document, named `import-` and a hash of its words. If an answer is lost on the way, importing again finds that document.

## Without memory

Previews, files and summaries work while memory is offline. The page then says so, keeps the list, and imports nothing until a check succeeds. With `plugins.memory: false` nothing can be imported.
