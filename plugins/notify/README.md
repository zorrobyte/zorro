# Phone notifications

Sends short alerts to your phone through an [ntfy](https://ntfy.sh) topic. The text is fixed and never includes chat content or action details.

```yaml
plugins:
  notify:
    url: https://ntfy.example.com/your-private-topic
    tokenEnv: ZORRO_NTFY_TOKEN   # optional: the variable in secrets.env that holds the access token
    message: Zorro has a new message for you.   # optional
    approvalSeconds: 15          # optional: time between looks for waiting approvals
```

There are two separate switches, both off at first.

| Alert | Turn on | API |
| --- | --- | --- |
| New messages from Zorro | Settings in the desk | `POST /notify` with `{ "enabled": true }` |
| Actions waiting for approval | `/channels` | `POST /notify` with `{ "approvals": true }` |

Approval alerts need a plugin that offers the `pendingApprovals` service. You get one alert for each approval that starts waiting after you turn them on. Approvals that arrive close together can share an alert. Open Actions in Zorro to review them.

An alert is recorded before it is sent and is not retried, so a failed connection can lose one but never repeats it. `GET /notify` shows the last error.
