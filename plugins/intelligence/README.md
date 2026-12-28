# Intelligence

Two background workflows draft notes and check each one against its source quotes before keeping it.

- The nightly review writes reflections, skill proposals, feed entries and ideas from the chat. The [Skills registry](../skills/README.md) presents eligible durable workflow suggestions for owner review; approval, revisions and lazy lookup live there. Historical review notes remain evidence, not grants of authority.
- The goal study writes briefings for active goals.

Facts, people and preferences belong to long-term memory alone, which keeps them in Markdown files. See [the memory plugin](../memory/README.md). When a nightly review has new messages to look at, it asks memory once what it knows about them and the feed brief (`zorro.services.recall`). Memory leaves out what was forgotten, corrected or has expired. The facts only help to choose: a review cannot cite them, and no copy is kept here. Without memory the review goes on with the chat alone.

A review asks the model only when there are new messages of the owner's, and a goal study only when a goal or one of its reference pages changed. With `plugins.intelligence: false` neither runs, and their saved tasks wait.

## Feed and Ideas

The desk shows feed entries and goal briefings under Feed, and ideas under Ideas (`app/public/stream.js`).

- **Feed brief.** The owner describes what the feed should cover. A nightly review reads the brief when it starts, so a change only affects later reviews. Saving it starts no review and changes no entry. The goal study does not use it.
- **Hearts and dismissals.** The next nightly review sees which feed entries and ideas were liked or dismissed, and is asked to still try other categories now and then. A dismissed idea stays away. A dismissed feed entry or briefing returns when a review has new text for it.
- **Discussions.** "Discuss" puts an unsent message in the chat box, with the entry as a quotation and up to three web pages it cites. The quotation keeps the model's words from counting as the owner's in a later review. Opening the chat is no opinion, and neither is having seen an entry. Once an update or idea was opened in the chat, that browser also offers "Worth discussing" on it. Only pressing this tells the next nightly review, and only the time is kept, nothing of the talk. A dismissal outweighs a heart, and a heart outweighs a discussion.
- **One entry for each subject.** A feed entry or idea whose title has the same words as an earlier one, in another order or with other articles, counts as that one. So a dismissed or finished idea does not return that way. Titles with other words are not recognised.
- **Remove** is stronger than Dismiss: it also forgets the evidence and every entry based on it.
- **Reasons and sources.** An entry can say why the owner gets to see it. The reviewer writes that sentence, and the second check compares it with the cited sources. Every source keeps its own time.
- **Search** finds entries that have all the words, also in earlier versions and in quotes. Dismissed and removed entries, and briefings for a goal that changed since, are not found.
- **New entries** are marked until the tab was opened once, on any device. Zorro does not record which single entries were seen.
- **Order.** The list is newest first. Each browser can choose "New and waiting first" instead: entries of the last three days that are new, are goal briefings, or are started ideas that need the owner (not sent, answered, stopped or failed). The rest follows, newest first. Ideas stay in their categories, and search results are always newest first. An entry that was only new moves back the next time the tab is opened.
- **Turning the feed off** stops new updates, also from a review under way. What was there stays. Reflections, skills and ideas go on. So do goal briefings, because Zorro uses them elsewhere: they show up in the feed once it is on again.
- **Whose words count.** A review reads the main chat only, never a side thread, and leaves out messages the owner deleted, hid from Zorro or took back ("forget that"), as well as Zorro's answers to them.
- **Removed later.** Entries that rest on a message the owner has deleted or hidden since are neither shown nor given to a model, and neither are earlier versions that do. The Intelligence review notes stay stored, and return when a hidden message is shown again. The Skills registry separately revokes dependent procedures and does not resurrect them when a source is shown again. An entry that quotes only Zorro's answer goes when that answer is removed as well.

The brief, the opinions, the switch and what was seen are kept in their own document, `zorro.stream`. Opinions hold the id of an entry and never its text.

## Ideas

An idea has a category, a list of what is included and a note on how it works. Opening one runs nothing. "Use this idea" and "Discuss in chat" only put an unsent message in the chat box.

- **Expiry.** An idea is offered for 14 days after a review last found it, or until its own deadline if that comes first. A deadline is a day named in the evidence and ends with that day in UTC. An expired idea can come back when a review finds it again. A deadline still to come is kept when the same idea is found again without one.
- **Start in chat** sends the idea to the main chat right away. `POST /intelligence/idea/start` stores the exact message under a request id, `idea:<item id>:<attempt>`. The page then gives both to the chat's own `/send`. Asking or sending again, on another device or after a restart, stays one message. The model's words go in as a quotation, so they do not count as the owner's later.
- **Progress** is read from Pi's record of that request, so nothing has to be kept in step. The states are `prepared` (not sent), `queued`, `working`, `answered`, `stopped` and `failed`. After the last two the idea stays, and starting it again makes a new attempt with a new id. A started idea stays in the list for at least 14 days after that.
- **Stop** uses the chat's `/stop`, which ends everything Zorro is doing in the main chat.
- **Answered is not done.** Zorro's reply does not prove that anything was carried out. Only the owner can say that an idea worked, and only after an answer. That retires it for good, unless they undo it.

The runs are kept in `zorro.ideas`. Removing an idea removes its run as well, but not the message in the chat.

## Routes

| Route | Body or query | Answer |
|---|---|---|
| `GET /intelligence/stream` | `?tab=feed` or `?tab=ideas`, optionally `&q=words` | `{items, brief, enabled, nextReviewAt}` |
| `POST /intelligence/feed` | `{enabled}` | `{enabled}` |
| `POST /intelligence/seen` | `{tab, through}`, the time of the newest entry seen | `{tab, through}` |
| `GET /intelligence/idea/run` | `?id=` | `{run}`, `null` if it was never started |
| `POST /intelligence/idea/start` | `{id}` | `{run}`, with `text` while it still has to be sent. 410 once the idea is no longer offered |
| `POST /intelligence/idea/complete` | `{id, completed}` | `{run}`. 409 before Zorro has answered |
| `POST /intelligence/brief` | `{text}`, up to 2000 characters, empty to clear | `{brief}` |
| `POST /intelligence/heart` | `{id, hearted}` | `{id, hearted}` |
| `POST /intelligence/dismiss` | `{id, dismissed}` | `{id, dismissed}` |
| `POST /intelligence/discuss` | `{id, discussed}`, whether a talk about it was worth it | `{id, discussed}` |

These POST routes need the content type `application/json`.

## Earlier versions

Earlier versions also kept `memory` and `person` notes here. Those records and their progress stay in the database, but nothing reads, shows or changes them. A saved task of that workflow ends the next time it runs. The old `memoryMinutes` option is ignored. Ideas from before categories existed appear under Other.
