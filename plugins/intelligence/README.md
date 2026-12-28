# Intelligence

Two background workflows draft notes and check each one against its source quotes before keeping it.

- The nightly review writes reflections, skills, feed entries and ideas from the chat.
- The goal study writes briefings for active goals.

Facts, people and preferences belong to Hindsight alone. See [the memory plugin](../memory/README.md).

## Feed and Ideas

The desk shows feed entries and goal briefings under Feed, and ideas under Ideas (`app/public/stream.js`).

- **Feed brief.** The owner describes what the feed should cover. A nightly review reads the brief when it starts, so a change only affects later reviews. Saving it starts no review and changes no entry. The goal study does not use it.
- **Hearts and dismissals.** The next nightly review sees which feed entries and ideas were liked or dismissed, and is asked to still try other categories now and then. A dismissed idea stays away. A dismissed feed entry or briefing returns when a review has new text for it.
- **Remove** is stronger than Dismiss: it also forgets the evidence and every entry based on it.
- **Ideas** have a category, a list of what is included and a note on how it works. Opening one runs nothing. "Use this idea" and "Discuss in chat" only put an unsent message in the chat box.

The brief and the opinions are kept in their own document, `zorro.stream`. Opinions hold the id of an entry and never its text.

| Route | Body or query | Answer |
|---|---|---|
| `GET /intelligence/stream` | `?tab=feed` or `?tab=ideas` | `{items, brief, nextReviewAt}` |
| `POST /intelligence/brief` | `{text}`, up to 2000 characters, empty to clear | `{brief}` |
| `POST /intelligence/heart` | `{id, hearted}` | `{id, hearted}` |
| `POST /intelligence/dismiss` | `{id, dismissed}` | `{id, dismissed}` |

These POST routes need the content type `application/json`.

## Earlier versions

Earlier versions also kept `memory` and `person` notes here. Those records and their progress stay in the database, but nothing reads, shows or changes them. A saved task of that workflow ends the next time it runs. The old `memoryMinutes` option is ignored. Ideas from before categories existed appear under Other.
