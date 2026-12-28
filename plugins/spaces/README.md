# Spaces

Small interactive pages, such as a tracker, checklist, calculator or dashboard, that Zorro or the owner makes. The owner uses them at `/spaces`; `/spaces?id=ID` opens one.

A Space is up to three files (`html`, `css`, `js`, together at most 1 MiB) and one saved state (JSON, at most 256 KiB). In its code, `zorro.state` is what was saved last and `await zorro.save(value)` saves. Nothing is saved without that call. A save based on outdated state is refused.

## Isolation

A Space runs in a sandboxed frame with an opaque origin: scripts, but no cookies, storage, forms, pop-ups or network. The page around it checks each message's source, origin, nonce, form and size, and only takes saves. Opening the frame's address directly shows an empty page.

A browser that does not support the `webrtc` policy is covered only by a script that removes WebRTC, which hostile code could get around. A downloaded copy has the network rules but not the sandbox.

## Versions, snapshots and trash

- Each change of the files adds a version; 30 are kept. Restoring one adds it as the latest. The saved state has no history.
- Editing changes only the draft. **Publish snapshot** freezes the files, state, title and icon behind an unguessable link. **Update snapshot** makes the same link show the draft as it is now. **Revoke** ends the link for good.
- A link still needs the sign-in to Zorro. There is no public access and no live sharing, and Zorro has no tool to publish.
- Deleting ends the link and moves the Space to the trash for 30 days.

Records are in Zorro's database and files in the `spaces` folder of Zorro's home. Back up both together.

## Tools

`space_save`, `space_read`, `space_list`, `space_update`, `space_state`, `space_delete` and `space_restore`.
