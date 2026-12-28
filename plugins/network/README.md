# Network

Connect with someone else who runs Zorro and share single items with them, at `/network`. It works offline: you copy a package out, they paste it in. Zorro sends nothing, looks nothing up and adds nothing about you by itself. There is nothing to configure and no extra npm package.

## Connect

1. Choose Invite, type the name they will see, and send them the package.
2. They import it, accept it and send you their reply.
3. You import the reply. In a call or in person, you read them the first code, they read back the second, and you finish with the third.

Each side sees its next code only after entering the one before it. So both of you know that the other has checked, and only then can anything be shared. Codes must not travel the same way as the packages: whoever can change the packages could change the codes too.

An invitation works once and for at most seven days. Five wrong codes stop it. You can cancel or reject at any stage.

## Share

Write the text for one contact, choose what they may do with it and for how long, then check the preview and approve it. A draft cannot be edited, so what you approve is what you saw. The approval covers this item, this contact and this period, nothing else.

The other side sees the item with its terms and accepts or rejects it. An accepted item stays on the page. Zorro's model cannot see it, unless the owner puts it into the chat box with "Use in chat" and sends it. That button is missing for items that may only be read.

## What it cannot do

- **Know what happened to a package.** The page only knows what you import. The inviter counts as connected after the second code, even if the third is never entered on the other side.
- **Take anything back.** Revoking closes the item or connection here and makes a notice for you to send. Until the notice is imported, the other side does not know. Copies stay with them.
- **Enforce the terms.** Zorro erases an item when it ends, and offers "Use in chat" only if the terms allow it. A person or a changed program can ignore both.
- **Prove who someone is.** The name is what they typed. The codes show that you are talking to the one who holds the keys, so it is on you to recognise them.
- **Agree on the time.** Each side goes by its own clock.

## How it is protected

Everything is `node:crypto`. Each connection has its own Ed25519 and X25519 keys, so two contacts cannot tell from the keys that they know the same person. Every package is signed. Items and notices are also encrypted with AES-256-GCM, under a key derived by HKDF-SHA-256 from a fresh X25519 key. The codes have 60 bits each and depend on both packages and the shared secret.

Invitations and replies are signed but not encrypted. They contain the chosen name, public keys, a random id and either the end time or a fingerprint of the invitation. Someone who intercepts an invitation can answer it first, and the codes then do not match.

The keys and items are in Zorro's database, `zorro.sqlite`, as readable as your chats. Keep backups private. When something ends, its keys and text are removed from the current state, but older database pages and backups can still hold them. Someone who copies the database can also read packages for you that they collected earlier.

Records of ended connections and items stay for three months, so no old package can be used again. After restoring an older backup, that memory is as old as the backup.

## Files

| File | Content |
| --- | --- |
| `text.ts` | Checks on names, texts and choices |
| `package.ts` | Packages, signatures, encryption and codes |
| `state.ts` | The stored document and every change to it |
| `page.ts` | The page |
| `index.ts` | Routes |
