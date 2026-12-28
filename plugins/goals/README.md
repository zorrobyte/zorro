# Goals

Keeps track of what the owner wants to achieve, independently of scheduled work. Goals have a title, reason, next step, summary, status (active, done or dropped), notes, history and links. A goal may have subgoals one level deep. Saving a goal does not start a job or set a reminder.

## Use

Enabled by default; set `plugins.goals: false` in config.yaml to disable it. Use the Goals view in the shared client to add, update, mute and organize goals. A muted goal (and its descendants) should not be brought up proactively; the owner can still ask for help. Links point to existing scheduled tasks, library documents or Spaces. Removing a link does not remove its target.

| Tool | Purpose |
| --- | --- |
| `goal_save` | Create or update a goal by exact title or ID; omit fields to leave them unchanged |
| `goal_link` | Link or unlink an existing task, document or Space using its ID |

The current goal state is provided as a live context section rather than a stored prompt. Mutations by the assistant are recorded once for each tool call in Pi Durable so safe replay does not add duplicate changes.

## Recurring execution

Open **Schedule goal execution** in the goal details. Edit the instruction offered from the goal’s next step. Choose a weekly, weekday, daily or custom five-field cron schedule. The default is Monday at 9 am in your configured time zone. **Enable goal execution** creates one owned recurring task in the main chat. Only the owner can enable or resume it. Each occurrence follows the scheduler’s normal tool and approval rules.

Edit the saved instruction separately from the goal's next step. **Run now** adds one run without moving the regular schedule. The goal shows the next run and five recent runs with outcomes and approval links. Acknowledging a request does not imply its action succeeded. A run can finish while the goal stays active.

Completing, archiving or muting a goal suspends future runs. Muting a parent also suspends its subgoals. After reopening or unmuting, use **Resume execution** to restart the schedule. Missed occurrences during the pause are skipped. Work in progress can finish. Use **Stop** in Tasks to interrupt it.

Deleting a goal includes its execution task in the preview. Finish or stop an active run first. Deleting just the task preserves run history, and the goal can be scheduled again.

## Owner API

| Request | Purpose |
| --- | --- |
| `GET /goals` | List current goals |
| `POST /goals` | Create/update goal fields |
| `POST /goals/link`, `/goals/unlink` | Attach or remove a reference |
| `POST /goals/mute` | Change mute state |
| `POST /goals/note`, `/goals/note/delete` | Edit or remove a note |
| `POST /goals/delete/preview` | Preview affected goals and owned jobs, get confirmation token |
| `POST /goals/delete` | Delete using the current confirmation token |
| `GET /goals/execution?id=<goal-id>` | Availability, time zone, eligibility, task state and recent runs |
| `POST /goals/execution` | `{ id, action: "save", task, cron }` creates or edits the recurring step. Actions `pause`, `resume` and `run` take only `id` and `action` |

Deleting a goal can also remove its subgoals and owned scheduled jobs. Review the preview first. Unrelated links leave their targets intact. The [schedule](../schedule/README.md) plugin runs the work and keeps its history.

## Implementation and checks

`model.ts` holds the durable document, validation and goal mutations. `execution.ts` coordinates recurring work with the scheduler. `deletion.ts` plans and executes confirmed deletion. `index.ts` exposes routes, tools and live context.

Run `node --test tests/goals.test.ts tests/goal-jobs.test.ts tests/goal-lifecycle.test.ts tests/current-goals-schedule.test.ts` from the repository root.
