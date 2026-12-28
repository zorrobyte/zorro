# Computer

A web browser of Zorro's own, for sites that need clicking, typing, a login or a download. Ask for something in the chat. Zorro works on it in the background and reports back there. Watch, approve steps and take over at `/computer`.

It is off until you switch it on. Without it, or with a mistake in its settings, the rest of Zorro runs as usual and `/computer` says what is missing.

## Setup on Linux

1. Install the npm package `playwright-core` in the project. It does not download a browser.
2. Install a Chromium that can use its sandbox, such as the `google-chrome-stable` package. Avoid the Snap version: it cannot read a profile in a hidden directory such as `~/.zorro`.
3. Add this to `~/.zorro/config.yaml` and restart the backend.

```yaml
plugins:
  computer:
    enabled: true
    executable: /usr/bin/google-chrome-stable
    # blockedHosts: [zorro.example.com]   # out of reach, with their subdomains
    # maxSteps: 80                        # model turns per task
    # approvalMinutes: 30                 # how long a request waits for you
```

Add the host name of your own Zorro app to `blockedHosts` if it has a public address. It is added by itself only when `ZORRO_ORIGIN` is set in the backend's environment.

The browser runs headless and always with Chromium's sandbox. The service sets `NoNewPrivileges`, so the sandbox needs unprivileged user namespaces. If the kernel or AppArmor forbids those for your Chromium, it does not start and `/computer` shows the error.

## Who decides

A separate conversation does the work. It has the browser tools and nothing else: no chat history, memory or other actions. Your decisions are enforced in code, not by the model.

| Step | Approval |
| --- | --- |
| Reading the open page | None |
| Opening a page, ordinary controls, filling in a field | Once, for this task, or always on that site |
| Sending a form, pressing Enter, downloads, and controls whose label suggests buying, sending, deleting, signing in and the like | Every time |
| Passwords, one-time codes, card details | Never by Zorro. You take over |

A request shows the exact address or text and marks the control in the picture. If the page changes before you approve, nothing is done. Requests expire, and a restart ends them.

Labels are judged by English words. A site can also attach an effect to a control that sounds harmless, so give "always" only to sites you trust.

When a site refuses automation or asks for a CAPTCHA, Zorro says so, stops trying that site and offers you to take over. Nothing here hides automation or solves challenges.

## Taking over

Take control to log in, answer a CAPTCHA or do a step yourself. Zorro waits until you hand the browser back. What you type goes to the page and is left out of the history and the model's view. After you hand back, Zorro reads the page as you left it, without the contents of private fields.

Downloads that you start while in control are kept as well.

To upload a file, take control, open the page with the file field and press "Upload a file". You see the exact address and the field, pick one file of up to 2 MB and confirm. The site may send the file the moment it gets it. The offer works once and for five minutes. It ends when you use the page, hand back control or the task changes, and nothing is uploaded if the page or the field is no longer what you were shown. Zorro never tries an upload again by itself.

- The page must show exactly one usable file field. Hidden fields, which many sites put behind a styled button or a drop area, fields in frames and folder uploads are refused.
- The file goes from your browser through Zorro's memory to the page. Zorro writes no copy, records neither its name nor its contents, and has no upload tool for the model. After you hand back, Zorro can read what the page itself shows, which may include the file's name or text.

## Isolation

- The profile, downloads and pictures are in `~/.zorro/computer`, readable only by the account that runs Zorro.
- The browser gets a home directory and environment of its own. It does not inherit Zorro's keys, your browser profiles or the desktop keyring.
- All traffic goes through a proxy inside Zorro that resolves each name, refuses private, loopback, link-local and Tailscale addresses, and connects to the address it checked. Only ports 80 and 443 and IPv4 are available.
- It still runs as the same Linux user as Zorro. For a stronger boundary run the whole backend in a container or under its own account.

## Logins

Logins stay between tasks and restarts. "Import cookies" takes the JSON list that cookie export extensions save, or a Playwright storage state. Export only the sites you need, and delete the file afterwards. "Clear all logins" removes the whole profile and the pictures in the history. Downloads stay until you delete them.

The history keeps the last 300 steps and 60 pictures. Pictures leave out private fields but show the rest of the page.

## Code

- `index.ts`: puts the parts together
- `settings.ts`: the plugin's settings; `disabled.ts`: the plugin when they keep it off
- `state.ts`: what is stored: tasks, history, permissions, downloads
- `tasks.ts`: a task from start to report; `chat.ts`: the tools the chat gets
- `worker.ts`: the tools of the conversation that does the work; `steps.ts`: approval and checks around each step
- `desk.ts`: who has control, and what waits for you
- `session.ts`: the running browser; `history.ts`: the record, its pictures and files
- `routes.ts`: requests from the page; `view.ts`: the state it shows; `live.ts`: live updates; `http.ts`: responses
- `results.ts`: error results for the model
- `uploads.ts`: your files for a page, from the offer to the confirmation; `files.ts`: finding the file field and filling it
- `browser.ts`: Chromium through `playwright-core`; `within.ts`: time limits
- `network.ts`: the proxy
- `policy.ts`: what the model reads, which steps are final, blocked sites, cookies
- `page.html`: the page at `/computer`

The tests use a browser in memory and make no outside connections. Only the test of the file fields starts Chrome, where it is installed, with pages of its own.
