# How Claude writes tasks for Làm Gì

Làm Gì reads ordinary Todoist tasks. A Claude session that adds or reviews tasks should follow these rules so each task lands in the right place with a visible reason.

## When adding a task

1. **Always set a due date.** A task with no date has nowhere to come back from. Default to tomorrow.
2. **Add one side label:** `work` or `personal`.
3. **Waiting on someone?** Add the label `waiting`, name the person at the start (`Check for Sam's reply about the call (messaged Dec 15)`), and set the due date to the day to check.
4. **Needs a block of time?** Add the label `deep` and a duration. Anything of 45 minutes or more is treated as deep work.
5. **Done inside a Claude session?** Write the task as `open <Project> and say "<phrase>"` and put the thread link in the description. Làm Gì turns this into a button.
6. **A real deadline?** Use the Todoist deadline field. The due date is when to work on it; the deadline is when it must be done.
7. Put context in the description: what was decided, where the draft is, the next physical step.

## Nightly review

Once a day, review the open tasks and:

1. Set priority **p1** on at most 3 work tasks and 3 personal tasks for the coming day. Set **p2** on what should follow. Reset yesterday's p1 and p2 marks that no longer apply to p4.
2. On each p1 task add a comment that starts with `Why now:` and gives the reason in one sentence. Làm Gì shows the newest such comment under the task.
3. Add a side label to any task that has none.
4. For each `waiting` task, check whether the reply has arrived. If it has, say so in a comment and set the due date to today. If the check date has passed with no reply, leave it due today so it shows under "Check today".
5. Give any task with no date a due date, or ask what it means if it is a fragment.
6. Never delete a task. To retire one, add the label `dropped` and complete it.

Ranking order when choosing p1: hard deadlines in the next 2 days, people waiting on a reply, money and renewals with a real date, then work that moves the year's goals.

## Tell Claude, inside the app

The app has its own small Claude: the person types or says a change and approves it. It follows the same marks as above (a side label, `waiting` with a check date, `deep`, the deadline field, `dropped` plus complete instead of delete). It sets p1 when asked to put a task first, and the nightly review may reset that. A new task with no day goes to today, the same as the Add box. Its instructions and tools are in `js/assistant.js`.
