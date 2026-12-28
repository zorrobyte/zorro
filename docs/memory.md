# Memory

Zorro remembers what you tell it, in Markdown files in Zorro Home. Memory is part of the backend. It has no server, port or database of its own.

This page is for using and running it. The [plugin's README](../plugins/memory/README.md) has the API and the file format.

## Where it is

Zorro Home is `~/.zorro`, or `ZORRO_HOME`.

| Path | What it holds |
| --- | --- |
| `memory/YYYY-MM-DD.md` | The log: every fact, in the file of the day it was said, or added by you |
| `USER.md` | A short profile: who you are and how you like to be helped |
| `MEMORY.md` | Short lasting context: projects, people, decisions and commitments |
| `zorro.sqlite` | How far learning has got in each chat, what is paused, and when the short files are due for a look. Ids, times and hashes, no facts |

The log is the source. Searches read it, and the two short files are summaries made from it. A file appears when there is first something to put in it. Zorro keeps the files readable by your user only. They are not encrypted.

For each message of yours, Zorro looks up matching facts in the log and gives them to the model, together with the start of both short files: whole lines, up to about 3,000 characters from each.

## Settings

Memory is on by default and needs no settings: `memory: {}` is enough. There are two optional ones, in `config.yaml` in Zorro Home:

```yaml
plugins:
  memory:
    captureFromNow: true # only for a home with older chats, see below
    embeddings:
      enabled: true
      python: /absolute/path/to/venv/bin/python
      model: /absolute/path/to/bge-small-en-v1.5 # optional
      startSeconds: 90 # these three are the defaults
      answerSeconds: 30
      idleSeconds: 600
```

- `captureFromNow` keeps Zorro from [learning from your older chats](#upgrade-a-home-with-older-chats). It is off unless set to `true`.
- `embeddings` also finds facts said in other words. See [local embeddings](../deploy/embeddings.md).

Leave out what you do not need. If you already have a `plugins` section, put `memory` into it. Changes need a restart of the backend.

## What Zorro learns

Zorro learns from your own messages in the main chat and in your threads. It waits until a chat has been quiet for two minutes, or 15 minutes at most when it goes on. If the chat's context is summarised, the messages are due at once.

The messages, with facts that may be related, go to the model you chose for the main chat. It proposes facts and checks them in a second request. A fact is kept only when it rests on a message of yours that is still there. The model can still miss something or get it wrong, so look at `/knowledge` now and then.

These are left out:

- passwords, keys, codes, and card, bank and identity numbers
- messages that ask not to be remembered, and the message before a "forget that"
- quoted mail, pages, code and long quotations
- messages you deleted or hid from Zorro before they were learned from

This goes by patterns, mostly English ones. They can miss a secret, or leave out something harmless.

### Upgrade a home with older chats

Without `captureFromNow`, memory goes on from where an earlier version had got to. If there is no such place, it reads the main chat from its beginning, which sends those messages to the model. From threads that exist by then, it learns only what you write afterwards. Facts that an earlier version kept in a database are not carried over either way.

To leave the older messages out, set `captureFromNow: true` **before the first start** of the new version. That start skips everything in all chats so far, including messages that were still waiting to be learned from.

- It happens once per home. Later starts go on from where learning got to, also when you keep the setting, remove it or set it again.
- It cannot be undone. Removing the setting does not bring the skipped messages back.
- If you set it later, it still skips once: whatever has not been learned from by that start. Facts learned before stay, and you can forget them.
- It does not change what you paused, and it deletes no messages.
- That it happened is noted in `zorro.sqlite`. If you restore a backup from before, and the setting is still there, it happens again.

### Pause it, or switch it off

| | Pause at `/knowledge` | `memory: false` in `config.yaml` |
| --- | --- | --- |
| For | All chats, or single ones | Everything |
| Learning from chats | Stops | Stops |
| What it knows | Still used. You can add, correct and forget | Not used. The files stay where they are |
| What you write meanwhile | Never learned, also not after you resume | **Learned when you switch it on again** |

If Zorro should not catch up later, pause learning before you switch memory off. A pause survives restarts.

If you pause while the model is reading messages, Zorro checks again when the answer comes and keeps nothing from them, even if you have resumed by then. It cannot take back what was already sent to the model, and facts stored before the pause stay. Zorro also goes on updating the two short files from the facts it has, which sends those facts to the model.

## See and change facts

`/knowledge` lists the newest facts, up to 100. A search shows the closest matches, up to 50. What you add there is stored in your own words, without asking the model.

| Status | Meaning |
| --- | --- |
| active | Used and listed |
| superseded | Corrected. It stays in the log as history |
| expired | The end date you gave has passed |
| forgotten | The words are gone, only a marker is left |

Only active facts are listed and searched. A fact without an end date stays active until you correct or forget it, however old it is.

### The short files

Open them under "Memory files" at `/knowledge`, or in an editor. An edit counts from the next message on, without a restart.

- **Zorro edits them too.** It looks at one file at a time, at most every 15 minutes, when facts have changed or after a week. It can reword or remove your lines, but leaves headings alone. A line it removes is not kept elsewhere, so keep your own copy of text that matters.
- **Removing a line does not forget the fact.** It is still in the log and can come back. Use Forget.
- **A line is not a fact.** What you write there is given to the model, but a search does not find it. Add it as a fact too if it should last.
- **Keep them short.** The page accepts 16,000 characters, but only the start of each file goes along with a message. Zorro itself stays within 40 lines in `USER.md` and 120 in `MEMORY.md`.
- **"The page has changed since you opened it"** also appears when a new line repeats, word for word, a fact that was corrected, has expired or was forgotten. Word it differently, or add the fact again first.

### The log

The page does not edit the log. Prefer Correct and Forget. If you do open a file:

- You can change the words of a fact. Leave the `<!-- zorro:memory … -->` comment behind them exactly as it is.
- A plain bullet of your own counts as a fact of that day.
- One damaged comment stops all of memory from being read, not just that line. Make a copy of the file first.
- Keep the file as UTF-8 text under 8 MB. A link in its place is refused.

## Forget something

Use Forget at `/knowledge`, or ask in a chat. In a chat, Zorro first names the facts, and forgets them only after you answer with a plain yes within ten minutes. It reads these answers in English only.

Forgetting takes the words out of the log and both short files. Lines that seem to say the same go too, so a line you wanted to keep can be lost. The log keeps a marker with ids, times and a hash of the words. A short or predictable fact could be guessed from the hash.

What forgetting does not reach:

- the original chat messages, and notes from background reviews
- backups, and copies made by an editor, a sync tool or the file system
- what was already sent to the model or other services
- **the earlier wording of a corrected fact.** It is no longer used, but stays readable in the log. To remove it, stop Zorro and delete its whole line, with the comment
- other facts that mention the same thing in their own words

If you say it again later, Zorro can learn it again. Deleting a chat message that was already learned from does not forget its facts.

## Import from another assistant

Nothing is stored until you confirm.

1. Open `/import-memory`, copy the message there and send it to the other assistant.
2. Paste the answer and choose Preview. It can be a list, plain lines or JSON, up to 200,000 characters. The preview shows up to 300 facts and says how many are left.
3. Go through the list. Edit the wording, and untick what Zorro should not keep.
4. Choose Import and confirm. You can stop on the way and go on later.

| In the preview | What happens |
| --- | --- |
| New | Ticked for you |
| Similar to a known fact, or a repeat | Not ticked. Tick it if you want it as well |
| Already known | Cannot be chosen |
| Looks like a secret, asks not to be remembered, or is over 1,000 characters | Blocked until you change it |

Facts are stored in the wording you see, and count as said on the day of the import. A date from the other assistant is added as "(noted 2025-03-14)". Headings are not imported. The filters are the same patterns as above, so read the list yourself. The pasted text is gone when you leave the page.

A statement that you imported once and then corrected or forgot is not recorded again in the same words. Add it at `/knowledge` instead.

## Check that it works

After a start, the backend's log has a line that ends in `memory: ready`. Then, in the project folder:

```sh
node scripts/doctor.ts
curl -fsS http://127.0.0.1:7800/memory/status
```

The doctor should say `OK` for `memory`. The second command, with your own `port`, answers like this:

```json
{ "ready": true, "enabled": true, "claims": 12, "mode": "lexical", "lastCaptureAt": 1798459200000 }
```

`claims` counts the active facts. `mode` is `hybrid` when embeddings are set up, which does not prove that they work. `lastCaptureAt` is missing until something was learned from a chat.

`ready` only says that the files could be opened. To test the rest, add a fact at `/knowledge` and ask about it in a chat. To test learning, mention something new in a chat and look for it after a few minutes.

| What you see | Meaning |
| --- | --- |
| "Paused", "Paused with all chats" | You paused learning |
| "next around …" with `quiet`, `long` or `compaction` | Messages are waiting for the times above |
| `retry`, or "Last problem: learning: …" | The model failed. The messages are kept, and Zorro tries again after 30 seconds, then at longer intervals of up to 30 minutes. Check the model server |
| "Last problem: upkeep: …" | A short file could not be updated. The facts are not affected |
| "Last problem: reading: …", or "Long-term memory did not answer" | The files could not be read. Look for a damaged comment, wrong permissions or text that is not UTF-8 in the file you edited last |
| "Memory is not ready yet", or "Long-term memory is offline" | The files could not be opened. Zorro tries again every few seconds. Check the owner and permissions of the home |
| 404 at `/memory/status` | The plugin is off |

Problems are reported by their kind only, because the details could quote you. Neither the page nor the log names the damaged line. A problem can stay on show until learning or an update of a short file next succeeds, or until a restart. Chat works without memory.

## Check a backup

Both kinds of backup include the log, the short files and `zorro.sqlite`. [Backup, restore and moving](../deploy/recovery.md) has the steps. Stop Zorro first, then:

```sh
npm run backup -- --output /absolute/path/to/backup
npm run backup -- --verify /absolute/path/to/backup --digest DIGEST
ls /absolute/path/to/backup/data /absolute/path/to/backup/data/memory
```

The last command should show `USER.md`, `MEMORY.md` and the daily files, as far as you have them. Verifying compares every file with the backup's own list. It does not check that the facts can be read, so after a restore, run the checks above and look for a few facts.

Restore the files and the database from the same backup. Otherwise messages can be skipped or read again. A backup holds everything that you had not forgotten when it was made, and restoring it brings that back.
