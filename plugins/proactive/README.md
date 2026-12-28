# Proactive messages

Zorro reviews what happened, and may write to the owner without being asked. The owner sees each such message at `/feedback`, with the reason for it and a link to what it was about.

## Choose a pace

Open **Settings → General → Notifications → Quiet hours and limits** or `/desk#settings`. The page shows today's use against the owner's local day. Preview a pace, adjust any field and choose Save. Each pace changes only the review times and limits. It leaves quiet hours, pauses, instructions and post-chat settings alone.

| Pace | Scheduled review times | Private reviews per day | Messages per day | Minimum gap | Per source |
| --- | --- | --- | --- | --- | --- |
| Active (default) | 08:30, 10:45, 13:00, 15:15, 17:30, 19:45 | 18 | 6 | 45 min | 3 a day, 120 min apart |
| Light | 08:30, 13:00, 17:30 | 6 | 2 | 90 min | 2 a day, 180 min apart |

These are ceilings. A scheduled opportunity can pass in silence. The same daily review budget covers post-chat checks and incoming events. Saved choices override YAML, which overrides defaults.

## What holds a message back

- Settings: on or off, pauses, quiet hours, messages and model reviews a day, and minutes between messages.
- `sourceCooldownMinutes` sets the base wait between two messages from one source. Feedback adjusts the wait. Urgent events skip it.
- `sourceDailyLimit` caps messages a day from one source, within `dailyLimit`.
- Mutes, per category, with or without an end.

Events the owner asked for (`requested`) skip all of these. They still show up at `/feedback`.

When an opportunity expires before another message could follow the next one, it goes first among equals.

## Between noticing and sending

A review takes time, and Zorro can be restarted meanwhile. So everything is checked again when a review starts and when its message is about to go: settings, quiet hours, mutes, limits, `expiresAt`, and whether the event was withdrawn.

- `withdraw(prefix)` takes an event back wherever it is: the queue, a running review or a message that waits. Cancelled watches and closed or postponed commitments use it.
- A message is written anew if the chat went on, it could not be sent at once, it is more than two hours old, or a goal it names changed. The same goes for a review that broke off, after 15 minutes. Each opportunity gets one such second review.
- Sending and noting that it was sent are one commit, so a restart repeats nothing.
- With 100 events waiting, new ones are refused. One the owner asked for replaces the oldest one they did not.

## Goals and outside text

A review sees the active goals. Of muted goals and their subgoals it sees only the titles, as something not to bring up. Code also refuses a message that names a muted goal by its title. It does not notice other words for it, and a title such as "Run" also blocks messages that use the word otherwise.

Code refuses a message with 25 words in a row from an event's text. Notices with `requested` are sent as they are, so plugins must not put outside text in them. Events over HTTP can never be `requested`.

## Files

| File | What it does |
|---|---|
| `index.ts` | Options, the `initiative` service, start |
| `state.ts` | The stored document, and adding, withdrawing and retrying events |
| `turn.ts` | What is dropped, sent and reviewed, decided within one commit |
| `cycle.ts` | The durable task and the reviewer's tool |
| `review.ts`, `guards.ts` | What the reviewer is told, and checks on what it writes |
| `chat.ts` | Reactions, replies, deleted messages and quotes |
| `controls.ts`, `tools.ts`, `http.ts`, `view.ts`, `page.ts` | What the owner sees and changes |
| `policy.ts`, `pace.ts`, `feedback.ts`, `commitments.ts` | Settings, the owner's clock, learning, commitments |

## Categories and learning

A category is the event's own `category`, or follows from its id and source: `email`, `calendar`, `watches`, `commitments`, `conversation`, `reviews`, or the name of the connector.

An opinion comes from, in this order: the rating, a 👍 ❤️ 🎉 or 👎 reaction in the chat, a dismissal, or a day without a word from the owner. Opinions fade over 90 days. Disliked categories get a longer cooldown, up to a week, and liked ones a shorter one. Feedback never raises a daily limit. The next reviews also see recent opinions and the muted categories.

Mutes are enforced for the event a message is about. A review can still touch on a muted topic while it is about something else. The model is told not to, but code does not check the text.

## Commitments

What the owner waits for or promised. Zorro adds or changes one with `commitment_track` and `commitment_update`, and has to quote a message the owner wrote in that chat. The first follow-up comes after three days unless another time is given, then after 2, 4, 7 and 14 more days. After that it stays open without follow-ups. A follow-up is a normal opportunity, with all limits. Deleting the quoted message in the chat removes the quote, and ends the commitment if nothing else supports it.

## Connector events

`POST /api/initiative/events` takes `id`, `title`, `detail` and `source`, and optionally `category` (lowercase words joined by dashes), `url` (the original, HTTP or HTTPS), `urgent`, `observedAt` and `expiresAt`.
