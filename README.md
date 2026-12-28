# Làm Gì

A task app that sorts itself (formerly Keel). Put down whatever is on your mind and it gets filed. One screen says what to do now, and a ledger proves that nothing on the list is lost.

Làm Gì is a static web app. It has no server of its own. Tasks, settings and what it has learned about you live in a private GitHub repository that you own, as a table you can open and read. The app reads and writes it from the browser with an access token that is stored on your device only. Sorting and Tell Claude, which are optional, send your open tasks to Anthropic with your own API key. This repository holds code only: no tasks, no names, no token.

## What it does

| Screen | What it is for |
|---|---|
| Home | A blank page that asks “Làm gì?”, which means “do what?”. Write what is on your mind, or tap the round button and say it; the button turns into Save once there are words. Claude works out what it is and files it. It opens empty every time: nothing that is due, asked or left open is on it. On a phone it lies in the middle: a swipe one way leads to Now and on through the lists, a swipe the other way to the one thing. A small arrow at each edge of the screen, just above the keyboard, shows that both swipes are there and points the way the finger goes. They are only signs, not buttons, and they are gone while you write or talk. |
| The one thing | One step in big letters on an empty page, and nothing else. It comes only when you ask: see below. |
| Now | One card: the next thing to do, with its first step in big letters. “Show everything for today” shows the list in its place: the top 3, each with the reason it ranks there, deep work, and what else is due. |
| Waiting | Everything you are waiting on someone for: who, since when, and the day to check. |
| Deep | Work that needs a block of time. Block it and add it to your calendar. |
| Ahead | Tasks with a future date, and thoughts kept for later. They come back on their day, though the card on Now may offer a task up to a week sooner. |
| Ledger | The count of every open task and where each one is shown, what is in the saved sheet, and the settings. |

Other parts:

- **Work, Personal, Both.** The page follows your work hours and changes colour so you know which side you are on. A manual switch holds until the next change of hours.
- **Bundles.** Tasks that belong together stand in a list as one line, with the one to do next in front. A tap brings out the rest. See below.
- **Carried over, never overdue.** A task that passes a day of your own moves forward quietly. After 3 days it asks you to do it, move it or drop it, unless a stronger reason has the line (a deadline, someone waiting, money, a note from Claude). Nothing is shown in red.
- **Only your own days can be late.** A day is your own when the sheet says so in "Fixed day", or when it has a time or a repeat. The app writes "Fixed day" when you tap a day ("Today", "Tomorrow", "Make it a task for today"), pick one on a thought's receipt, or end a line with "today", "tomorrow" or "next week", typed or spoken, on Home or in the Add box. It never writes it for a day that has already passed, by any of these ways. With a Claude key that typed day stays yours as long as the line is one thing and Claude files it on that day. When Claude sorts a thought, it also writes "Fixed day" if it reads a day you named in other words. A day it worked out is not yours, however clear it seems. Through Tell Claude a day is yours when Claude reports that you named it, today included ("move it to Friday", "the plumber one is for today"), unless that day has already passed (a time or a repeat still makes it yours, see the limits below). A day Claude chose is not: today for a new task you gave no day, or the day to check on something you are waiting for. Every other day was picked by the app, to say from when a task comes up. So is the day to check when you use "Waiting on someone" or "I nudged them". A picked day is never late: once it has come the line reads "Any time" instead of "Due", it adds nothing to the task's place in the order, the welcome-back summary leaves it out, the Ledger lists it as "Any time", a message about the task says "any time" instead of naming the old day, and Tell Claude is told not to call it late. While a task waits on someone, its day is the day to check, whoever chose it: the app says "Check today", never "Carried", also on the receipt and in the message when you put the same thing down again. A day you tap with "Check later" is a day to check too, and is not marked as yours. When you stop waiting after the day to check has passed, with the button or through Tell Claude, the task comes up today and that day is not yours; Undo puts everything back. A day to check that is still to come stays as it is, so one you named stays yours. A thought whose day has come reads "A thought to look at again", and a thought is never carried. When you change something to "A thought for later" on its receipt and the app picks the day to look at it again, that day is not yours, also after you make it a task again. A hard deadline still speaks. What still moves a task up over time is how long ago it was placed, which is separate from its day.
- **Days from before this version.** A task that has a day but no "Fixed day" in the sheet counts as picked by the app, whoever set that day, because nothing recorded it. That includes tasks copied in from another app. Tasks that showed as carried over before will stop doing so unless they have a time or a repeat. To keep one as your own, tap a day on it, tell Claude which day it is for, or write `yes` in its "Fixed day" cell. When Claude finds a place for an older task, it marks the day yours only if the task's own words name the day, never a day that has already passed, and never the day of something you wait on or of a thought.
- **Known limits in whose day it is.** Where Claude reads your words (sorting a thought, Tell Claude), the app goes by what Claude reports about whether you named the day. It cannot check that itself, except for "today", "tomorrow" and "next week" at the end of a line. A task already on today has no "Today" button to make the day yours: tell Claude ("that one is for today"), or use Other, Pick a day, today. A repeating task always counts as its own day. If you stop waiting on one after its day to check has passed, it moves to today and reads "Due today", not "Any time". If you stop before that day, it keeps the day to check as its day and is carried once that passes, because nothing saved tells that day from one of its own. A task whose own title says it waits ("Waiting on ...", "Check for ...'s reply") stays on Waiting after "Stop waiting", as before. A thought can still have "Fixed day" in the sheet, from a day tapped on it by hand: it means nothing while it is a thought, and counts once it is made a task. A task with a time loses the time when you use "Waiting on someone", and when "Stop waiting" moves a day that has passed to today. The Ledger counts every task on Now under "Due now", also one whose picked day has passed. A day that has passed still counts as yours when it has a time or a repeat, because those always do: if Claude puts a task with a time on such a day, it is carried at once. Through Tell Claude, "stop waiting" together with a new time or repeat keeps a day to check that has passed, and the task is carried from it. On the receipt of something you wait on, "Tomorrow" marks that day as yours, while "Check later", "Tomorrow" on the task does not. "Not before the 15th" counts as a day you named, so the task is not offered early, and it is carried once the 15th has passed. After "Stop waiting" on a task whose title says it waits, the message says it comes up today although it stays on Waiting.
- **Burst.** One task at a time with a countdown, for days when a lot gets done at once.
- **Welcome back.** After 36 hours away, a line on Now leads to a short summary of what moved, then the carried tasks one at a time.
- **Claude sessions.** A task written as `open Planning and say "weekly review"` gets a button that copies the phrase and opens the thread.
- **Capture.** The Add box on the lists takes the same thoughts as Home. Without a Claude key, end the line with `tomorrow`, `next week`, `#w` or `#p` to set the day or the side. Works offline.
- **Talk instead of typing.** Every box has a microphone, except the ones for keys and for the name of the repository. The button beside a box listens while the box is empty and sends once there are words. A browser that cannot listen shows none; the keyboard of a phone has a microphone of its own.
- **Tell Claude.** Type or say what to change, in your own words, and approve the result with one tap. See below.

## How nothing gets lost

1. A thought is saved to the list the moment it is put down, before Claude is asked anything. If Claude cannot be reached, or gives an answer that cannot be used, the words stay as they were typed.
2. Every change waits in an outbox on the device until it is in the sheet on GitHub. It survives reloads and being offline. A change whose answer was lost is sent again without being made twice.
3. If the token stops working, the Ledger asks for a new one and sends what was waiting with it.
   If a sync fails for any other reason, the status line says so and keeps saying so, across reloads, until a sync works.
4. Every open task is placed in exactly one of four places: due now, waiting, ahead, or no date yet. The Ledger shows the four counts and the total, and lists by name any task without a place.
5. The sheet is only ever replaced by a newer version of itself. When two devices change it at the same moment, the second one reads what the first wrote and adds its own change to that. A sheet the app cannot read is never written over.
6. Nothing is deleted. A dropped task stays in the sheet, marked `dropped`. Every version of the sheet is kept in the repository's history, so an older one can be brought back.

## Keeping in step with the sheet

The app syncs by itself. There is nothing to tap.

- **Sending.** A change is sent a moment after it is made. If that fails for a passing reason (no signal, GitHub busy, no answer within 25 seconds), the app tries again by itself after 5, 15 and 30 seconds and then once a minute until it works. A token GitHub rejects is not retried: the Ledger asks for a new one.
- **Putting the app away.** When the app is hidden or closed, anything still waiting is sent at that moment, without the usual short pause, and in a way the browser lets finish after the page is gone (`keepalive`).
- **Fetching.** While the app is open and in sight it asks GitHub for changes once a minute, and again whenever it comes back into sight, regains focus or the connection returns. A check that finds nothing new does not redraw the page.
- **The limit.** A web app cannot run while it is closed. A change made with no connection, with the app closed before the connection returns, waits in the outbox on that device and is sent the next time the app is opened there. Until then it is on that device only; the Ledger shows what is waiting.

## Where it is saved

The app needs a private repository named `lam-gi-data` and a fine-grained access token that can reach only that repository.

1. Create a private repository named `lam-gi-data`. It can be empty.
2. On the first screen follow "Create a token on GitHub". Give the token access to `lam-gi-data` only, with Contents set to read and write.
3. Paste the token and press Connect. Do this once on each device. The app refuses a public repository.

| File | What is in it |
|---|---|
| `tasks.csv` | One row for each task: open ones first, then what the app has learned about you, then finished ones. GitHub shows it as a table. |
| `finished-2026.csv` and so on | Tasks finished more than two weeks ago, moved out in batches so the sheet stays quick. |
| `settings.json` | Work hours, work days, the extra words that mean personal, and the burst and deep-work lengths. |
| `copied-from-todoist.json` | When the tasks were copied out of Todoist, and which ones, so none is copied twice. |

The files can be edited by hand on GitHub. A row typed in needs only a title; the app gives it an id. Dates like 12/31/2026 and times like 9am are understood, and words the app cannot use in a cell are moved to the notes of that task. Columns you add are kept. When a settings change is made on two devices, the later one wins. Tokens and keys are never written to the repository.

## Moving out of Todoist

Earlier versions kept the tasks in Todoist. A device that still has its Todoist key copies every open task over the first time it connects to the sheet, with notes, comments, steps, repeats and any change that was still waiting to be sent. After that it looks every ten minutes for tasks that were newly added to Todoist and copies those too, until you press "Stop checking Todoist" in the Ledger. A task you finish in Todoist is finished here too; any other edit made there to a task that was already copied does not come over. The app never writes to Todoist. A device without the key can copy from Ledger, then "Copy tasks from Todoist".

## How tasks are marked

A Claude session that adds or reviews tasks uses the same marks. See [docs/claude-protocol.md](docs/claude-protocol.md).

| Mark | Meaning |
|---|---|
| side `work` or `personal` | Which side the task belongs to. Without one the app guesses and shows a question mark. |
| label `waiting` | Waiting on someone. The due date is the day to check. |
| label `deep` or a length of 45 min or more | Deep work that needs a block. |
| label `claude` | A task done inside a Claude session. |
| label `dropped` | Decided against. Completed, kept in history. |
| label `thought` | An idea kept for later, not a task. The due date is the day to look at it again. |
| six scores from 0 to 100 | Where the task sits: how urgent, how much it matters, how much focus it takes, how ready it is to be done, home or work, and how much it weighs on the mind. They are in the sheet, not on the screen. See "Where a thought sits". |
| first step | The small act that begins it. The card on Now shows it in big letters. |
| bundle | The name that tasks which belong together share. |
| why | The reason shown under the task. |

## Run and test

```
npm start          # serves the app at http://localhost:8765
npm run test:all   # rule and data tests, then browser tests, against stand-ins for GitHub, the Claude API and Todoist
```

The browser tests need Playwright with Chromium. There is no build step: the files in this repository are the app. One of them is made elsewhere: `js/vendor/anthropic-sdk.js` is the official Anthropic SDK (`@anthropic-ai/sdk`, Apache-2.0) bundled into a single file, and `npm run vendor:claude` rebuilds it.

## Home: how a thought gets sorted

1. The words are saved to the list at once, as an ordinary task.
2. Claude reads them against every open task and everything it has learned about you, and works out: how many separate things there are; whether each is a task, a thought for later, or a change to something already on the list; where it sits on six scales, by comparing it with what is there; whether it takes several steps; the small act that begins it; which bundle it belongs to, if any; the day it should come up, given how full the days are; whether it repeats; and whether it is on the list already.
3. The app checks the answer, files it, and shows one line for each thing: where it went and why. "Change" puts it right. In there, "Undo the sorting" puts back what you typed.
4. When two readings would send it to clearly different places, a question pops up with two to four answers to tap. "You decide" files the best guess.

### Where a thought sits

Nothing goes into a box. Each thought is a point on six scales from 0 to 100, so fifty of them lie scattered, and no two pull quite alike.

- **Urgent** is a clock: every 10 points halves the time left. It runs by itself, so a task drifts closer as the days pass, and all the way when it has a deadline.
- **Impact** is how different a year from now would be.
- **Focus** says whether it needs a block of its own, **action** whether it is a task or still a thought, **work** which side it belongs to (what sits in the middle shows on both), and **weight** how much it nags.

With the point go two things about waiting. **Loss** is how much is lost if it is left too long, and **clock** is how that happens: at a cliff (fine until a moment, then gone), down a slope (a little worse each day), growing (better for waiting) or flat (no difference).

The order is called Tideline. What a task is worth and what waiting would cost pull it in; how hard it is to start holds it back, and there only its first step counts, not the size of the whole job. Something small does not win by being loud, but a quick thing that nags moves up a little, so it can be let go of. The top 3 on Now are the first three in that order. "Change" on a filed thought has two sliders, for how much it matters and how soon. A point you set yourself is what later thoughts are measured against. Tasks that came from elsewhere without a place get one in the background, with a first step and a bundle where they fit, up to 25 in one request. The Ledger says how many are still waiting for that, and why. The arithmetic is in `js/space.js`.

### The one thing

Home never shows a task by itself. There are three ways to ask for one:

- Type or say “What now?”, or ask the page its own question back: “Làm gì?”. At the end of a thought, “that’s all, what now?” saves the thought first. “That’s all” alone is answered with “It’s all kept.”
- Tap “Show me one step”, the line that appears under a thought once it is saved. While you write or talk it is gone, with everything else under the box. When it was there on 10 days in a row without a tap it stays away; Ledger has a switch for it.
- Swipe on Home, the other way than for the lists.

What comes up is the next step alone: no list, no count, not even the name of the task, which is one tap on the words away. **Làm gì?** at the top is the way to a new thought. **Smaller** asks Claude for a smaller way in, for today and on this device only; without Claude it says to do two minutes and stop. When the small bit is done, Smaller goes on from there the next time. **Done** finishes the step, and “All of it is done” in the message closes the task. **Done** and **Not now** lead back to the empty page, never to another task; the second Not now to the same step asks one question on the way, see below. The step never changes into another one while you look at it. Asked again, the page shows the same step until it is done or put aside. The page is hidden the moment the app is put away and is never what the app opens with. The rules are in `js/one.js`.

The second **Not now** to the same step, said on this page, asks once **What’s in the way?** The step is put aside the moment you say Not now, for 3 hours from then, whatever becomes of the question. Going back, putting the phone away for some minutes, a reload or another list changes nothing about that, shows no message and has no Undo. The question does not come again for that step. An answer does something more, on top:

- **It’s too big or unclear** makes the step smaller, as Smaller does, and keeps it on the page, so it does not rest after all. This answer has no Undo. If the step was rewritten on another device while the question was open, it is taken as no answer.
- **I am waiting on someone for this** sets the task to Waiting with a day to check. The app picks that day, so a day of your own is given up; Undo brings it back.
- **Drop it** takes the task off the list. For a task that repeats it reads **Skip this time**, and only this time is skipped.
- **It’s for another day** opens the days. A day you pick there is yours, like any day you tap. Closed without a day, it is “Just not now”.
- **Just not now**, Escape or a tap beside the question closes it. The message then has the Undo of that Not now.

Undo of Waiting, of a day or of a drop takes that answer back and not the Not now before it: the task is on the list again, and still rests. Undo of a Not now takes it back whole, so saying it again asks again.

The count is for the step as it is worded. A step that was rewritten, with “Change it”, by Tell Claude or on another device, starts at one again. A smaller one made of it for today is still the same step. A Not now on the card on Now counts for the step too, and the card never asks. So after one Not now there, the first one on this page is the second and asks. After two there, this page does not ask for that step until its count starts over. The count starts over when the step or a smaller bit of it is done, or when you move the task, set it to Waiting or drop it, from its row, its day sheet or this question. It is kept on this device and forgotten after three weeks without a Not now. After that, or once it has started over, the second Not now asks once more.

For one second after the question comes up, nothing in it takes a tap, and it shows no sign of that. The same goes for the rows of the day sheet it opens, but not for the calendar field there, which takes a day at once. A double tap is over within half a second, and the question comes up under the finger that said Not now. The two that change nothing, “It’s for another day” and “Just not now”, are the last two, which is where Not now was. On a screen where another answer would still lie on that spot the answers move up, and on one too low for all of them “Just not now” stays in sight while the others scroll. While the question is open, the page behind it takes no key and no tap, and the keyboard is in the question. When it closes onto the step, the keyboard is back on Not now.

The Ledger, under “The one thing”, says how often the question came up and how it was answered, once it has come up at all: too big or unclear, waiting on someone, dropped, skipped this time, for another day, just not now. Until an answer is given it counts as “just not now”. These are numbers only, kept on this device like the other counts there, and no other page shows them. An answer that is undone still counts. “Put aside” there counts every Not now on this page, also one that asked and was answered; “too big” and the Undo of a Not now take it out again.

Known limits of the question, as the last independent check left them:

- On a low screen some answers are out of sight until the question is scrolled: a phone held sideways, 320 by 480 with a task name of three lines, and anything lower. Upright from 360 by 560 up all five show.
- With letters set to 24 px or larger, “It’s too big or unclear” can lie where Not now was (seen on 375 by 667 at 32 px and on 280 by 500 at 24 px) and nothing moves it, and “Just not now” can be out of sight at first. Only the second of quiet protects there.
- The rows of the day sheet that “It’s for another day” opens are not moved. “I am waiting on someone for this” lies where “It’s for another day” was, and on 320 by 480 “Pick a day” does. Three taps on the spot of Not now, each more than a second apart, can so set Waiting. Undo is offered.
- A tap in the first second is dropped without a sign.

### The card

The card on Now shows the same thing, with the task it belongs to. It is the first in the order that can be done now. The rules are in `js/card.js`.

- It looks up to 7 days ahead, and further for something about to be lost. It never offers a task before a day you chose yourself, before its time, or ahead of a repeat. In simulations with made-up people, a card that waited for each day lost most of the benefit.
- **Done** finishes the task. When the step was only the start of something long, it asks whether all of it is done. If not, the step goes into the notes and you say what comes next, or let Claude find it.
- **Not now** puts that task aside for 3 hours on this device, or until it starts when it has a time sooner than that. Nothing about the task changes.
- **Not now** here counts for the step as well, but the card never asks **What’s in the way?** That question belongs to the page of the one step, above.
- After three quick ones in a row it offers one that needs focus, unless something is about to be lost. After two in a row from one bundle, something else has a turn.
- A tap on the big words changes them. Changing a step Claude wrote teaches it.

### Bundles

A bundle is a name that several tasks share. Two or more open tasks with the same name stand as one line, led by the first in the order, and one that is about to be lost is never tucked away behind it. Claude puts a new thought in a bundle when it clearly belongs to one. "Not part of" takes a task out for good.

### What it learns

Your answers and corrections become short lessons. They are kept in the sheet as rows of their own, so they reach every device, and they are read each time a thought is sorted. Ledger, then Settings, lists them; each can be forgotten, and you can add your own.

When you say something that is on the list already, you still have one task: your new words are added to its notes. Undo brings your thought back by itself.

A request to change something already on the list is never carried out from Home. It opens Tell Claude, where you approve it.

What you change by hand while Claude is still reading stands. A thought Claude cannot get through is left as typed after two tries, with a button to try again. With the app open in two windows, each sorts only what was put down in it.

It uses the same key as Tell Claude (below), at medium effort, and costs a few cents for each thought. The rules it follows are in `js/triage.js`. Talking keeps listening through pauses, until you tap again or go quiet, and then saves by itself.

## Tell Claude

The diamond button next to Add opens a sheet where you type or say a change: "move the dentist call to Friday", "I sent the budget", "add email Sarah the report tomorrow at 10, 30 minutes". Claude turns it into task changes, the app lists each one in plain words, and nothing happens until you press the button. Each change can be left out, and one Undo takes them all back. Words already typed in the Add box go straight to Claude. The `c` key opens the sheet, and so does the Tell Claude shortcut on the installed app's icon.

1. Create an API key in the [Claude Console](https://platform.claude.com/keys/api-keys). This is a separate account from a Claude subscription and is billed by use.
2. Tap the diamond, paste the key, and press Save. Do this once on each device.

How it works:

- The app calls the Claude API from the browser with the official SDK. The model is Claude Sonnet (`claude-sonnet-5-6`) at low effort. A request costs about a cent or two.
- Each request sends the open tasks (title, note, dates and marks) and your words to Anthropic. Task ids and tokens stay on the device. The API key is kept on the device only and is never written to the data repository.
- Claude can change a title, day, time, repeat rule, side, waiting, deep, length, deadline, note, first step, bundle, and how urgent it is and how much it matters, and can finish, drop or add a task. With each day it sets, Claude says whether you named that day. Only then is it kept as your own day, and never a day that has already passed. When it stops a task waiting after the day to check has passed, the task moves to today, and the plan shows that before you approve it. It cannot delete anything or move a task under another. A change the app cannot check against the real task is left out and says why.
- Approved changes go through the same outbox as every other change, so they survive a lost connection. Asking Claude needs a connection.
- Talking uses the browser's speech recognition, where the browser has it. In Chrome the speech is turned into text by Google's service. The keyboard's own microphone works everywhere.
- If a safety check declines a request, the API may answer from another Claude model (server-side fallback). It is on by default and switches itself off for a key that may not use it.

### Checking how Claude reads days

Under Tell Claude on the Ledger, once a key is saved on the device, "Check it with made-up sentences" opens `check.html`. One tap there sends 26 made-up sentences to Claude, 14 through Tell Claude and 12 through sorting a thought. Each request is built and sent by the app's own code (`createAssistant` in `js/assistant.js`), so its instructions, tools, model, effort and limits are the app's. The pace is the page's own: the first of each kind alone, then up to three at a time, where the app sorts one thought at a time. The app's own reading code then says for each sentence whether the day came out as your own. The page shows the count, only the sentences that came out differently or got no answer, what was sent and what that comes to, and a button that copies a plain report to paste to Claude.

- **Cost before the tap.** Nothing is sent until you tap, and each run costs real money on your Anthropic account: about $0.40 by estimate. That is the text of the 26 requests (about 101,000 tokens, counted as 3.5 characters a token) and a guess of 800 tokens for each answer, at the list price of Claude Sonnet in December 2026 ($2 for a million tokens in, $10 out). No real run has confirmed it yet. The guess is not a ceiling: every request allows up to 16,000 tokens for its answer.
- **The limit.** The run adds up what every answer reports as it arrives, also an answer that is thrown away and asked again. Once that passes $1.00 it sends nothing more and drops the requests on their way. At that moment at most three requests are under way: the one whose answer passed the limit, which is counted in full, and two more. One request can cost at most $0.172445: 16,000 tokens out at $10 a million ($0.16), and its own text, 4,978 tokens for the longest request by the same count, at $2.50 a million, the price for text Claude is asked to keep for reuse ($0.012445). So at most 3 x $0.172445 = $0.517335, shown as $0.52, can be charged past the limit, and a run in which every request gets an answer can come to $1.52.
- **What the limit cannot see.** A request that got no answer back (stopped, timed out or dropped) reports no tokens, and Anthropic may still charge for it. The page counts those and says so after the run. The run ends itself once six requests are without an answer, and that count takes in the requests still on their way, so fewer than six failures can end a run. Beside the three that can be under way when the limit is passed, at most five more can be open. If every one of them were charged the most a request can cost, that adds $0.86: $2.38 in all, the figure the page gives before the tap. One thing is outside these figures: if a safety check stops an answer part-way and another Claude model writes it again, Anthropic can charge for both.
- **After a run.** The page gives the requests sent, the tokens in the answers that arrived with their cost at list price, how many requests got no answer back, and whether an answer came from another model than the one asked for, in which case the cost shown may be off. The real charge is in the Anthropic Console.
- **When a run ends itself.** At once: no key, a key Anthropic refuses, a billing problem, a key without permission for the model, or no connection before the first answer. Otherwise a sentence that fails, or that Claude declines, counts as "no answer" and the run goes on, until three sentences have got no answer or six requests are without an answer, those on their way counted. Then it ends, says why in the page's own words, and sends nothing more. What Anthropic or the browser says about a failure is not shown and not copied.
- **Asking again.** A Tell Claude request is tried again by the bundled SDK as in the app: twice more after a busy service, a rate limit, a dropped connection or an answer that takes too long. For sorting, the app's sorter does its own retrying, in code that also holds your list. So the page mirrors that rule (`SORT_RETRY` in `js/check-run.js`, held to `js/triage.js` by a test): the same problems are tried again, a slow or unexplained failure gets two tries in all, and the waits are the sorter's first two, 3 and 15 seconds. Unlike the app, which keeps trying for as long as it takes, the page asks a sorting sentence three times at most. When Anthropic asks for a wait before a second try of a Tell Claude request, the page follows it up to 60 seconds and cuts a longer one to 60, where the app waits as long as it is told. For a sorting sentence the page waits 3 and 15 seconds whatever Anthropic asks. Every try counts in "Requests sent".
- **Privacy.** None of your tasks are sent, only the made-up list in `js/check-cases.js`. The page does not read your tasks and cannot talk to GitHub. The key stays on the device, goes to Anthropic and nowhere else, and is never in the copied report. The report holds the made-up sentences and what came out of each, Claude's own words where it answered with words (cut to 140 characters), the counts, the tokens and their cost, the models that answered, the app version and the date.
- Keep the page open while it runs. Leaving or reloading loses the run and what it cost.
- Three of the 26 are judgement calls: they are sent, listed in the copied report and not counted.
- It checks one thing, whose day it is. It is not a general test of Tell Claude.
- Known limits, as the last independent check left them:
  - A break in the connection of about a second can end a run, because the count of requests without an answer takes in those still on their way. The sentences answered until then are paid for and have to be asked again. Run it on a steady connection.
  - If real answers are much longer than the guess, over about 3,100 tokens each, every run stops at the limit and none can finish. The limit cannot be changed from the page. This is not known until the first real run.
  - A full run whose last answer passes $1.00 is headed “Stopped at the $1.00 limit” and says requests were dropped, though all 26 were answered.
  - A run that ended itself can show two counts of requests without an answer, one in the box and one in the cost line: they are taken at different moments.
  - When sorting requests never answer, the page can stand on one count for 10 minutes.
  - “Run it again” keeps saying “about $0.40”, whatever the last run cost.
  - On a 320 by 568 screen the Run button starts 181 px below the screen.

## Publishing

The live site is served by GitHub Pages from the `gh-pages` branch. After a change lands on `main`, publish it with:

```
git push origin main:gh-pages
```

## Fonts

JetBrains Mono for Home, titles and the clock, and Atkinson Hyperlegible Next for the lists. Both are under the SIL Open Font License (`fonts/JetBrainsMono-OFL.txt`).
