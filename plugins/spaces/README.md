# Spaces

Small interactive pages, such as a tracker, checklist, calculator or dashboard, that Zorro or the owner makes. The owner uses them at `/spaces`; `/spaces?id=ID` opens one.

A Space is up to three files (`html`, `css`, `js`, together at most 1 MiB) and one saved state (JSON, at most 256 KiB). In its code, `zorro.state` is what was saved last and `await zorro.save(value)` saves. Nothing is saved without that call. A save based on outdated state is refused.

## Isolation

A Space runs in a sandboxed frame with an opaque origin: scripts, but no cookies, storage, forms, pop-ups or network. The page around it checks each message's source, origin, nonce, form and size, and only takes saves. Opening the frame's address directly shows an empty page.

A browser that does not support the `webrtc` policy is covered only by a script that removes WebRTC, which hostile code could get around. A downloaded copy has the network rules but not the sandbox.

## Versions, snapshots and trash

- Each change of the files adds a version; 30 are kept. Restoring one adds it as the latest. The saved state has no history.
- Editing changes only the draft. **Publish snapshot** freezes the files, state, title and icon behind an unguessable link. **Update snapshot** makes the same link show the draft as it is now. **Revoke** ends the link for good.
- A snapshot's link still needs the sign-in to Zorro. There is no live sharing, and Zorro has no tool to publish.
- Deleting ends every link of the Space and moves it to the trash for 30 days. Recovering it brings no link back.

Records are in Zorro's database and files in the `spaces` folder of Zorro's home. Back up both together.

## Its side chat

Each Space can have one side chat. **Start side chat** makes an ordinary one, named after the Space, and opens it. **Choose a chat** or **Switch** takes one there is, and **Unlink** only forgets the choice. Nothing is sent by any of this. **Ask Zorro to change it** leaves its unsent draft in that chat, or in the main one when there is none or it is archived.

- **What is stored** is the id of the chat, in a record of its own (`zorro.spaces-chats`). Its name is looked up each time. Snapshots, public pages, downloads, the lists of Spaces and Zorro's tools never tell of it.
- **What can be chosen:** side chats that are not deleted. An archived one has to be picked from the list. The main chat, a channel's chat and background work are refused. Several Spaces can share a chat.
- **Deleting.** Once the chat is deleted, the Space has none. A Space in the trash keeps its choice, and deleting it forever removes it. The chat itself always stays, with its name.
- **Without the chat plugin** the controls are hidden and the choice stays stored.

| Route | Answer |
| --- | --- |
| `GET /spaces/chat?id=ID` | `{available, chat?: {id, title, archived}, ended?}`. `ended` says that the chosen chat was deleted. |
| `POST /spaces/chat` with `{id, chat, base, archived?}` | The same. `chat` is the new choice and `base` the one it replaces, null for none. 409 if another one was chosen meanwhile, or for an archived chat without `archived: true`. |

The page makes the chat with `POST /threads` and then links it. If a second tab was faster, the empty chat is deleted again. If the connection breaks between the two, an empty chat with the Space's name can be left in the list. A request id for blank chats in `POST /threads`, as there is for those with a `source`, would close that gap.

## Public pages

Off by default. They are separate from snapshots: a static page that anyone with the link can see without signing in. To allow them, name the origin that serves them in `config.yaml`:

```yaml
plugins:
  spaces: { publicOrigin: https://pages.example.com }
```

It must be an exact HTTPS origin, without a path or a slash at the end. The option only adds the routes and the controls at `/spaces`. The app in front of the backend keeps asking for a sign-in until it lets the route below through.

- **Approval.** The owner sees the finished page and a caution, then approves it. The approval names the version and a digest of exactly that page. After any edit or new title it is refused. Each update needs its own approval, and no tool can give one.
- **Contents.** The page is stored as it was approved. It holds the title, HTML and CSS, never the saved state, the icon, the id or comments from the source. Text that styles hide is still in it.
- **Replace link** gives the same page a new address. **End public page** ends the link for good. Copies that people made remain.
- Removing the option hides all public pages. They come back with it, unless they were ended, which stays possible.

### What a public page can contain

Text, headings, lists, tables, `details`, links within the page (`#id`), and PNG, JPEG, GIF or WebP pictures as `data:` addresses. Every element needs its closing tag. CSS can use `@media`, `@supports`, `@container`, `@layer` and `@keyframes`.

Everything else is refused with a reason: JavaScript, forms, buttons, SVG, frames, video, `data-` attributes, other links, and CSS with `url()`, `@import`, `@font-face` or backslashes. The whole page can be at most 1 MiB.

### The public route

`GET /published/space?token=TOKEN`, with 64 lowercase hex digits and nothing else in the query. Every other address, and every link that has ended, gets the same 404 page. For whoever puts it on the internet:

- Let through only `GET` with exactly this path, and forward no cookies or credentials. Everything else under `/spaces` stays behind the sign-in, also `/spaces/public/*`.
- Pass the status and all headers on unchanged. The policy (`sandbox`, `default-src 'none'`) and `no-store` are part of the protection.
- The token is a secret. Keep the query out of access logs, and do not cache.
- Limit the rate of requests. The route does not do that itself.
- Do not let `HEAD` through: the backend answers it with 200 for any token.
- Preferably use an origin of its own rather than the app's.

## Tools

`space_save`, `space_read`, `space_list`, `space_update`, `space_state`, `space_delete` and `space_restore`.
