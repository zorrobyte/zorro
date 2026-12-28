# Mail

An optional owner-only Gmail inbox surface in the shared client. It reads the connected Gmail account through Composio, displays recent inbox messages as plain text, and prepares replies or forwards for exact approval. This plugin is not an autonomous inbox-cleanup agent.

## Configuration

```yaml
plugins:
  mail:
    enabled: true
```

Off by default. Enable it in config.yaml, restart Zorro and connect Gmail at `/connections` (see [Connections](../connections/README.md)). The inbox reads Gmail anew on each request, up to 25 messages. The plugin itself does not cache, log or expose the messages to a model and has no model tools.

## Sending workflow

1. Open the inbox in the shared client and choose reply or forward.
2. Review the draft and submit it to the connections approval queue. Submission does not send mail.
3. Review and approve the exact request at `/connections`. Only a successful provider call is displayed as sent.
4. If a submitted draft still awaits approval, you may replace it with an edited draft; the replacement requires a new approval. If the account changed, refresh the inbox and draft again.

The original message and current account are rechecked at review/submission. A draft key deduplicates requests; approval, running, success, failure and uncertainty remain distinct. No archive, trash, standalone compose, attachment-send or background mail handling is implemented here. For unattended mail checks see [Channels](../channels/README.md) and [Triggers](../triggers/README.md).

| Request | Purpose |
| --- | --- |
| `GET /mail/inbox` | Read the current inbox |
| `POST /mail/review` | Validate a draft without recording it |
| `POST /mail/submit` | Submit a confirmed draft for approval |
| `POST /mail/revise` | Replace an unapproved request with a new draft/key |
| `GET /mail/submission?key=...` | Look up the current request status |

## Implementation and checks

`message.ts` bounds and parses mailbox content; `compose.ts` validates drafts and constructs the fixed Gmail actions; `requests.ts` defines the connection approval contract; `index.ts` supplies the HTTP routes. Run `node --test tests/mail.test.ts tests/mail-compose.test.ts tests/mail-connection.test.ts tests/mail-revise.test.ts tests/mail-revise-connection.test.ts`. These use test doubles, not live Gmail.
