# Help & support

A guide to Zorro and a form for a problem report, at `/help`. There is nothing to configure and no extra npm package. `help: false` under `plugins` switches it off.

There is no support desk, account or ticket system. A report is made in the browser and leaves it only when you copy it or save it as a file. You decide whom to give it to.

| Route | What it does |
| --- | --- |
| `GET /help` | The page |
| `GET /help/data` | `{ fields: [{ id, label, value }], note? }`, the diagnostics that can be ticked |
| `GET /help/app.js`, `/help/report.js`, `/help/style.css` | Its files |

No route accepts anything, and nothing is stored or logged.

## What is in a report

- The kind: problem, idea or question.
- Your description, unchanged, if you write one.
- The diagnostic lines you tick. None is ticked at first.
- One file of at most 256 KB, if you choose one. It goes in whole, as text or as base64.

The preview, the copy and the saved file are the same text. After every change you have to confirm the preview again before you can export. Chats, memories, logs, screenshots, the model's name and the browser are never collected.

## Diagnostics

They come from `/status/data`, within the process. `diagnostics.ts` picks each field by name, so anything new in that answer stays out until it is added there. When the status plugin is off, only the time, version, system and memory state are available. The memory state then comes from `/memory/status`, without the text of its last error. Opening the page does not contact the model server.

`redact.ts` then takes out keys, addresses, paths, email addresses, names of variables, long numbers and ids, and the owner's name. A line that still looks like it holds a secret is dropped. Paths and `name: value` secrets are taken out to the end of their line.

## Limits

- The filter goes by patterns and can miss something. It does not look at the description or the attachment.
- The names of plugins you wrote yourself are in the lists of plugins, if you tick those.
- The guide is fixed text. It does not know your settings, but links to pages that are off are shown as plain text.
- A browser that offers no clipboard selects the preview for you to copy. The mobile app may not be able to save files; use Copy there.
