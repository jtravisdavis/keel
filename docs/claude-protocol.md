# How Claude reads and writes tasks for Làm Gì

Làm Gì keeps its tasks in `tasks.csv`, in the private repository `lam-gi-data`. A Claude session that adds or reviews tasks should follow these rules, so each task lands in the right place with a visible reason and nothing the app wrote is lost.

## Writing the sheet safely

1. Read the newest version right before you change it. On a phone or laptop the app may write at any moment.
2. Change only the rows you mean to change, and keep every other row, column and value exactly as it was.
3. Write it back only over the version you read: pass that version's `sha` to the contents API, or push without force. If GitHub says it has changed, read it again and make the same change to the new version.
4. Use a real CSV reader and writer. Titles and notes hold commas, quotes and line breaks.
5. Never remove a row. To retire a task, set Status to `dropped` and Finished to the time.
6. Never put the sheet, or anything from it, in a public repository.

## The columns

| Column | What goes in it |
|---|---|
| Task | The title: short, starting with a verb. |
| Status | `open`, `done`, `dropped`, or `learned` for something the app has learned about the person. |
| Side | `work` or `personal`. |
| Place | `Do first`, `Plan it in`, `Quick, then gone` or `Out of the way`. See below. |
| Due, Time | The day to work on it, `YYYY-MM-DD`, and a time only when there is one, `HH:MM`. |
| Repeats | How it comes back, in words: `every day`, `every weekday`, `every monday`, `every 2 weeks`, `every 15th`, `every month on the last friday`, `every may 1`. |
| Deadline | The day it must be finished, when there is one. |
| Minutes | How long it takes. |
| Labels | `waiting`, `deep`, `thought`, `claude`, separated by commas. |
| Why | One sentence: why it sits where it sits. It shows under the task. |
| Notes | What was decided, where the draft is, the next physical step. |
| Comments | Comments copied from Todoist. |
| Step of | The Id of the task this is a step of. |
| Order | The order of steps inside a task. |
| Added, Changed, Finished | Times in UTC, such as `2026-12-24T14:05:00.000Z`. Update Changed on every row you change. |
| Id | Leave it empty on a new row. Never change one. |

## When adding a task

1. **Always set Due.** A task with no date has nowhere to come back from. Default to tomorrow.
2. **Set Side.**
3. **Waiting on someone?** Add the label `waiting`, name the person at the start (`Check for Sam's reply about the call (messaged Dec 15)`), and set Due to the day to check.
4. **Needs a block of time?** Add the label `deep` and the minutes. Anything of 45 minutes or more is treated as deep work.
5. **Done inside a Claude session?** Write the task as `open <Project> and say "<phrase>"` and put the thread link in Notes. Làm Gì turns this into a button.
6. **A real deadline?** Use Deadline. Due is when to work on it.
7. **Only an idea, with nothing to do yet?** Add the label `thought` and set Due to the day to look at it again.
8. **Set Place by urgency and impact.** `Do first`: both. `Plan it in`: high impact, not urgent. `Quick, then gone`: urgent, low impact. `Out of the way`: neither.

While the app still checks Todoist, a new task added there is copied over within a few minutes when the app is open. A task finished in Todoist is finished in the sheet too. Any other edit in Todoist to a task that was already copied does not come over.

## Daily review

Once a day, review the open tasks and:

1. Set `Do first` on at most 3 work tasks and 3 personal tasks for the coming day. Move one that no longer has to come first to `Plan it in`, not `Out of the way`, when it still matters. Leave the place of tasks with a later date as it is: it says how much the task matters, and the app set it when the task was put down.
2. Give each `Do first` task a Why.
3. Add a side to any task that has none.
4. For each `waiting` task, check whether the reply has arrived. If it has, say so in Notes and set Due to today. If the check date has passed with no reply, leave it due today so it shows under "Check today".
5. Leave tasks labelled `thought` alone: they are not work to rank. Leave rows with the status `learned` alone too.
6. Give any other task with no date a day, or ask what it means if it is a fragment.

Ranking order when choosing `Do first`: hard deadlines in the next 2 days, people waiting on a reply, money and renewals with a real date, then work that moves the year's goals.

## Home, inside the app

Home sorts what the person puts down and files it by the same marks. Its instructions are in `js/triage.js`. What it learns from their answers and corrections is kept as rows with the status `learned`. Any Claude session may read those before adding a task.

## Tell Claude, inside the app

The app has its own small Claude: the person types or says a change and approves it. It follows the same marks as above. It sets `Do first` when asked to put a task first, and the daily review may reset that. A new task with no day goes to today, the same as the Add box. Its instructions and tools are in `js/assistant.js`.
