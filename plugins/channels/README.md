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
- Google Calendar looks at the next seven days of the primary calendar for new, changed, moved and cancelled events, and notes overlaps.

The first check only records what is there. Later checks compare with that record without a model call. When something changed, one observation goes to the proactive plugin, whose quiet hours, spacing and daily limits apply. Turning off or pausing proactive reviews also stops these checks. Neither app is ever written to.

Senders, subjects, short previews and event titles are stored in Zorro's local database, and observations are shown to your configured model.

## When checks fail

Zorro waits longer after each failure, shows the last error at `/channels`, and tells you once in the chat after four failures in a row. The chat message needs the proactive plugin.

## Options

```yaml
plugins:
  channels:
    telegramSeconds: 15   # time between Telegram checks
    minutes: 5            # time between Gmail and Google Calendar checks
```

Each check is one Composio tool call. At these settings Telegram makes about 5,760 calls a day, and Gmail and Google Calendar 288 each. Raise the intervals if your Composio plan is limited. Set `channels: false` to remove the plugin.

## API

`GET /api/channels` lists the channels. `POST /api/channels` takes JSON such as `{ "channel": "gmail", "enabled": true }`. For Telegram, add `"owner": "<numeric ID>"` the first time.
