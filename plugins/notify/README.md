# Phone notifications

Sends short alerts to your phone through an [ntfy](https://ntfy.sh) topic. The text is fixed and never includes chat content or action details.

```yaml
plugins:
  notify:
    url: https://ntfy.example.com/your-private-topic
    tokenEnv: ZORRO_NTFY_TOKEN   # optional: the variable in secrets.env that holds the access token
    message: Zorro has a new message for you.   # optional
    approvalSeconds: 15          # optional: time between looks for waiting approvals
    retrySeconds: 30             # optional: wait before the first retry
```

There are two separate switches, both off at first.

| Alert | Turn on | API |
| --- | --- | --- |
| New messages from Zorro | Settings in the desk | `POST /notify` with `{ "enabled": true }` |
| Actions waiting for approval | `/channels` | `POST /notify` with `{ "approvals": true }` |

New messages are finished replies and messages Zorro sends on its own, in the main chat and in your side chats. The alert is the same for all of them and does not say which chat it was. What happens inside background work, such as that of specialists, scheduled jobs and the browser, and chats you deleted never cause one. Zorro does not check whether you have the chat open.

Approval alerts go by the `pendingApprovals` service. Local actions and connected apps add their requests to it. The approvals plugin adds workspace commands and steps in Zorro's browser, so those need that plugin to be on. You get one alert for each approval that starts waiting after you turn them on, also across restarts, and none for one that was decided or expired before Zorro looked. Approvals that arrive close together can share an alert. Open `/approvals` in Zorro to review them.

A question from the browser is not an approval and causes no approval alert. The chat message about a browser step or question is a new message like any other, so with both switches on a browser step can cause one alert of each kind.

## Delivery

Alerts wait in a stored queue and go out one at a time, oldest first. The queue survives a restart. Messages written before alerts were turned on, or while Zorro was not running with this plugin, never cause one. While an alert waits, newer ones of the same kind share it, because the text is the same.

| Status | Meaning |
| --- | --- |
| `pending` | Waits for its first attempt or for a retry at `nextAttemptAt` |
| `sending` | The request is running |
| `sent` | The ntfy server accepted it. This does not prove that your phone showed it |
| `failed` | The server refused it, the token is missing, or the retries ran out |
| `unknown` | The request broke off, so the alert may or may not have arrived |
| `cancelled` | You turned these alerts off while it waited |

Zorro retries when the server could not be reached or answered HTTP 408, 425, 429, 500, 502 or 503. The wait starts at `retrySeconds` and doubles each time, up to an hour, for at most 8 attempts. A longer `Retry-After` from the server is respected. An alert is given up when its next attempt would come more than a day after it was queued.

An `unknown` alert is never retried automatically, because that could notify you twice. This covers a timeout, a connection that broke, HTTP 504 and a stop or crash of Zorro during the request.

Turning alerts off cancels the ones that wait, and they do not come back when you turn alerts on again. A request that is already running can still arrive.

| Request | Effect |
| --- | --- |
| `GET /notify` | The switches, `lastSentAt`, `lastError` and, while a retry waits, `nextRetryAt` |
| `GET /notify/deliveries` | The most recent alerts (about 50), newest first, with status, attempts, times, HTTP status and error |
| `POST /notify/retry` with `{ "id": "…" }` | Queues a `failed` or `unknown` alert again. Its kind must be turned on |
| `POST /notify/clear` | Forgets finished alerts and the last error. Waiting ones stay |

The records and the log never hold the alert text, the address, the topic or the token.
