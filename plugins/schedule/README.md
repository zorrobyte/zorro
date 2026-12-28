# Schedule

Reminders and recurring jobs. A due job is sent to the main chat as a message to Zorro, who does it and answers there. Zorro sets and cancels jobs with `schedule_add` and `schedule_cancel`. The owner manages them at `/tasks`.

## The page

- **Scheduled** lists every task with its next run and its history. Each task can be edited, paused, resumed, run now, stopped while it runs, and deleted.
- **Running now** lists answers, tool calls and compactions in progress. Each can be stopped by itself. Zorro's own loops are listed under "Always running" with a link to where they are managed.
- **Activity** lists tool calls in the chat and in private background conversations, messages Zorro sent on its own, task runs, and the owner's changes to tasks. Proposed actions show their current state from the Actions plugin when it is on.
- **Usage** shows today's tokens and cost, and totals by model.

## How tasks behave

- A run that fails is retried after 5 seconds, then at growing intervals up to 5 minutes. A restart does not lose or repeat it.
- **Run now** leaves the schedule of a repeating task as it is. A one-time task is finished by it. During a retry wait it retries at once.
- **Pause** lets a run in progress finish, and ends one that was waiting to retry. Resuming skips the repeats that were missed. A one-time reminder that was missed is given on resume.
- **Edit** is refused while the task runs. Editing a task that waits to retry ends that run. If its time is unchanged and has passed, it starts again with the new text.
- **Stop** ends the current run, including its tool calls. A stopped run is not retried.
- **Delete** does not stop an answer that has already started.

The last 500 runs and 300 changes are kept. Jobs saved by earlier versions need no migration.

## Options

```yaml
plugins:
  schedule:
    dailyTokens: 2000000 # Optional. Shows a meter and a warning on the page.
    warnPercent: 80 # When the warning starts. The default is 80.
```

The limit only warns. It does not stop Zorro. A day starts at midnight in the configured timezone. Specialists and intelligence reviews are not counted, because their use is not recorded in the main ledger.

## Routes

`GET /tasks` is the page. The rest is JSON.

| Route | Body or query |
|---|---|
| `GET /tasks/data` | |
| `GET /tasks/activity` | `?limit=` 1 to 500, default 50 |
| `GET /tasks/usage` | |
| `POST /tasks/edit` | `{ id, title, task, at }` or `{ id, title, task, cron }` |
| `POST /tasks/pause`, `/resume`, `/run`, `/stop`, `/delete` | `{ id }` of a task |
| `POST /tasks/work/cancel` | `{ id }` from `running` in `/tasks/data` |

`at` is local time as `YYYY-MM-DDTHH:MM`. A refused request gets `{ error }` with status 400, 404 or 409.
