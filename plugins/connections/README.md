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

A tool runs without asking only if Composio labels it read-only, none of its labels say it writes, and its name contains no writing word such as SEND or DELETE. This is checked in code each time, from Composio's catalogue and not from what the model says. Every other call becomes a request at `/connections` showing the exact arguments. The desk lists waiting requests under Actions and links to them here, at `/connections#request-<id>`.

An approval covers one request, once. It is tied to the arguments, the signed-in account and the tool version. If any of them changed, or the request expired, nothing runs.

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

`execute` does not ask the owner. Use it only for calls fixed in code or already approved, never for one a model chose. It throws if the call failed or its outcome is unknown.
