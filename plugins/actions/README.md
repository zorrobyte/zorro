# Action approvals

Device actions work in local apps, on the computer that runs Zorro or on a Mac behind a relay. They cover calendar events, reminders, drafts, sends, browser navigation, and openings of supported desktop apps. Gmail, Google Calendar and other online services are used only through [connected apps](../connections/README.md).

Every kind of device action is off, and unknown to the model, until you list it. Apple Mail and Calendar often hold the same accounts as the connected apps, so list those kinds only if you want Zorro to use the Mac apps as well.

```yaml
plugins:
  actions:
    # On the computer that runs Zorro.
    local: [browser_open, app_open]
    # Or on a Mac elsewhere. See "HTTPS relay" below.
    # relay: { ... }
```

Switching a kind off also stops its waiting requests from being approved. Review a request in the desk under Actions. It shows the exact arguments, the connector, Zorro's stated reason, and the start of the message that led to it. The reason is the model's own claim. The quoted message comes from the stored conversation.

The code in this plugin makes every decision from stored records. The model can only propose and read the status.

## Decisions

| Choice | Covers | Ends |
| --- | --- | --- |
| Approve once | this request | after an hour if it has not started |
| Allow for this task | the same kind, target and connector within one request or one scheduled firing, including matching requests already waiting | after 12 hours |
| Always allow | the same kind, target and connector | after 7, 30 or 90 days, or when revoked |
| Deny | this request | |

The target is one exact calendar name, reminders list name, email draft recipient, HTTP(S) origin, or app name. Each email send requires its own approval. No rule or permission can change that.

A waiting request expires after 24 hours. Permissions has a setting for 1 to 168 hours, which applies to new requests. At most 50 requests can wait at once.

After an action you approved has run, Zorro gets one message with its status and continues the task. This starts a model run. The message goes to the chat that asked, the main one or a side chat, also when that is archived. If you deleted the side chat, it goes to the main chat. If Zorro is busy there, the message waits. Stop does not discard it: Zorro reads it with your next message in that chat. Jobs and specialists that work outside your chats get no message.

## Rules and unattended work

Permissions in the desk sets a rule for each action kind on each connector. Allow runs it without asking, Ask is the default, and Never refuses it even if a permission would allow it. A changed connector address starts again at Ask.

Work is unattended unless every message that started the run is your own and it runs in the main chat or a side chat you have not deleted. In a side chat only messages from the signed-in app count as your own. The message about an approved action continues the request it came from, but only in the same chat. Requests that side chats made under earlier versions stay unattended. Reminders, scheduled jobs and background reviews are unattended. Such work has its own rule, which is never looser than the one for your own requests. It can use a permission only if you granted it for unattended work. Permissions from earlier versions cover your own requests only and have no end date.

Zorro checks rules, permissions and expiry again right before an action starts. Revoking a permission returns its approved actions that have yet to start to pending review. Actions already running can still finish. After a restart, Zorro resumes approved actions waiting to start, up to an hour after approval. It marks actions running at the time of interruption as uncertain. Check the destination before proposing an uncertain action again.

The history keeps the latest 500 finished actions with their steps, and the latest 200 changes to permissions.

## Interfaces

- `GET /actions` returns open and recent actions, permissions, rules and settings. `waiting` counts every request that waits for you, including those to connected apps.
- `GET /actions/history?offset=0` returns finished actions, 100 at a time.
- `POST /actions/decide` takes `id`, `decision` (`approve` or `deny`) and optionally `task: true`, or `standing: true` with `days` (1 to 365, or null for no end) and `unattended`. Without `days` a standing permission lasts 30 days.
- `POST /actions/revoke` takes a permission `id`.
- `POST /actions/rule` takes `kind`, `connector`, `attended` and `unattended`.
- `POST /actions/settings` takes `pendingHours`.
- `/desk#actions/<id>` opens the desk at one waiting request. Requests to connected apps are listed there too, with a link to the page that decides them.
- `zorro.services.pendingApprovals?.()` gives other plugins the `id` and `createdAt` of all waiting requests, oldest first. A plugin with requests of its own adds them with `addPendingApprovals` from `approvals.ts`.

## Local connectors

These run the kinds listed under `local`. On macOS, Zorro uses the stock Calendar, Reminders, and Mail apps. Give the process host macOS Automation permission for the relevant app if macOS prompts. Calendar and Reminders require an exact, unique calendar or list name. Email uses the default sending account configured in Mail.

On macOS, browser navigation uses the default browser. App opening supports Calendar, Finder, Mail, Notes, Reminders, and Safari. On desktop Linux, browser navigation uses `/usr/bin/xdg-open` when the process has a graphical session. Headless Linux deployments can opt into the relay below.

## HTTPS relay

Configure a trusted HTTPS endpoint to handle selected action kinds. Zorro forwards the full arguments of approved actions of those kinds, including email text or calendar notes if applicable. Kinds omitted from this list stay off unless `local` has them. The relay takes a kind that is in both.

```yaml
plugins:
  actions:
    relay:
      url: https://relay.example.net/zorro/actions
      tokenEnv: ZORRO_ACTION_RELAY_TOKEN
      kinds: [calendar_create, reminder_create, email_draft, browser_open]
```

Set the named variable in the process environment or in Zorro's `secrets.env`. Configured relay kinds are unavailable until the token is present. Changing the relay URL requires new proposals, permissions and rules for the changed destination.

The relay runs separately from Zorro. It receives a single HTTPS POST with `Authorization: Bearer <token>`, `Content-Type: application/json`, and `Idempotency-Key: <action-id>`. Its request body has this shape.

```json
{
  "id": "action-id",
  "kind": "reminder_create",
  "args": { "list": "Personal", "title": "Call the dentist", "due": "2027-01-04T15:00:00.000Z" }
}
```

| Kind | Arguments |
| --- | --- |
| `calendar_create` | `calendar`, `title`, `start`, `end`, optional `notes` |
| `reminder_create` | `list`, `title`, optional `due` and `notes` |
| `email_draft` | `to`, `subject`, `body` |
| `email_send` | `to`, `subject`, `body` |
| `browser_open` | `url` |
| `app_open` | `app` |

The relay should authenticate every request, validate and allowlist the typed actions it supports, and store the outcome by action ID to prevent execution on duplicate requests. Reply with a 2xx JSON result whose `status` is one of the following.

- `succeeded` with a `result` describing the completed action.
- `failed` with an `error` describing why no effect occurred.
- `uncertain` with an `error` describing what the owner needs to verify.

Zorro allows a 30-second request, rejects redirects, and accepts up to 8 KiB of response JSON. A lost response or a transport error leaves the action uncertain.

### Run the bundled Mac listener

On the Mac that owns the app accounts, set `ZORRO_ACTION_RELAY_TOKEN` to the same secret as the client and `ZORRO_ACTION_RELAY_KINDS` to a comma-separated allowlist of action kinds. Launch the optional listener.

```sh
ZORRO_ACTION_RELAY_KINDS=calendar_create,reminder_create npm run action-relay
```

The listener binds only to `127.0.0.1:7810` and accepts `POST /actions`. Set `ZORRO_ACTION_RELAY_PORT` to choose another port. Route the private HTTPS proxy's configured endpoint to that loopback address. The upstream request must use `Host: 127.0.0.1:7810` (or the configured port) and preserve `Authorization` and `Idempotency-Key`. Keep the public side restricted to the machines that need the relay. The listener uses the Mac's native actions and may prompt for macOS Automation permissions.

SQLite stores action IDs, request fingerprints, and results at `~/.zorro/action-relay.sqlite`. Set `ZORRO_ACTION_RELAY_DB` to choose another path. Duplicate requests replay the stored result. When a process dies before recording the result, a duplicate reports uncertainty. Use a persistent database path to preserve this behavior across restarts.
