# Triggers

Optional signed Composio webhook receiver that makes Gmail or Calendar channels check sooner than their normal polling time. A delivery is a hint, not a tool call or a request to act. The channel fetches the connected app itself; the event content is not stored, logged or given to a model.

## Configuration

Off by default. Enable only the sources you want, using your own Composio connected-account and trigger IDs.

```yaml
plugins:
  triggers:
    enabled: true
    secretEnv: ZORRO_COMPOSIO_WEBHOOK_SECRET
    minSeconds: 30
    sources:
      gmail: { account: ca_example, triggers: [ti_example] }
      calendar: { account: ca_other, triggers: [ti_other] }
```

Set the named webhook secret and `COMPOSIO_API_KEY` in secrets.env, and configure the owner user ID in `plugins.connections.userId`. Enable the matching [Connections](../connections/README.md) and [Channels](../channels/README.md) integrations. Restart and check `GET /triggers` for configuration problems. Follow [deployment guide](../../deploy/triggers.md) for the HTTPS webhook route; do not expose the private backend indiscriminately.

## Verification and reliability

`POST /triggers/composio` requires the signed webhook ID, timestamp and signature headers. The Composio SDK verifies the exact body (V3 trigger-message events only, within five minutes). The signed user, connected account and trigger ID must match configuration. Delivery bodies are limited to 256 KiB, the endpoint is rate limited to 120 reads per minute, and operations have ten-second deadlines. `minSeconds` is the minimum gap between hints for a channel (above zero and at most 3,600 seconds).

Pi Durable stores recent delivery IDs and per-channel hint times for deduplication across restarts. Duplicate or coalesced hints do not launch redundant checks. A failed wake can be tried again; disabled channels do not run. Normal polling remains the fallback. A webhook acknowledgement does not prove a downstream action occurred.

| Request | Meaning |
| --- | --- |
| `GET /triggers` | Enabled state, setup problem if any, source names and last hint times |
| `POST /triggers/composio` | Verify origin and wake the configured channel |

No model tools, arbitrary webhook handlers or automatic external actions. Connector and channel permissions still apply.

## Implementation and checks

`index.ts` owns configuration, routing, throttling and the durable delivery record; `composio.ts` is the SDK signature and origin adapter. Run `node --test tests/triggers.test.ts` from the root; real webhook transport and credentials require a separate live check.
