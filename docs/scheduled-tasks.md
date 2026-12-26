# Scheduled tasks

A scheduled task is a prompt that Claudian sends for you at a set time, once or again and again. It goes to a new session or continues an existing one. You can write tasks yourself or ask an agent to set them up.

Tasks run only while Obsidian is open, on the device where they were scheduled.

## The Scheduled list

Open **Scheduled** in the session sidebar, or with the calendar button above the composer in a single pane. It lists the tasks on this device by the day they run next, with paused tasks at the end.

- Click a task to change it.
- **Send now** runs a one-time task early. A repeating task runs once more and keeps its schedule.
- **Pause** stops a repeating task until you resume it.
- **Delete** removes a task. For a repeating task, that ends the whole series.

## Scheduling a prompt

Click **+** in the list and fill in the letter.

| Field | Notes |
|---|---|
| Title | Required. It names the task in the list and in notices, and is never sent. |
| To | A new session, or an existing one to continue. |
| Model | For a new session: a [profile](profiles.md), or a model with its effort. |
| Permission mode | For a new session, beside the model. In a mode that asks, the task can wait for your approval, so pick one that suits a task that runs while you are away. |
| Project | For a new session. Shown when you have [projects](projects.md). |
| Send | The day and time to send it **Once**. Pick **Interval** or **Daily** to [repeat](#repeating) it. |

The prompt arrives as if you had typed it at that time. If the session is busy, it waits for its turn like any other message.

A new session uses the model, effort and permission mode saved with the task, so later changes to your defaults do not affect it. A profile applies with the settings it has when the session starts, even if you rename it.

### Repeating

- **Interval** runs every so many minutes or hours, day and night. Click the unit to change it. The time you set is the next run, and the others are counted from it.
- **Daily** runs at one time on every day of the week. Take days off to run only on some, such as weekdays or every Monday.

To an existing session, a repeating task continues that conversation each time. Otherwise, every run starts a new session, which adds up quickly at a short interval. If a run takes longer than the time to the next one, the next prompt waits in the same session, or starts another new one. Only one waits: further runs are skipped until it is sent. The list shows the task on the day of its next run, with a repeat symbol.

## When a task does not run

| What happened | One-time task | Repeating task |
|---|---|---|
| Obsidian was closed or the computer was asleep | Removed, with a notice | This run is skipped, without a notice |
| Its session is busy, and the same prompt already waits there | Waits as well | This run is skipped, without a notice |
| Its session is archived or deleted, or its profile, model or project is no longer available | Removed, with a notice | This run is skipped, with a notice |

A repeating task always tries again at its next time. A task can still go out up to 10 minutes late, for example after a restart.

After you travel to another time zone, the next run of a daily task can come at the old local time. Later runs follow the new one. Tasks at an interval keep their distance.

## Letting an agent manage tasks

Ask an agent, for example "every weekday at 9, summarize yesterday's notes", "in an hour, sort my inbox note" or "pause the weekly review". It can see, change and delete every task in your list, whoever set it up, without asking for approval.

A task an agent sets up is yours, as if you had created it. Its prompt arrives without a sender or a link to that agent, and the agent is not told how it went.

When you ask for a time or a repetition, the agent should create a task. When it decides to wait on its own, for example for notes to finish syncing, it can send a message to itself or another session at a set time instead. That is its own work, not a task, and it does not appear in the list. See [Cross-session messaging](cross-session-messaging.md#sending-at-a-set-time).

### The tools

`claudian_list_tasks` returns each task's id, title, prompt, state, next run in UTC and repeat days or interval, with the session it continues or the options its new sessions start with.

`claudian_manage_task` creates a task from a `title`, a `text` and an `at`. With a `taskId`, it changes only the fields it is given, with the exceptions below. The result is the task as it is now.

| Field | Meaning |
|---|---|
| `at` | A future date and time such as `2030-01-31T09:00`, in local time unless it has an offset. A task that repeats on weekdays keeps its local time of day, to the minute, and does not run before that day. One that repeats at an interval runs next at this time. |
| `repeatDays` | Weekdays such as `mon,wed,fri`. `none` makes a repeating task run once. |
| `repeatMinutes` | Every this many minutes, such as `120` for every 2 hours, counted from `at`: a whole number from 1 to 525600. It takes the place of `repeatDays`, and the other way round. |
| `sessionId` | The session to continue, which can be the agent's own. A new task without it starts a new session for every run. |
| `profile`, or `provider`, `model`, `reasoning` and `permissionMode` | What a new session starts with. Without a choice, a new task uses your defaults. |
| `projectId` | The project a new session joins, or `none`. A new task defaults to the agent's own project. |
| `state` | `paused` and `active` pause and resume a repeating task. `deleted` ends a task. |

- Changing any option for a new session on a task that continues a session makes it start new sessions instead.
- Changing the model, effort or permission mode of a task with a profile takes it off the profile, keeping the profile's other settings but not its prompt.
- Changing the provider uses your default effort and permission mode for that provider, unless the agent chooses them.

The session, profile, model options and project are checked when the task is saved. The agent can choose any permission mode the provider offers, including one that skips approvals.

In the chat, **List tasks** shows the task titles with their next run, or **Paused**. **Schedule task**, **Update task** and **Delete task** show the task as it is afterwards.

The tools are available wherever the [cross-session tools](cross-session-messaging.md#availability) are.

## Where tasks are saved

Each device has its own files in the vault and runs only the tasks in them. Repeating tasks are in `.claudian/schedules/<device>.json`. One-time tasks, and the next run of each repeating task, are in `.claudian/mailbox/<device>.json`.
