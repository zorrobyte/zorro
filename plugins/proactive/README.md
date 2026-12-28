# Proactive messages

Zorro reviews what happened, and may write to the owner without being asked. The owner sees each such message at `/feedback`, with the reason for it and a link to what it was about.

## What holds a message back

- Settings: on or off, pauses, quiet hours, messages and model reviews a day, and minutes between messages.
- `sourceCooldownMinutes` (180): the least time between two messages from one source. Urgent events skip it.
- `sourceDailyLimit` (2): messages a day from one source, within `dailyLimit`.
- Mutes, per category, with or without an end.

Events the owner asked for (`requested`) skip all of these. They still show up at `/feedback`.

## Categories and learning

A category is the event's own `category`, or follows from its id and source: `email`, `calendar`, `watches`, `commitments`, `conversation`, `reviews`, or the name of the connector.

An opinion comes from, in this order: the rating, a 👍 ❤️ 🎉 or 👎 reaction in the chat, a dismissal, or a day without a word from the owner. Opinions fade over 90 days. Disliked categories get a longer cooldown, up to a week, and liked ones a shorter one. Feedback never raises a daily limit. The next reviews also see recent opinions and the muted categories.

Mutes are enforced for the event a message is about. A review can still touch on a muted topic while it is about something else. The model is told not to, but code does not check the text.

## Commitments

What the owner waits for or promised. Zorro adds or changes one with `commitment_track` and `commitment_update`, and has to quote a message the owner wrote in that chat. The first follow-up comes after three days unless another time is given, then after 2, 4, 7 and 14 more days. After that it stays open without follow-ups. A follow-up is a normal opportunity, with all limits. Deleting the quoted message in the chat removes the quote, and ends the commitment if nothing else supports it.

## Connector events

`POST /api/initiative/events` takes `id`, `title`, `detail` and `source`, and optionally `category` (lowercase words joined by dashes), `url` (the original, HTTP or HTTPS), `urgent`, `observedAt` and `expiresAt`.
