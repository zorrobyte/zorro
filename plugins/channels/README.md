# Channels

Chat with Zorro in Telegram, and let Zorro notice changes in Gmail and Google Calendar. Every channel uses an account you already connected in Composio. Zorro stores no app credentials here. All channels are off until you turn them on at `/channels`.

## Turn on a channel

1. Turn on the Composio plugin and connect the app in Composio.
2. Open `/channels` and flip the switch. Channels whose app is not connected cannot be turned on.

Gmail and Google Calendar also need the proactive plugin, which decides whether a change is worth a message.

## Telegram

Enter your numeric Telegram user ID, not your @username. Zorro reads messages only from that account in its private chat with the bot, and sends replies only there. It ignores groups and everyone else.

- Messages join the same conversation as the web chat. Only answers to your Telegram messages are sent to Telegram.
- Messages sent before you turned the channel on are ignored.
- Zorro reads text and captions. It skips photos, voice notes and files without a caption. Forwarded text is marked as possibly written by someone else.
- Each message is accepted once, also across restarts. A reply is tried up to three times. If a connection drops while sending, part of a reply can arrive twice.
- Long answers arrive as several plain-text messages.
- A bot with an active webhook cannot be polled. Remove the webhook, including a Composio trigger for new Telegram messages, before using this channel.

## Gmail and Google Calendar

- Gmail looks at up to 25 unread inbox messages from the last two days that Gmail marks as important.
- Google Calendar looks at the next seven days of the primary calendar for new, changed, moved, cancelled and overlapping events.

The first check only records what is there. Later checks compare with that record without a model call. When something changed, one observation goes to the proactive plugin, whose quiet hours, spacing and daily limits apply. Turning off or pausing proactive reviews also stops these checks. Neither app is ever written to.

### What counts as a calendar change

- Two events overlap when both have times, both show you as busy, and they share some time. Events that only touch, all-day events, free time, working locations and invitations you declined never overlap.
- An overlap between events you already had is reported once, when one of them was edited to cause it.
- A declined event is dropped without a notice. A cancelled one is reported.
- Times are shown in Zorro's time zone. Events are compared by their real times, so daylight saving or another time zone in the settings is not a change.
- A long calendar is read in up to four pages. If more is left, or an entry cannot be read, nothing counts as cancelled, and `/channels` says up to when changes are complete. The next whole reading catches up.
- Each observation says when the calendar was read. It expires once the events it is about are over. It is withdrawn before review when a later check shows different facts for everything in it. A cancellation is reported as well and does not withdraw the earlier notice.

### Privacy

Senders, subjects, short previews, event titles and places are stored in Zorro's local database, and observations are shown to your configured model. Before either happens, code screens the text:

- Mail that only signs you in, or resets or confirms an account, is ignored completely.
- A text with a password, code or card number is replaced by “(left out: private)”.
- Links are shortened to their host, because an address can carry a token.

These are patterns, so an unusual wording can slip through, and a harmless text can be left out. Your own Telegram messages are not screened: they are part of your chat.

## When checks fail

Zorro waits longer after each failure, shows the last error at `/channels`, and tells you once in the chat after four failures in a row. The chat message needs the proactive plugin.

## Options

```yaml
plugins:
  channels:
    telegramSeconds: 15   # time between Telegram checks
    minutes: 5            # time between Gmail and Google Calendar checks
```

Each check is one Composio tool call, or up to four for a calendar with several pages. At these settings Telegram makes about 5,760 calls a day, and Gmail and Google Calendar 288 each. Requests from other plugins can add checks, at most one a minute for each app. Raise the intervals if your Composio plan is limited. Set `channels: false` to remove the plugin.

## API

`GET /api/channels` lists the channels. `POST /api/channels` takes JSON such as `{ "channel": "gmail", "enabled": true }`. For Telegram, add `"owner": "<numeric ID>"` the first time. For Google Calendar, `syncedAt` is the time up to which changes are complete, and `partial` says whether the last check read only part of the list.

Other plugins can ask for a check with `await zorro.services.wakeChannel?.("gmail")` or `"calendar"`. The request carries no data; the check reads the app itself.

- `true` means that a check will follow: at once, or a minute after the last one began. More requests until then share it. A request during a check leads to another one, and requests survive a restart.
- `false` means that the channel is off or proactive reviews are paused. The call never turns a channel on.
- While an app keeps failing, requests do not shorten the wait.

## Files

`index.ts` has the settings, the one task per channel and the routes. `telegram.ts` is the chat. `gmail.ts` and `calendar.ts` read one app each, `compare.ts` finds what changed, `observe.ts` hands it on, and `private.ts` screens it. `results.ts` unwraps Composio's answers, `state.ts` is what is stored, and `page.ts` is `/channels`.
