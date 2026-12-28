# Connected apps

Zorro reaches Gmail, Google Calendar and other apps through [Composio](https://composio.dev), which holds the sign-ins. Zorro stores no app passwords or tokens.

## Set up

1. Install `@composio/core` and its peer dependency `zod` (4.1.13 or later, below 5).
2. Put the project key in `~/.zorro/secrets.env` as `COMPOSIO_API_KEY=...`, with mode 0600.
3. Choose a user id in `~/.zorro/config.yaml`. Composio files the sign-ins under it, so changing it later means signing in again.

```yaml
plugins:
  connections:
    userId: zorro-home
    # Optional. The default is the Google Workspace apps below.
    toolkits: [gmail, googlecalendar, googledrive, googledocs, googlesheets, googleslides, googletasks, googlemeet]
    # Optional. How long a request waits for you. The default is 60, the most is 1440.
    approvalMinutes: 60
```

Restart Zorro and open `/connections`. Choose Connect, open the sign-in, finish there and come back. The page notices by itself. Disconnect deletes every sign-in Composio holds for that app under your user id.

Only listed apps can be used. Composio's meta tools, code sandbox and raw API proxy are always off.

## What needs your approval

A tool counts as reading only if Composio labels it read-only, none of its labels say it writes, and its name contains no writing word such as SEND or DELETE. Everything else, unknown tools included, counts as a change. This is checked in code each time, from Composio's catalogue and not from what the model says.

By default reading runs at once, and every change becomes a request at `/connections` showing the exact arguments. The desk lists waiting requests under Actions and links to them here, at `/connections#request-<id>`.

An approval covers one request, once. It is tied to the arguments, your user id, the app, the signed-in account and the tool version. If any of them changed, or the request expired, nothing runs.

## Permissions

Set these for each app at `/connections`, under Permissions. Only you can change them; the model has no tool for it.

| Setting | Choices | Default |
| --- | --- | --- |
| Reading | Allow, Ask me, Deny | Allow |
| Changing anything | Ask me, Deny | Ask me |
| Reading in the background | Allow, Deny | Allow |

There is no way to let changes run without asking.

An exception sets the rule for one tool, by its exact name, and replaces Reading or Changing anything for it. Only a tool that counts as reading can be allowed. If Composio later stops labelling it as reading, it asks again.

Background means work that no message of yours started, such as schedules, and every call by another plugin: channels and the inbox. Denying it also stops the inbox page for that app. Nobody is there to ask when a plugin reads, so it needs both settings on Allow. A schedule whose reading is set to Ask me makes a request instead. What Zorro does after an approved local action also counts as background.

The Telegram channel is the one exception for sending. While you have it switched on at `/channels`, it may fetch messages and send plain text to your chat, and only there. Denying changes for Telegram stops the replies. Denying background reading stops it from receiving messages.

Changing a permission withdraws every request to that app that waits or is approved but has not started. One that is already being sent continues. The latest 200 changes are kept in Zorro's database and listed on the page.

Permissions do not affect signing in, signing out or whether an app shows as connected.

| Outcome | Meaning |
| --- | --- |
| Done | The app confirmed it. |
| Failed | The request was not sent, or the app reported a failure. |
| Unknown outcome | It may have happened, for example after a timeout or a restart. Check the app before asking again. |

Requests are never retried. Arguments and up to 4,000 characters of each result are kept in Zorro's database for the latest 200 requests.

## For other plugins

`GET /connections/requests` lists waiting requests, oldest first, without asking Composio. They also count in `zorro.services.pendingApprovals`. All use of online services goes through this plugin.

```ts
const events = await zorro.services.composio?.execute("GOOGLECALENDAR_EVENTS_LIST", { calendarId: "primary" });
const ready = await zorro.services.composio?.connected("gmail");
```

`execute` follows the owner's background permissions and never asks. It is for reads fixed in code, never for a call a model chose. It throws if the permissions do not allow the call, which includes every change except a Telegram channel reply, if the call failed, or if its outcome is unknown.

### Permissions route

`GET /connections/policy` returns the settings in force for every listed app, defaults included, without asking Composio. `/connections/state` has the same under `permissions`.

```json
{
  "toolkits": [
    {
      "toolkit": "gmail",
      "reads": "allow",
      "changes": "ask",
      "background": "deny",
      "exceptions": [{ "tool": "GMAIL_SEND_EMAIL", "mode": "deny" }]
    }
  ],
  "changes": [
    { "at": 1798380000000, "toolkit": "gmail", "what": "background", "from": "allow", "to": "deny", "revoked": 0 }
  ]
}
```

`changes` is newest first. `what` is a setting or a tool name, and `revoked` counts the requests that were withdrawn. Telegram also has `replies`: whether channel replies are sent without asking.

`POST /connections/policy` takes JSON with `toolkit` and any of `reads`, `changes` and `background`. For an exception add `tool` and `mode`; a `mode` of `null` removes it. It answers like the GET. Like every route here it relies on the gateway to let only the owner in.
