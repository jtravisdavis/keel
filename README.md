# Làm Gì

A calm front end for Todoist (formerly Keel). One screen says what to do now, and a ledger proves that nothing on the list is lost.

Làm Gì is a static web app. It has no server of its own. Tasks stay in Todoist; the app reads and writes them from the browser with your Todoist API token, which is stored on your device only. Settings can sync between devices through a private GitHub repository that you own. This repository holds code only: no tasks, no names, no token.

## What it does

| Screen | What it is for |
|---|---|
| Now | The top 3 tasks for today, ranked, each with the reason it ranks there. Deep work is listed apart. |
| Waiting | Everything you are waiting on someone for: who, since when, and the day to check. |
| Deep | Work that needs a block of time. Block it and add it to your calendar. |
| Ahead | Tasks with a future date. They move to Now on their day. |
| Ledger | The count of every open task in Todoist against what the app shows, with a full recount. |

Other parts:

- **Work, Personal, Both.** The page follows your work hours and changes colour so you know which side you are on. A manual switch holds until the next change of hours.
- **Carried over, never overdue.** A task that passes its date moves forward quietly. After 3 days it asks you to do it, move it or drop it. Nothing is shown in red.
- **Burst.** One task at a time with a countdown, for days when a lot gets done at once.
- **Welcome back.** After 36 hours away, a short summary of what moved, then the carried tasks one at a time.
- **Claude sessions.** A task written as `open Planning and say "weekly review"` gets a button that copies the phrase and opens the thread.
- **Capture.** Type and press Enter. End the line with `tomorrow`, `next week`, `#w` or `#p` to set the day or the side. Works offline.

## How nothing gets lost

1. Every change waits in an outbox on the device until Todoist confirms it. It survives reloads and being offline, and it is sent once.
2. A change Todoist refuses is kept in the Ledger with Try again and Discard. It is never dropped silently.
   If the key stops working, the Ledger asks for a new one and sends what was waiting with it.
   If a sync fails for any other reason, the status line says so and keeps saying so, across reloads, until a sync works.
3. Every open task is placed in exactly one of four places: due now, waiting, ahead, or no date yet. The Ledger shows the four counts and the total, and lists by name any task without a place.
4. A full recount runs at least every 12 hours and on request. It compares Todoist's complete list with the local copy and corrects any difference.
5. Nothing is deleted. Dropping a task labels it `dropped` and completes it, so it stays in Todoist's history.

## How tasks are marked

Làm Gì uses plain Todoist features, so Claude and the Todoist apps can read and write the same marks. See [docs/claude-protocol.md](docs/claude-protocol.md).

| Mark | Meaning |
|---|---|
| label `work` or `personal` | Which side the task belongs to. Without one the app guesses and shows a question mark. |
| label `waiting` | Waiting on someone. The due date is the day to check. |
| label `deep` or a duration of 45 min or more | Deep work that needs a block. |
| label `claude` | A task done inside a Claude session. |
| label `dropped` | Decided against. Completed, kept in history. |
| priority p1, p2, p3 | Ranking set by the nightly Claude review. |
| comment starting `Why now:` | The reason shown under the task. |

## Run and test

```
npm start          # serves the app at http://localhost:8765
npm run test:all   # 80 rule and data tests and 46 browser tests against stand-ins for Todoist and GitHub
```

The browser tests need Playwright with Chromium. There is no build step: the files in this repository are the app.

## Settings on every device

Work hours, work days, the extra words that mean personal, and the burst and deep-work lengths sync through a second, private repository (`lam-gi-data`), using a fine-grained access token that can reach only that repository.

1. Create a private repository named `lam-gi-data`. It can be empty.
2. In the app open Ledger, then Settings, and follow "Create the access token on GitHub". Give the token access to `lam-gi-data` only, with Contents set to read and write.
3. Paste the token and press Connect. Do this once on each device.

The app keeps one file there, `settings.json`, which is plain JSON and can be edited by hand. A device that has not changed its settings takes the file. When two devices both changed, the later change wins, and the repository history keeps every earlier version. A change made offline uploads when the connection returns. Tasks and tokens are never written to the repository.

## Publishing

The live site is served by GitHub Pages from the `gh-pages` branch. After a change lands on `main`, publish it with:

```
git push origin main:gh-pages
```

## Fonts

Bricolage Grotesque and Atkinson Hyperlegible Next, both under the SIL Open Font License.
