# Waking Zorro between checks

The Gmail and Google Calendar channels look every few minutes. With Composio triggers they can look as soon as something happens. This is optional and off by default. Without it, everything works at the usual interval.

A delivery from Composio is only a hint that it is time to look. Zorro checks its signature and then reads Gmail or the calendar itself, as on every check. Nothing in the delivery is stored, logged or shown to the model.

## Before you start

- Gmail or Google Calendar is on at `/channels` and has completed a check.
- `COMPOSIO_API_KEY` and `plugins.connections.userId` are set. Only deliveries for that user id count.
- You have a public HTTPS host name for this alone, such as `hooks.example.com`. Do not use the app's own name, which should stay on a private network.

## Set it up

1. In Composio, create a trigger for new Gmail messages, one for calendar changes, or both, on the accounts Zorro uses. Note each trigger id and connected account id.
2. In Composio's webhook settings, set the address to `https://hooks.example.com/triggers/composio` and the payload version to V3. Copy the signing secret.
3. Put the secret in `~/.zorro/secrets.env`, with mode 0600:

   ```ini
   ZORRO_COMPOSIO_WEBHOOK_SECRET=replace-with-the-secret
   ```

4. List what may wake Zorro in `~/.zorro/config.yaml`. Leave out a source you do not use:

   ```yaml
   plugins:
     triggers:
       enabled: true
       secretEnv: ZORRO_COMPOSIO_WEBHOOK_SECRET
       minSeconds: 30
       sources:
         gmail: { account: ca_your_gmail_account, triggers: [ti_your_gmail_trigger] }
         calendar: { account: ca_your_calendar_account, triggers: [ti_your_calendar_trigger] }
   ```

5. Add the proxy below and restart the backend.

## The proxy

The backend has no sign-in, so the proxy must pass on this one address and nothing else. For Caddy, add a site of its own:

```caddyfile
hooks.example.com {
	@composio {
		method POST
		path /triggers/composio
	}
	handle @composio {
		request_body {
			max_size 256KiB
		}
		rewrite * /triggers/composio
		reverse_proxy 127.0.0.1:7800 {
			header_up Host {upstream_hostport}
		}
	}
	handle {
		respond 404
	}
}
```

- `rewrite` sends a fixed path, however the request spelled it, and drops any query.
- The backend answers only to its local name, so the proxy sets `Host`. Do not set `ZORRO_ORIGIN` or change the app for this.
- Change 7800 if you changed `port` in `config.yaml`.
- Never proxy a prefix such as `/triggers/*` or the whole backend.
- With another proxy, pass the body through unchanged and keep the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers. The signature covers the exact body.

## Check it

```sh
curl -fsS http://127.0.0.1:7800/triggers
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://hooks.example.com/triggers/composio
curl -s -o /dev/null -w '%{http_code}\n' https://hooks.example.com/history
```

The first shows whether it is on, what is missing, and when each source last gave a hint. The second must print 401 and the third 404. If the third prints anything else, take the site down: the backend is exposed.

Then send yourself an important mail and look at the time of the last check at `/channels`.

| Answer to a delivery | Meaning |
| --- | --- |
| 200 `woken` | The channel looks now |
| 200 `duplicate` | This delivery was already used |
| 200 `covered` | The channel was woken less than `minSeconds` ago |
| 200 `off` | The channel is off at `/channels` |
| 401 | Not signed with this secret, signed more than five minutes ago or ahead, or not a version 3 trigger message. Subscribe the address to `composio.trigger.message` only |
| 403 | Signed, but the user, account or trigger is not listed. The log says so |
| 404 | `enabled` is not `true`, or the proxy refused it |
| 413 | The body is missing, over 256 KiB or took over 10 seconds |
| 429 | More than 120 deliveries in a minute |
| 503 | Something is not set up, or the signature check or the channel failed or took over 10 seconds. The log says which |

To turn it off, set `enabled: false`, restart the backend and remove the proxy site. To change the secret, replace it in both places and restart. Deliveries signed with the old one are refused.

## Limits

- It is no faster than Composio's own trigger. Some triggers look at the app at intervals themselves.
- A hint can be lost: when Zorro is down, when it stops at the wrong moment, or when it comes within `minSeconds` of another. Whether a refused delivery is sent again is up to Composio. The regular checks find what a hint missed, so keep them on.
- Waking a channel does not change what it reports. Gmail still counts only unread mail marked important, and nothing is reported while proactive reviews are paused.
- The account and trigger ids are fixed in `config.yaml`. An account that is connected again has a new id, and its deliveries get a 403 until you update the list and restart. A late delivery for the old id only causes a check of the account connected now.
- Zorro remembers the last 256 deliveries, for an hour. If it stops while waking a channel, the same delivery is accepted again after 30 seconds. A delivery's signed time must be within five minutes, so keep the machine's clock right. A repeat that got past both could only cause one more check.
- The limit of 120 a minute counts everyone who can reach the address. A flood can crowd out real hints, but not the regular checks. Limit the rate at the proxy or a firewall if that happens.
- Whoever has the signing secret and knows the ids can make Zorro check more often, at most once per `minSeconds` for each source. Each check is a Composio call.
- The automated tests sign their own deliveries. A real delivery from Composio through a real proxy still needs a live check.
