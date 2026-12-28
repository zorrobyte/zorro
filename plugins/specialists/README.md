# Specialists

Zorro can hand a self-contained assignment to a specialist for research, analysis, writing or review. It does this with the `delegate` tool, from the main chat and from side chats.

## Who can ask

- **Main chat:** every run can use specialists, including scheduled work that runs there.
- **Side chats:** only while every message the run answers is the owner's own and was sent from the signed-in app. A scheduled task, a report or a channel message is refused, also when it joins the owner's run before the call.
- **Everything else is refused:** background conversations, and specialists themselves.

This is decided from stored records, when a job is created. A call that is replayed after a restart goes on with the job it already has.

## What a specialist gets

A specialist works in a conversation of its own and sees only its role, the task and the context that Zorro wrote for it. It gets no transcript, memory, goals or tools of the chat that asked. Research can ask for web access, which adds only the web tools, and those are counted.

## Where the result goes

The result is the answer to the `delegate` call, so it lands only in the chat that asked, once.

Stopping a chat cancels its unfinished specialists and leaves those of other chats at work. A result that was already saved as done stays in the chat, and Zorro sees it with your next message. The stop itself starts no new run. An answer that had not been saved yet is cancelled with the rest.

## Limits

All chats share these limits.

```yaml
plugins:
  specialists:
    maxMinutes: 10 # working time of one specialist, also across restarts
    maxParallel: 3 # at work at once; others wait for their turn
    maxPerHour: 20 # started in the last hour
    maxWebCalls: 12 # for one research job
    # web: false # no web access for specialists, even when the web plugin is on
```

## Interface

`GET /specialists` lists the jobs of all chats, newest first, with `id`, `role`, `task`, `status` (`running`, `done`, `failed` or `cancelled`), `result`, `at`, `starts` and `webCalls`. A running job with `starts: 0` waits for its turn.
