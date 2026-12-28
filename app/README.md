# App

The app serves the web client and passes everything else to the backend. `main.ts` starts it, `gateway.ts` decides what gets through, `sessions.ts` keeps the sign-ins, and `assets.ts` serves the files in `public/`. For the settings and the HTTPS proxy, see [deploy/README.md](../deploy/README.md).

In **local mode**, without `ZORRO_ORIGIN`, only this computer can open the app and nobody signs in. In **remote mode** every device signs in with `ZORRO_ACCESS_KEY`.

## Devices

`/devices` lists the open sign-ins and signs them out: one, all others, or all of them. It asks before each. The app answers these paths itself, so they do not exist on the backend.

| Request | Answer |
| --- | --- |
| `GET /devices` | The page |
| `GET /devices/data` | `{ remote, devices: [{ id, label, current, signedIn, lastRequest, expires }] }`, with times in milliseconds |
| `POST /devices/revoke` | `{ ended, signedOut }`, and the new list unless this device was signed out too |

`POST /devices/revoke` takes JSON with `"confirm": true` and either `"id"` or `"scope"`, which is `"others"` or `"all"`. Like every other change, it needs the session cookie and the exact `Origin`.

- Signing a device out also cuts off its open event streams, uploads and downloads.
- In local mode the page says that there is nothing to manage, the list is empty, and `revoke` answers 409.
- The `id` is random, new with every sign-in, and gives no access. The value of the cookie is never shown.
- The label, such as "Chrome on Mac", is made of a few fixed words when the device signs in. The app keeps neither the full User-Agent nor an IP address. Two devices of the same kind differ only in their times.
- "Last request" is when the last request started. A chat that is just open can have an old one.

## Limits

- A sign-in lasts 7 days, however much it is used. Restarting the app ends all of them, because they are only in memory.
- At most 20 are open at a time. One more ends the one whose last request is the oldest.
- After 10 wrong access keys within a minute, sign-in answers 429 until that minute is over, also to the right key. Devices that are signed in are not affected. The count is for everyone together: behind the proxy all requests come from the same address, and forwarding headers can be forged. So someone who keeps sending wrong keys can keep you from signing in. Making the proxy reachable only on a private network prevents that.
- Signing a device out does not change the access key. If someone else may know it, set a new `ZORRO_ACCESS_KEY` and restart the app.
