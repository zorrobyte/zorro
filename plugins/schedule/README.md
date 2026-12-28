# Schedule

Reminders and recurring jobs. A due job is sent to a chat as a message to Zorro, who does it and answers there. That is the side chat it was asked for in, or else the main chat. Zorro sets and cancels jobs with `schedule_add` and `schedule_cancel`. The owner manages them at `/tasks`.

## The page

- **New task** opens an editor with a title, what Zorro should do, and when: once, daily, on weekdays, weekly, monthly or by a cron rule. A review follows, and only its **Create task** button saves anything. A repeating task can also run once at once, if you tick that box. All times are in the time zone from the configuration, which the editor names; a task has no time zone of its own.
- **Scheduled** lists every task with its next run and its history. Each task can be edited, paused, resumed, run now, stopped while it runs, and deleted.
- **Running now** lists answers, tool calls and compactions in progress. Each can be stopped by itself. Zorro's own loops are listed under "Always running" with a link to where they are managed.
- **Activity** lists tool calls in the chat and in private background conversations, messages Zorro sent on its own, task runs, and the owner's changes to tasks. Proposed actions show their current state from the Actions plugin when it is on.
- **Usage** shows today's tokens and cost, and totals by model.

## How tasks behave

- A run that fails is retried after 5 seconds, then at growing intervals up to 5 minutes, until `maxAttempts` is reached. A restart does not lose or repeat it.
- **Run now** leaves the schedule of a repeating task as it is. A one-time task is finished by it. During a retry wait it retries at once. After a problem it is the way to retry by hand.
- **Pause** lets a run in progress finish, and ends one that was waiting to retry. Resuming skips the repeats that were missed. A one-time reminder that was missed is given on resume.
- **Edit** is refused while the task runs. Editing a task that waits to retry ends that run. If its time is unchanged and has passed, it starts again with the new text.
- **Stop** ends the current run, including its tool calls. A stopped run is not retried.
- **Delete** does not stop an answer that has already started.

### Tasks from a side chat

- A task that Zorro sets in an ordinary side chat belongs to that chat, also once it is archived. The page and the side panel link to it from the task, its runs and the activity, and never show its name.
- Tasks made on the page belong to the main chat. So do those from earlier versions, and those set in the chat of a channel such as Telegram.
- When the side chat is deleted, the task does not move to the main chat. It stays in the list, says that its chat is no longer available, and offers no **Run now**, **Retry now** or **Resume**. It can be deleted.
- The side panel shows with a run only what its own chat recorded meanwhile.

### A draft for a podcast

`/tasks?draft=podcast&frequency=daily` (or `weekly`) opens the editor with a template for a private podcast. Nothing is saved or started by the link, and it never holds the subject. The page that links here can put the subject in `sessionStorage` under `zorro:podcast-draft`, as `{"topic": "..."}` or plain text. It is removed when the editor closes. Without it, the owner has to fill in the subject before the review.

`speech_narrate` works only in a run that the owner's own message started. So a scheduled run, "Run now" included, writes the script, saves it and asks; the episode is recorded after the owner answers in the chat. This needs the speech plugin with a configured voice service, and the library. The editor shows what `GET /speech/status` says at that moment, which can be different when a run comes.

### Tasks that belong to a goal

`zorro.services.goalJobs` lets the goals plugin manage [owner-enabled goal execution](../goals/README.md) and delete a goal's own tasks. The contracts are in `plugins/goals/execution.ts` and `plugins/goals/deletion.ts`. Goal execution shares scheduled delivery, permissions, and run history with every other task.

- The tasks go in the same commit as the goal, all or none, exactly as with **Delete**: their timers are let go, and their runs and changes stay in the history.
- Unlike **Delete**, it refuses while one of the tasks runs, because that run may already have changed something. Stop it or let it finish first.
- A task whose earlier run may have changed something can be deleted, and the owner is told so before confirming.
- Any change to a task, a run included, makes an earlier confirmation invalid. A restart alone does not.
- One-time tasks that are done count as gone. When this plugin is off, unlink ordinary owned tasks before deleting a goal. If it has an execution task, turn this plugin back on to delete it with the goal.

There can be 200 tasks. A title has at most 200 characters, a task 20,000 and a cron rule 200. A rule has five fields, so once a minute is the most often it can run.

The last 500 runs and 300 changes are kept. Jobs saved by earlier versions need no migration.

## How a run can end

| Outcome | Meaning |
|---|---|
| `done` | Zorro answered, and no action it took was refused, failed or left waiting |
| `submitted` | Zorro answered, but something it asked for waits for approval or still runs. `requests` says where its outcome is recorded |
| `blocked` | At least one action was refused |
| `failed` | An action failed, or the run failed while the task was paused |
| `uncertain` | It broke off after an action without a clear result, so the action may have happened |
| `exhausted` | Every allowed attempt failed |
| `stopped`, `cancelled` | The owner stopped it, or changed the task before it ended |

Recorded tool results determine the outcome across attempts. An unresolved action takes precedence over a refusal, which takes precedence over a failure. A later lookup or successful step cannot erase an earlier problem. The activity list shows the individual results.

After `blocked`, `failed`, `uncertain` or `exhausted`, a one-time task stays in the list until it is retried, edited or deleted. A repeating task goes on with its next time, until `maxFailedRuns` runs in a row went wrong. Then it waits for the owner to retry or resume it.

## Not doing things twice

- An attempt that took no action is simply asked again.
- An attempt whose actions all have a clear result is continued, so Zorro sees what it did. When it cannot be continued, the run ends as `uncertain`.
- An attempt with an action that failed or has no recorded result ends as `uncertain` at once. Tools that only look something up or file a request do not count here.
- The next run after an uncertain one tells Zorro to check what was done first.

A tool this plugin does not know counts as one that may have changed something. The lists are in `evidence.ts`.

## Missed times and changing clocks

- When Zorro was off or busy, one late run stands for all the times that passed. The later ones are counted as missed. Times skipped by a pause are not counted. Counting stops at 1,000 at a time.
- A task for a fixed hour runs once a day. If the clocks skip its time, it runs as much later as they jumped. If its time comes twice, it runs the first time.
- A task for every hour (`*` in the hour field) follows the hours that really pass.
- When the configured timezone changes, repeating tasks move to the new clock at the next start. One-time tasks keep their moment.

## Options

```yaml
plugins:
  schedule:
    maxAttempts: 8 # Attempts per run, from 1 to 20. The default is 8, over about 10 minutes.
    maxFailedRuns: 3 # Failed runs in a row before a repeating task waits for you, from 1 to 100. The default is 3.
    dailyTokens: 2000000 # Optional. Shows a meter and a warning on the page.
    warnPercent: 80 # When the warning starts. The default is 80.
```

The token limit only warns. It does not stop Zorro. A day starts at midnight in the configured timezone. Specialists and intelligence reviews are not counted, because their use is not recorded in the main ledger.

## Routes

`GET /tasks` is the page. The rest is JSON.

| Route | Body or query |
|---|---|
| `GET /tasks/data` | |
| `GET /tasks/activity` | `?limit=` 1 to 500, default 50 |
| `GET /tasks/usage` | |
| `POST /tasks/create` | `{ requestId, title, task, at }` or `{ requestId, title, task, cron, runNow }`, answered with `{ id, title, nextAt }` |
| `POST /tasks/edit` | `{ id, title, task, at }` or `{ id, title, task, cron }` |
| `POST /tasks/pause`, `/resume`, `/run`, `/stop`, `/delete` | `{ id }` of a task |
| `POST /tasks/work/cancel` | `{ id }` from `running` in `/tasks/data` |

`at` is local time as `YYYY-MM-DDTHH:MM`. A new task also takes an ISO time with an offset, such as `2027-01-02T08:00:00-05:00` or one that ends in `Z`. A refused request gets `{ error }` with status 400, 404 or 409.

`requestId` is made by the page for each new task: 8 to 100 letters, digits, `-` or `_`. The same request again gets the first answer and makes nothing, also after a restart, or when the task is done or deleted. With other contents it gets 409. A refused request leaves its id free. To know this, a digest and the answer are kept for every task made this way. `runNow` is optional, and refused for a one-time task, which it would use up.

Each task in `/tasks/data` has a `state`: `scheduled`, `waiting`, `running`, `retrying`, `paused`, or the outcome of a last run that went wrong. Next to it are `reason`, `trigger` and `attempts` of the latest run, `maxAttempts`, `retryAt`, `overdue` with `dueAt`, `missed`, `failures` (runs in a row) and `held` (it waits for the owner). Each run has `reason`, `trigger`, `dueAt`, `attempts`, `missed`, `calls`, `failedCalls` and `requests`.

A task or run that belongs to a side chat also has a `destination`: `{ "chat": "thread", "href": "/#thread/<id>" }`, or `{ "chat": "unavailable" }` when that chat is deleted or is not one a task may answer in. Without it, the place is the main chat. In `/tasks/activity` a run has the same `chat` and `href` itself, with `"main"` for the main chat.

## Files

| File | What is in it |
|---|---|
| `index.ts` | Options, routes, tools and start |
| `state.ts` | What is stored, and the run history |
| `time.ts` | Timezones, cron rules and changing clocks |
| `delivery.ts` | The durable task that sends, follows and retries a run |
| `evidence.ts` | What an attempt really did |
| `create.ts` | Making a task, for the tool and the page alike |
| `controls.ts` | What the owner can change |
| `goal-jobs.ts` | Goal execution and deleting the tasks of a goal together with it |
| `views.ts`, `http.ts`, `tasks.html` | The page and its data |
