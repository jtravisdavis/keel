# How Claude reads and writes tasks for Làm Gì

Làm Gì keeps its tasks in `tasks.csv`, in the private repository `lam-gi-data`. A Claude session that adds or reviews tasks should follow these rules, so each task lands in the right place with a visible reason and nothing the app wrote is lost.

## Writing the sheet safely

1. Read the newest version right before you change it. On a phone or laptop the app may write at any moment.
2. Change only the rows you mean to change, and keep every other row, column and value exactly as it was.
3. Write it back only over the version you read: pass that version's `sha` to the contents API, or push without force. If GitHub says it has changed, read it again and make the same change to the new version.
4. Use a real CSV reader and writer. Titles and notes hold commas, quotes and line breaks.
5. Never remove a row. To retire a task, set Status to `dropped` and Finished to the time.
6. Never put the sheet, or anything from it, in a public repository.
7. Leave the folder `inbox/` alone. It holds thoughts from the brain dump page that the app has not taken in yet: the app puts each one in the sheet and then deletes its file. A thought that is still there is not lost and not yet a task.

## The columns

| Column | What goes in it |
|---|---|
| Task | The title: short, starting with a verb. |
| Status | `open`, `done`, `dropped`, or `learned` for something the app has learned about the person. |
| Side | `work` or `personal`. |
| Due, Time | The day to work on it, `YYYY-MM-DD`, and a time only when there is one, `HH:MM`. |
| Repeats | How it comes back, in words: `every day`, `every weekday`, `every monday`, `every 2 weeks`, `every 15th`, `every month on the last friday`, `every may 1`. |
| Deadline | The day it must be finished, when there is one. |
| Minutes | How long it takes. |
| Labels | `waiting`, `deep`, `thought`, `claude`, separated by commas. |
| Fixed day | `yes` when the person chose the day in Due themselves, today included. The app then never offers the task before it, and it is the only kind of day the app calls carried over when it passes (a time or a repeat counts too). Leave it empty for a day you worked out, the day to check on a waiting task included: such a day says from when the task comes up, and is never late. Leave it empty too for a day that has already passed, and for a task labelled `thought`. |
| First step | The small act that begins it, in a few words: `Open last year's report`. Leave it empty when the title already is one. `?` means a step was just done and the app will ask Claude for the next one. |
| Step minutes | How long that first step takes. |
| Bundle | A name shared by tasks that belong together, spelled the same on each. `-` means the person took it out of a bundle: never fill it in again. |
| Why | One sentence: why it sits where it sits. It shows under the task. |
| Notes | What was decided, where the draft is, the next physical step. The app adds a line of its own when the person passes a task on: `Passed to <name> on YYYY-MM-DD`, or `Waiting on someone since YYYY-MM-DD` when it waits on somebody who is not named (either can end with ` at HH:MM`). The last such line says who a `waiting` task waits on. Keep these lines as they are, each on a line of its own, and add new words above or below them. |
| Comments | Comments copied from Todoist. |
| Urgent, Impact, Focus, Action, Work, Weight | Where it sits on six scales from 0 to 100. See "The map" below. |
| Sure | How sure that place is, 0 to 100. 95 and up means the person set it: never change that one. |
| Loss | How much is lost if it is left too long, 0 to 100. |
| Clock | How that happens: `cliff` (fine until a moment, then lost), `slope` (a little worse each day), `grows` (better for waiting) or `flat`. |
| Placed | The day the place was given, `YYYY-MM-DD`. Urgent is as of this day; the app moves it on from there. |
| Step of | The Id of the task this is a step of. |
| Order | The order of steps inside a task. |
| Added, Changed, Finished | Times in UTC, such as `2026-12-24T14:05:00.000Z`. Update Changed on every row you change. |
| Id | Leave it empty on a new row. Never change one. |
| Claude, Claude link | How far a task is that the person handed over with “Claude, do this”: `asked` (written by the app), then `has`, `plan` and `done`, and the address of the session that works on it. Only the session that picks such tasks up writes `has`, `plan`, `done` and the address. In any other session leave both as they are, and leave them empty on a new row. Not the same as the label `claude`. Keep both columns, also when every cell in them is empty. |

## When adding a task

1. **Always set Due.** A task with no date has nowhere to come back from. Default to tomorrow.
2. **Set Side.**
3. **Waiting on someone?** Add the label `waiting`, name the person at the start (`Check for Sam's reply about the call (messaged Dec 15)`) unless the Notes name them (`Passed to <name> on …`), and set Due to the day to check. When you take `waiting` off a task whose Due has passed, set Due to today and empty Fixed day, as the app's "Stop waiting" does: a day to check is never a day that was missed.
4. **Needs a block of time?** Add the label `deep` and the minutes. Anything of 45 minutes or more is treated as deep work.
5. **Done inside a Claude session?** Write the task as `open <Project> and say "<phrase>"` and put the thread link in Notes. Làm Gì turns this into a button.
6. **A real deadline?** Use Deadline. Due is when to work on it.
7. **Only an idea, with nothing to do yet?** Add the label `thought` and set Due to the day to look at it again.
8. **Give it a place on the map, or leave all ten columns empty** (the six scales, Sure, Loss, Clock and Placed)**.** With them empty the app finds the place by itself the next time it is open. Never fill in only a guess as if it were sure.
9. **Belongs to something bigger?** Use the bundle name that is already there. Start a new bundle only for tasks that end in one result, such as one event or one report. Being about the same subject is not enough.

While the app still checks Todoist, a new task added there is copied over within a few minutes when the app is open. A task finished in Todoist is finished in the sheet too. Any other edit in Todoist to a task that was already copied does not come over.

## The map

There are no levels and no boxes. Every task is a point on six scales, and its order in the app follows from that point, what waiting would cost, today's date and how small its first step is. The full wording is `MAP` in `js/triage.js`; the arithmetic is `js/space.js`.

| Scale | 0 | 100 |
|---|---|---|
| Urgent | nothing is ever lost by waiting | something real is lost within hours. Every 10 points halves the time: 90 a day, 80 two days, 70 four, 60 a week, 50 two weeks, 40 a month, 30 two months, 20 four months |
| Impact | nobody would notice | changes the year for them or for somebody else |
| Focus | a tap | the hardest thinking they do. From 65 it needs a block of its own |
| Action | a passing wonder. Below 35 it is a thought, not a task | one concrete move they could make now |
| Work | only home | only work. From 40 to 60 it shows on both sides |
| Weight | forgotten once it is written down | it keeps them awake |

Find a number by comparing: look for the task just below it and the one just above it on that scale, and put it between them. Use exact numbers such as 37 or 72, and keep the list scattered. A clock keeps running after the day in Placed, so do not raise Urgent only because days have passed.

## Daily review

Once a day, review the open tasks and:

1. Do not rank. The app works the order out again every day. Move a task on the map only when something real changed: a date was set, somebody is now stuck, or it stopped mattering. Set Placed to today when you change Urgent.
2. Give the first few tasks in the order a Why, and a First step where the title does not say how to begin.
3. Add a side to any task that has none.
4. For each `waiting` task, check whether the reply has arrived. If it has, say so in Notes and set Due to today. If the check date has passed with no reply, leave it due today so it shows under "Check today".
5. Leave tasks labelled `thought` alone: they are not work to rank. Leave rows with the status `learned` alone too.
6. Give any other task with no date a day, or ask what it means if it is a fragment.

## Home, inside the app

Home sorts what the person puts down and files it by the same marks. Its instructions are in `js/triage.js`. What it learns from their answers and corrections is kept as rows with the status `learned`. Any Claude session may read those before adding a task.

## Tell Claude, inside the app

The app has its own small Claude: the person types or says a change and approves it. It follows the same marks as above. When asked to put a task first or to let it wait, it changes Impact or Urgent, and that then counts as set by the person. A new task with no day goes to today, the same as the Add box. With every day it passes, it says in `own_day` whether the person named that day in the request, today included, and the app writes Fixed day only then. A day it chose itself, such as today for a new task or the day to check while waiting, leaves Fixed day empty, and takes it off a task whose day it moves. So does a day that has already passed, whoever named it. When it takes `waiting` off a task whose day to check has passed, it sets Due to today and empties Fixed day. Its instructions and tools are in `js/assistant.js`.
