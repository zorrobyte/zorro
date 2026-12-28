# Importer

`/import-memory` moves what another assistant knows about the owner into Zorro's memory:

1. The owner copies a prompt and sends it to the other assistant.
2. They paste the answer. `parse.ts` splits it into statements. It reads Markdown lists, headings, dated lines, plain lines and JSON.
3. They edit the wording and choose what to keep. Each statement is compared with what Hindsight already has.
4. After a confirmation, the chosen statements are imported one by one. The import can be stopped, and continues where it ended.

The plugin stores nothing. The pasted text lives in the open page, and Hindsight is the only place a fact goes.

| Route | Plugin | Body | Result |
| --- | --- | --- | --- |
| `GET /import-memory` | importer | | The page |
| `POST /import-memory/preview` | importer | `{text}` | `{items: [{text, category?, status}], skipped, left}` |
| `POST /knowledge/check` | memory | `{text}` | `{status: "new" \| "similar" \| "known", facts}` |
| `POST /knowledge/import` | memory | `{text, confirm: true}` | `{status: "stored" \| "known" \| "unrecorded", facts}` |

## Screening and duplicates

Secrets and statements that ask not to be remembered are blocked in the preview, and again by the memory plugin when they are checked or imported.

Two statements are the same when their words match in order, apart from case, punctuation, articles, simple verb forms and how the owner is named. Those are never imported twice. Statements that share most of their words are shown next to the known fact and left unticked, because one can be a correction of the other.

Each imported statement is one Hindsight document, named after a hash of its words. If an answer is lost on the way, importing again replaces that document.

## Without memory

The preview works while Hindsight is offline. The page then says so, keeps the list, and imports nothing until a check succeeds. With `plugins.memory: false` nothing can be imported.
