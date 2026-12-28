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

## Permissions of one scheduled task

A scheduled task follows the background rules above. At `/tasks`, under App permissions, you can put rules for that one task on top. The dialog shows what applies now, which rule decides it, and a history.

- **Ask me or Deny** makes the task stricter: for reading, for changes or for one tool, in one app or in every app. The rule of a tool comes before that of its app, and that before the one for every app. It stays until you reset it, also when the task is edited.
- **Allow** lets the task read where you are otherwise asked. It needs an end, at most 90 days away. It also ends when the task's title, text or times change, or when the app is signed in to another account or user id.
- What you deny for an app, or for background reading, stays denied. A task rule cannot loosen it.
- Changes are never allowed as a kind. You can allow **one exact request**: choose Allow in later runs at a request which a repeating task made. The task may then make the same call again, with the same arguments, account and tool version, once in each run, up to the number of uses and days. The page offers 30 of each. This does not approve the request you are looking at.

Which task a call belongs to comes from committed records: the messages the run answers, the attempt the scheduler saved for the task, and the task id the scheduler puts in its message. The words of the message and of the model do not count. If another message joins the run, even one of yours, an allow rule and a permission for an exact request no longer apply, but the task's ask and deny rules do. They also cover the run that continues after an approved local action, and a task that was cancelled or deleted meanwhile. Where such a continuation, or a report from the browser or a render, cannot be traced to a task, the strictest rule of any task applies.

Changing a task's rule withdraws that task's requests in the app that have not started, and any that could not be traced. Revoking a permission withdraws what it approved. A permission ends by itself after an unknown outcome. You can reset one rule, one task or all tasks. The latest 200 changes and the latest 200 decisions about tasks are kept.

Two limits: a new task that Zorro sets during a run does not take over the rules of the task that was running, and rules only cover connected apps, not local actions.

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

### Requests the owner makes on a page

`zorro.services.ownerRequests` lets a page of the owner's, such as the inbox, ask for one exact call. `../mail/requests.ts` holds its types and what it promises. Never pass it what a model chose.

`submit` only records. The request is always pending, whatever the permissions, and is approved, checked and run like any other. It is refused if another account is connected (`stale`), if the arguments do not fit the tool's schema in Composio's catalogue (`schema`), or if you deny changes or that tool (`denied`). `connection_status` leaves these requests out, and the same call by the model becomes a request of its own.

Each request has a key chosen by the page. The same key with the same contents always returns the first request, also after a restart, a lost answer or an unknown outcome; with other contents it is refused (`conflict`). A small record for each key, with a hash of the contents and the last status, is kept for good, so this still holds once the request itself is dropped. `find` looks up a key without asking Composio.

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

### Task permission routes

`GET /connections/scopes?task=<id>` returns `tasks`, `changes` and `decisions` for one task; without `task`, for every task that has something set. Each app has `settings` with the owner's mode, the task's, the `effective` one, its `source` (`owner`, `background` or `task`) and `why`. `checked` is false when Composio did not answer, so that the account of an allow rule could not be compared.

| Route | Body |
| --- | --- |
| `POST /connections/scopes` | `task`, `version` from the GET, `toolkit` (`*` for every app), `what` (`reads`, `changes` or a tool), `mode`, and `days` for `allow`. A `mode` of `null` resets the rule and needs no `version`. |
| `POST /connections/scopes/reset` | `task`, or `all: true` |
| `POST /connections/scopes/grant` | `request`, its `digest`, `days` and `uses` |
| `POST /connections/scopes/revoke` | `grant` |

The files: `trace.ts` finds the task behind a call, `scopes.ts` holds the rules, `requests.ts` the requests, `owner-requests.ts` those the owner makes on a page, and `scope-routes.ts` these routes.
