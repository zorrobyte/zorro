# Memory

Hindsight is the only store for what Zorro knows about the owner: facts, people, relationships and preferences. The plugin runs Hindsight, sends it what the owner writes, and recalls matching facts before each reply. Zorro's own database keeps the position of the last learned chat entry and the tail of Zorro's last answer, which gives a short reply its context. It holds no copy of the facts.

## The /knowledge page

The owner can search facts, add one, correct one, and forget one after confirming. A change is used from the next message on. The list shows the closest matches for a search rather than every fact.

| Route | Body or query | Result |
| --- | --- | --- |
| `GET /knowledge` | | The page |
| `GET /knowledge/facts` | `q`, optional | `{facts: [{id, text, at?, source?, secret?}]}` |
| `POST /knowledge/add` | `{text, requestId}` | `{stored}`, the facts Hindsight made of it |
| `POST /knowledge/correct` | `{id, text, requestId}` | `{stored}`, after which the old fact is forgotten |
| `POST /knowledge/forget` | `{ids, confirm: true}` | `{forgotten, remains}` |

Errors are `{error}`. Without `confirm: true`, forget changes nothing and returns 409. While Hindsight is offline the API returns 503 and the page says so. A correction that Hindsight records nothing from returns 409 and leaves the old fact alone.

Forgetting also works in chat. Zorro first names the facts, and code accepts the confirmation only after a newer message from the owner.

Forgetting does not change original chat messages, notes from background reviews, backups, or anything already sent to other services. Hindsight stops using the fact but may keep a record in its own database.

## What is never sent to Hindsight

`screen.ts` checks messages and searches in code first. It leaves out:

- passwords, keys, codes, and card, bank and identity numbers
- messages that ask not to be remembered, and the message before a "forget that"
- quoted mail, pages, code and long quotations, which are other people's words

These are patterns, so they can miss a secret in an unusual form or leave out a harmless message. Facts stored before this check existed are not removed. One that looks like a secret is withheld from the model and marked on the page, where the owner can forget it.

## Without Hindsight

Chat keeps working while Hindsight is offline, and learning catches up later. With `plugins.memory: false`, `/knowledge` does not exist and nothing else collects facts in its place.
