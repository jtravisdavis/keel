# Làm Gì

A task app that sorts itself (formerly Keel). Put down whatever is on your mind and it gets filed. One screen says what to do now, and a ledger proves that nothing on the list is lost.

Làm Gì is a static web app. It has no server of its own. Tasks, settings and what it has learned about you live in a private GitHub repository that you own, as a table you can open and read. The app reads and writes it from the browser with an access token that is stored on your device only. Sorting and Tell Claude, which are optional, send your open tasks to Anthropic with your own API key. This repository holds code only: no tasks, no names, no token.

## What it does

| Screen | What it is for |
|---|---|
| Home | A blank page that asks “Làm gì?”, which means “do what?”. Write what is on your mind, or tap the round button and say it; the button turns into Save once there are words. Claude works out what it is and files it. It opens empty every time: nothing that is due, asked or left open is on it. On a phone it is the page on the far left, and the others lie to its right in the order of the tab row: One step, Now, Waiting, Deep, Ahead, Ledger. A finger that moves left brings the next page, as in a photo album, and one that moves right the page before. So Home is one swipe from the one step, and a finger that moves right on Home springs back, because nothing lies there. One small arrow at the right edge of the screen, just above the keyboard, points left: the way the finger goes to pull the next page in from there. It is only a sign, not a button, and it is gone while you write or talk. The way to swipe is fixed: what an earlier version learned from the first swipes is not used any more. |
| The one thing | One step in big letters on an empty page. Its tab is called **One step**, the second in the row, right of Home. It comes only when you ask: see below. |
| Now | One card: the next thing to do, with its first step in big letters. “Show everything for today” shows the list in its place: the top 3, each with the reason it ranks there, deep work, and what else is due. |
| Waiting | Everything you are waiting on someone for: who, since when, and the day to check. The name comes from the title, or from passing the task to someone. |
| Deep | Work that needs a block of time. Block it and add it to your calendar. |
| Ahead | Tasks with a future date, and thoughts kept for later. They come back on their day, though the card on Now may offer a task up to a week sooner. |
| Ledger | The count of every open task and where each one is shown, what is in the saved sheet, and the settings. |

Other parts:

- **Work, Personal, Both.** The page follows your work hours and changes colour so you know which side you are on. A manual switch holds until the next change of hours.
- **A task in a list.** A tap on its words, or on the small arrow beside them, opens its options, and another tap closes them. That tap never finishes the task. **Done** is the first of the options, before the days, and its message has Undo. The first row on Now has Done in the row itself, so its options do not have it again. Inside an opened task the small circles are its steps, and a tap on one ticks that step.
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
| `inbox/` | Thoughts from the brain dump page that the app has not taken in yet, one small file each. Usually empty or not there. |

The files can be edited by hand on GitHub. A row typed in needs only a title; the app gives it an id. Dates like 12/31/2026 and times like 9am are understood, and words the app cannot use in a cell are moved to the notes of that task. Columns you add are kept. When a settings change is made on two devices, the later one wins. Tokens and keys are never written to the repository.

## The brain dump page

`dump/` is a second app at its own address (`/keel/dump/`) with an icon of its own, for a phone that should only put thoughts in. It is Home and nothing else: a blank page, one button that listens or saves, and one line that says whether the thought is safe. There is no list, no arrow, no other page and no link to the app.

**Set up a phone.** Open the address in Safari, tap ••• and Share (on an older iPhone, Share at the bottom), then Add to Home Screen, and open it from the new icon. Follow "Create a token on GitHub", give it access to `lam-gi-data` only, and paste it. An icon on the Home Screen has a memory of its own, so a token pasted in Safari does not count there.

**What happens to a thought.** It is kept on the phone first. Then it goes to the folder `inbox/` of `lam-gi-data` as one small file (commit `dump: 1 thought`), and leaves the phone once GitHub has it. Without a connection it waits on the phone and goes out when the page is open and online. The app, on any device where it is open and in sight, looks in that folder at every sync, once a minute. It puts the thought on the list, takes the file away (commit `dump: taken in`) and sorts it with Claude like any other. A day like "tomorrow" counts from the day it was written. Cut off halfway, the next sync finishes the job, and two devices that do it at once still make one task. Home never speaks of a thought from the phone; if Claude has a question about one, it waits on Now. If thoughts cannot be brought in, the Ledger says so.

**What the phone can reach.** The page never asks for the list, the settings or the inbox, never shows or stores any of it, and holds no Claude key. Its own rules let it talk to GitHub and to nothing else. But GitHub has no kind of token that can only add files: whoever gets the token out of the phone can read and change everything in `lam-gi-data`. So give the phone a token of its own. To cut it off, delete that token on GitHub under Settings, Developer settings, Personal access tokens, Fine-grained tokens. The other devices keep working, and thoughts still waiting on the phone stay there until it gets a new one.

**Known limits.**

- Thoughts are not on the list until the app has been open somewhere.
- Voice in web apps on an iPhone depends on the iOS version, and in some it starts and hears nothing. The page then says so after 10 seconds. The microphone on the keyboard is not affected by this.
- Half a thought that was not saved is still in the box the next time the page is opened, so that it is not lost.
- `dump/` uses `css/app.css`, `js/inbox.js` and `js/github.js` of the app. A change to one of them, or to a file of the page, needs a new `VERSION` in `dump/sw.js`; a test says which.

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

Home never shows a task by itself. There are four ways to ask for one:

- Type or say “What now?”, or ask the page its own question back: “Làm gì?”. At the end of a thought, “that’s all, what now?” saves the thought first. “That’s all” alone is answered with “It’s all kept.”
- Tap “Show me one step”, the line that appears under a thought once it is saved. While you write or talk it is gone, with everything else under the box. When it was there on 10 days in a row without a tap it stays away; Ledger has a switch for it.
- Swipe to it from Home: it is the page right of Home, so on Home the finger moves left.
- Tap **One step** in the tab row under the lists. That counts as the swipe from Home does.

A finger that moves right on Now also shows the page of the one step, because it lies on the way back to Home. That is passing through, not asking: the Ledger line “Asked for N times” does not count it.

The tab row has seven tabs, in the order of the pages: Home, One step, Now, Waiting, Deep, Ahead, Ledger. It is under every list and under the page of the one step, where **One step** is marked and the row shows no counts. Home has no row, and neither have the five minutes with a clock. While that clock is on the page a swipe turns no page, in either direction: the page springs back, and the clock is only left by its own buttons. On a screen of 320 px “One step” stands on two lines so that all seven fit with letters as large as before, each tab is at least 44 px wide and high, and the open page is marked in semi-bold instead of bold on screens narrower than 360 px, because that is what makes them fit. With very large letters the words in the row, and the counts on Waiting and Deep, stop growing at the size that still fits the width. With a keyboard, Enter or Space on a tab leaves the keyboard on that tab in the new row. A screen reader hears **Done** in a task's options as “Done” and the name of the task. On the lists and on the page of the one step a swipe that begins within 20 px of the edge of the screen is left to the phone, which uses it for its own way back.

What comes up is the next step alone: no list, no count, not even the name of the task, which is one tap on the words away. **Làm gì?** at the top is the way to a new thought. Under the step there can be one button that opens the place where the step is done, and **Claude, do this**; both are described below. The row under that is **Done**, **Not now** and **I’m stuck**. **Done** finishes the step, and “All of it is done” in the message closes the task. **Not now** puts the step aside for 3 hours. **I’m stuck** brings up **Get it moving**, see below, and changes nothing by itself. **Done** and **Not now** lead back to the empty page, never to another task; the second Not now to the same step brings up Get it moving on the way. The step never changes into another one while you look at it. Asked again, the page shows the same step until it is done or put aside. The page is hidden the moment the app is put away and is never what the app opens with. The rules are in `js/one.js`.

#### The place where the step is done

When the words of the step make it plain, one button under the step opens the place where it is done. The rules are plain ones in `js/move.js`: Claude is not asked and no address is made up. They lean towards no button, because a missing one costs less than a wrong one, but they go by words and can still be wrong: see the known limits. They are tried in this order, and there is one button at most:

1. A web address in the step: **Open the link**, in a new tab.
2. A step that says to call, and a phone number: **Call**. It says so with call, phone or dial (also calling, phoning, dialing) where something to do begins: at the start of the step, after a comma, a colon or the end of a sentence, or after and, then, please, now, first, just, also, today, tomorrow, remember to, need to, have to, want to, try to or time to; or with “make”, “place” or “return” a call, or “give” someone a call. “The call”, “call notes”, “call it”, “call off”, “call for”, “dial down” and “Ask the sitter to call” do not count. The number can stand in the step. If it does not, the title of the task is read and then its notes, but only when neither has a web address: then the link comes first, see 5. “Join the call” dials only a number that stands in the step, and none when the step names Zoom, Teams, Meet, Webex or Skype.
3. A step with a mail to write: **Open Mail**. That is email or e-mail (also emailing) where something to do begins, as above, or write, send, draft, start, type, finish, compose, reply to, respond to, answer or new and then an email. A step that begins with read, re-read, find, delete, check, look, search, sort, archive, clear, review, print, remove or unsubscribe has no such button, and neither has an email address, list, account, template, signature, password, setting, filter, folder, inbox, thread, notification or newsletter. It opens a new mail with the title of the task as its subject. A mail address goes in as the one it is for only when it is the one address in the step and stands right behind the word email, behind one name (“Email the caterer office@example.com”) or behind “to”. Otherwise nobody is filled in. There is no text. The word mail alone does not count.
4. A step that begins with text, message, sms or imessage, or that has “send a text”, “send the message”, “send sms” or “send a text message” in it: **Text**. It opens the messages app, with a phone number under the same rule as the mail address, and nothing else.
5. Otherwise a web address in the title of the task, and after that in its notes: **Open the link**.

A phone number is 9 to 12 digits, or up to 15 when it begins with + or 00, with spaces, dots, dashes or brackets between them or none. In a step that says to call or to text, two groups of four digits are one too. A 0 in brackets behind the country code is left out. The rules leave these out: a date, an amount (written like 250.000.000, ending in six zeros, after a word such as pay, about or total, or with a currency behind it), what follows words such as ID, PIN, code, order, invoice, account, booking, parcel, ending or meeting, and digits inside a longer word, a web address, a time or a sum of money. In the title and the notes, nine digits that could be an amount count only after a word such as phone, mobile, number or contact, or with a 0 in front.

Any other step has no such button. The words that count are the ones on the screen, so a smaller step made for today is read in place of the step it was made of. Which mail, phone or messages app opens is up to the phone. The task does not change. Back in the app within two minutes the step is still there; after that the app opens empty, as it always does, and “What now?” brings the same step back.

#### Get it moving

**I’m stuck** brings up **Get it moving**, and so does the second **Not now** to the same step. They differ in one thing:

- After **I’m stuck** nothing has changed. Escape, Back or a tap beside the sheet closes it and the step is still on the page.
- The second **Not now** puts the step aside the moment it is said, for 3 hours from then, whatever becomes of the sheet. Going back, putting the phone away for some minutes, a reload or another list changes nothing about that, shows no message and has no Undo. Escape or a tap beside the sheet closes it, and the message then has the Undo of that Not now. After that the sheet does not come by itself for that step again; I’m stuck always brings it.

Its rows:

- **Claude, do this**, when its switch is on, nothing about Claude stands on the task already and Claude has no step of it. See “Claude, do this” below.
- **Pass it to someone**, but not while Claude has the same work. See “Pass it to someone” below.
- **Make it smaller** asks Claude for a smaller way in, for today and on this device only; without a Claude key it says to do two minutes and stop. When the small bit is done, it goes on from there the next time. A step can be made smaller twice before something of it is done, and not again after the two minutes; then the row is not there. It has no Undo.
- **More ways** and **Not today** lead on to the two sheets below.

A row that gets the step moving (Claude, smaller, the 5 minutes, talking it through, something first) takes the Not now back that brought the sheet up: the step does not rest after all. The calendar does not. Passing it to someone does only when one step of a bigger task was passed on, because the rest of that task can go on. If the step was rewritten or finished on another device while a sheet was open, a tap on such a row is taken as no choice. When it was finished there, a line says so, also while the 5 minutes run. Words that were typed or said in a box are then not used for another step, and a line says that too.

**More ways** has:

- **Start with me, 5 minutes.** The page shows the step, the time left and **Stop**, and nothing else. The time is counted from the moment it began, so it runs on while the phone is put away, and the page says so when you look again. Where the phone allows it, the screen stays on while the page is in view. At the end it says “Five minutes are up.” with **Keep going**, which leads back to the step, and **Stop here**, which leads to the empty page. Nothing about the task changes, whichever you tap and whenever you leave. A reload ends it.
- **Talk it through**, only when a Claude key is on this device. Type or say what is in the way, up to 1,500 letters. The app’s own Claude gets that with the step, the title of the task, its notes and what was done of it today, in one request with the model and effort Make it smaller uses, and gives back one first step. It is shown like a smaller step: for today, on this device, and counted as one of the two times. When Claude answers and has no first step, a line says that. When Claude could not be reached (no connection, a key that is refused, too much going on there, or no answer within 20 seconds), a line says that. Both times the step is as it was, and what you said is in the box again when you open it for the same step, until a first step has come of it, you say something about another step, or the app is closed or loaded again. It is kept nowhere else. The row says that it uses your Claude key.
- **Something comes first.** Type or say what has to happen first. It becomes a step of the same task, on the same side (work or personal), in front of the one on the page, and the page shows it. The step it stands in front of is as it was. In a task that repeats it stays a step of that task, so it comes back with it every time, until you drop it or take it out with Undo. Undo takes the new step out again, dropped and kept in the history as that, and the page shows the step behind it.
- **Put it on my calendar** opens a new event in Google Calendar in a new tab, filled in: the step as its title, the title of the task in the details, and 30 minutes from the next half hour. It is a link and nothing more. The app sends nothing, there is no event until you save it there, and the task does not change.

**Not today** has the four answers the question “What’s in the way?” had before:

- **I am waiting on someone for this** sets the task to Waiting with a day to check. The app picks that day, so a day of your own is given up; Undo brings it back.
- **Drop it. I will not do this.** takes the task off the list. For a task that repeats it reads **Skip this time**, and only this time is skipped.
- **It’s for another day** opens “Which day?” with the days and nothing else. A day you pick there is yours, like any day you tap. Closed without a day, nothing more happens.
- **Just not now.** After a Not now the step rests already, and this only closes the sheet; the message has the Undo of that Not now. After I’m stuck this is the Not now: the step is put aside for 3 hours, with the same message and Undo.

Undo of Waiting, of a day or of a drop takes that answer back and not a Not now before it: the task is on the list again, and still rests if it did.

The count of Not now is for the step as it is worded. A step that was rewritten, with “Change it”, by Tell Claude or on another device, starts at one again. A smaller one made of it for today is still the same step. A Not now on the card on Now counts for the step too, and the card never brings the sheet up. So after one Not now there, the first one on this page is the second and brings it up. After two there, this page does not bring it up for that step until its count starts over. The count starts over when the step or a smaller bit of it is done, or when you move the task, set it to Waiting or drop it, from its row, its day sheet or Not today. It is kept on this device and forgotten after three weeks without a Not now.

For one second after any of these sheets comes up, nothing in it takes a tap, and it shows no sign of that. The same goes for the rows of the day sheet, but not for the calendar field there, which takes a day at once. A double tap is over within half a second, and every sheet comes up under the finger that tapped. What then lies where the tapped button was only leads on or closes. Rows that change something, and the microphone button, are kept off that spot: where one would lie there the rows move up, and on a wide and low screen, where the sheet cannot go higher, they are scrolled up inside it. On a phone held sideways the rows of all these sheets stand closer together.

Other taps change the page too: one that closes a sheet, by a row or beside it, Stop and Keep going, Take it back, Claude, do this, or a box that is sent. There the spot counts. For one second after a tap on this page, in a sheet over it, or on Send on the empty page, another tap within 40 pixels of it does nothing when something else than what was tapped lies there now, links included. It is measured from where the finger came down, because a phone moves a tap onto the button next to it. A tap anywhere else counts at once, so does the same button again, and a key is never taken for a tap. In the lists the same holds after a tap on the words of a task or the arrow beside them, on Done in its options or in the first row on Now, on “Claude, do this”, “Pass it to someone”, “Take it back from Claude”, Change and Remove next to a person, a row in “Who takes it?” or beside it, and the Undo or “Take it back” in their messages: a row can go from the list with that tap, and the next one comes up under the finger. Done in the options takes a tap of its own: for that second it does nothing close to where any other button was tapped. When the last step of a task is ticked, for example, its line goes and Done of the whole task comes up in its place. Such a second tap does not put the cursor into a box either, so no keyboard comes up. Apart from that, this page and the empty page take no tap for 400 milliseconds after they come up, but not after Stop, where only the spot counts.

While a sheet is open, the page behind it takes no key and no tap, and the keyboard is in the sheet. When it closes onto the step, the keyboard is back on the button that opened it.

#### Claude, do this

This hands a task to a Claude session that works on it by itself and then waits for your OK. The app’s part is small, and it is all the app does:

- The Ledger has the switch **Claude picks up what I hand over**. It is kept on this device and is off until you turn it on. Only with it on is there a button **Claude, do this**. It is under the step, in Get it moving, on the first card on Now, and in the options of a task in the lists, in all of them and in the search. The switch only shows the button. Whether anything picks the task up depends on a pickup that runs each hour in your Claude account, which is set up apart from this app.
- A tap writes `asked` into the column “Claude” of that task in the sheet, and saves. From the page of the step it leads back to the empty page, as Done and Not now do. In the lists and on the card you stay where you are: the row stays in its list with “Claude has this”, and the card shows the next one. The message says “Handed to Claude.” and has **Take it back**, which also brings the card back. The app calls no one and starts no session.
- It is there for every kind of task: for today or a later day, without a day, waiting, a thought, deep work, one that repeats, one with steps, and one step inside a task, which is found by the search. It is not there when something stands in the cell already, or when the Id was typed into the sheet by hand in a form the pickup does not take: longer than 80 signs, or with a space, a comma or another sign than letters, digits, `_`, `.`, `:` and `-`.
- What is handed over is the task, with all its steps, and from the options of a step only that step. While Claude has the step its task goes by, that task is not offered as the one thing either, and the page of the step speaks of that step: its plan, and taking it back.
- The same work is not offered twice. While Claude has a step (`asked` or `has`), whichever step it is and however deep inside, the task around it has neither “Claude, do this” nor “Pass it to someone”, in the lists, in the search, on the card and in Get it moving. While Claude has a task, none of its steps has them. The other steps of the task are other work and keep them. With a plan, or when a step waits on a person, nothing is held back.
- The pickup reads the sheet and writes how far it is into the same cell: `has` when it has taken the task, `plan` when it has a plan and waits for your OK, `done` when its part is done. With `has` or `plan` it writes the address of its session into “Claude link”. The app never writes these three words or a link.
- With `asked` or `has` the task is not offered as the one thing or on the card, and its row in the lists says “Claude has this”, also on a device where the switch is off. With `plan` it can come up again: the page says “Claude has a plan”, and **Open the plan** stands where “Claude, do this” was and opens the session in a new tab. Only an address that begins with `https://claude.ai/` is ever made a link. With `done` it says “Claude did its part”.
- An `asked` that nothing has touched for 24 hours is offered again and says “Claude has not picked this up”.
- **Take it back** is in the options of the row in the lists, as “Take it back from Claude”, whenever one of the two cells has something in it. On the page of the step it stands next to the words about Claude, but not next to **Open the plan**: there is one thing in that place. It is not there either when the cell has a word the app does not know, or only a link. It empties both cells and changes nothing else. For `asked` it happens at once and has an Undo. For the rest it asks first and has no Undo, because the app never writes what a session wrote. What Claude wrote in its own session stays there.
- Two devices, or a device and a session, can write at the same time. Then the list decides when it is saved, and the message is put right: “Claude had this already.” when the task was with a session before the tap arrived, and “Claude had started on this. It was not taken back.” when a session has written there since `asked` was taken back here. What that session wrote stays. No line says so when “Take it back” is tapped in the message “Handed to Claude.” after a session has taken the task, or when it is taken back offline and a plan arrives meanwhile: then only the words by the step and in the lists show who has it.
- **Done** and **Drop** empty both cells, and so does finishing a task that repeats. Their Undo puts `asked` back when that was there, and nothing else.
- A word in the cell that the app does not know is kept as it is. Such a task has no words about Claude and no button to hand it over; its row in the lists can still take it back.

“Claude” and “Claude link” are the last two columns of `tasks.csv`. This version writes both on every save, also while every cell in them is empty. A sheet that does not have them yet is read as it is, and the first save adds them. A device that still runs a version before this one keeps a column it does not know only while some row has something in it. So when such a device saves: with nothing handed over, both columns go and come back with the next save from this version; with a task at `asked` and no link anywhere, “Claude” stays and the empty “Claude link” goes until this version saves again; with a link in some row, both stay as they are. Such a device also leaves the two cells as they are when it finishes or drops a task. Updating the app on every device ends this.

#### Pass it to someone

This opens a message to somebody with the task in it, and the task then waits on them. It is in Get it moving and in the options of a task in the lists, and needs no switch and no Claude. **You send the message yourself, in your own app. Làm Gì sends nothing.**

- **Who takes it?** shows the people you have passed things to on this device, the one used last first, four at most. **Someone else** shows the others, and behind them is **Someone new**. With nobody saved yet it is the form at once. The line under the heading shows the words that go into the message.
- The form asks for a name, how you reach them (**Text**, **WhatsApp** or **Email**) and the number or address. Both boxes have a microphone. A number can be written with spaces, dots, dashes, brackets, `+` or `00`, and has 7 to 12 digits, or up to 15 with the country code in front. With a slash in it the form says “Write one number only.” A 0 behind the country code is left out where it is only for calls inside the country: when it stands in brackets by itself, and without that behind 44, 49, 33, 31, 61, 62, 63, 60, 64, 66, 81, 82 and 84. Behind 39 it always stays, because there it belongs to the number. Behind any other code a 0 without brackets stays as it was written. The buttons Call and Text under a step follow the same rule. WhatsApp needs the country code in front. When something is missing or wrong, a line says what, and nothing is opened, kept or changed. A name with more than four digits, an @ or a web address in it is turned down, because the name goes into the notes and a number is not meant to.
- Choosing a person, or **Open the message** in the form, follows a plain link: `sms:` for a text, `mailto:` for a mail, and `https://wa.me/` in a new tab for WhatsApp. The message holds the words under the heading of the sheet and nothing else: no greeting, no sentence the app made up, not the notes. A mail has them as its subject, and nothing written in it. A link that is written as `[words](address)` goes out as its words, without the address.
- **One step of a bigger task.** When the page shows such a step, or it is opened in the lists, only that step is passed on: its words go into the message, it waits, and the rest of the task goes on. The title of the task it is part of goes out nowhere. The small first step Claude found for a task (“Open the folder”) is not passed on. It is a way in for you; what goes out is the title.
- With the same tap the task goes to Waiting, exactly as with “I am waiting on someone for this”: the label, a day to check in three days, and a day of your own given up. One line is added at the end of its notes: `Passed to Ms X on 2026-12-27`. Waiting, Now and the search show that name for as long as the task waits. Title and notes stay as they are otherwise.
- When a task is set to Waiting later without a name, in any way, and its notes still say who had it before, a line `Waiting on someone since 2026-12-27` is added, so that the old name does not stand for it again. The last of these lines counts. When the same line stands further up already, the new one ends with the time. Nothing is guessed from these lines: a name in them does not put a task on the work or the personal side, opens no place, and is not taken for something you have said about the task already.
- The message says “Passed to Ms X.” with **Undo**. Undo takes the label, the day and the line in the notes back, and leaves alone what was changed since. It cannot call back a message you have sent. When you leave the app within a minute, as you do for the message, it is said once more when you are back within 20 minutes.
- If the task was finished, rewritten or handed to Claude on another device while the sheet was open, no message opens and a line says so. On the page of the step that goes for the title as well as for the step. The sheet shows the words it was opened with, and no others are ever sent. Somebody new you have typed in is kept all the same.

The people are kept **on this device only**, under one key of its storage (`keel.people`). A number or an address is in no file, no setting that travels, and no request to GitHub or Claude: it only goes into the link to the message. The name goes into the notes of the task, and so to wherever notes go: the sheet, Tell Claude, a Claude session. Another device shows who a task waits on, but does not know how to reach them. The same number, reached the same way, is the same person: writing it again with another name changes the name. The Ledger lists the people, each with **Change** and **Remove**, and Remove has an Undo; the names in notes stay. Disconnecting the device keeps the people. Removing the app’s data, or the app from the phone, removes them. The rules are in `js/people.js`, and the lines in the notes in `js/core.js`.

#### What is counted, and known limits

The Ledger, under “The one thing”, says how often Get it moving came up on this device and what was chosen: handed to Claude, passed to someone, made smaller, started with 5 minutes, talked through, something put first, put on the calendar, waiting on someone, dropped, skipped this time, for another day, just not now, closed without choosing. A second line says how often a task was handed to Claude from this device, wherever the button was, and how many were taken back. Passing it on from the lists is not counted: there Get it moving had not come up. These are numbers only, kept on this device like the other counts there, and no other page shows them. Nothing of any of this is on Home. What a device counted for “What’s in the way?” before reads on in these words. Until something is chosen, a sheet counts as “just not now” after a Not now and as “closed without choosing” after I’m stuck. A choice that is undone still counts. “Put aside” there counts every Not now on this page; a row that gets the step moving and the Undo of a Not now take it out again.

Known limits of all this:

- None of it has been tried on a phone. It was tested in a desktop browser at phone sizes, with a stand-in for Claude. Not known from a phone: which app Open Mail, Call and Text open and whether the subject arrives, whether the calendar link opens the Google Calendar app or its web page, whether the screen stays on for the 5 minutes, whether a text, WhatsApp or a mail opens with the words of the task filled in, and whether “Passed to Ms X.” is there when you are back: a phone that has thrown the app out of its memory meanwhile starts it anew, without that message. The task waits either way, and “Stop waiting” is in its options.
- “Claude, do this” needs the pickup. Without it a handed task says “Claude has this” for a day and is not offered, then comes back as not picked up. The pickup’s own tests pass with the app’s files; a real session was never run from start to end.
- A pickup session that stops after taking a task leaves `has` in the cell. The task is then not offered until you take it back in the lists.
- A device on a version before this one can take the “Claude link” column out of the sheet, as said above. Until this version saves again, a pickup that needs both columns finds one missing.
- The app cannot know whether a message was sent. The task waits from the tap on, also when you close the message without sending it. Undo, or “Stop waiting”, takes it back.
- A number that has the right form but is wrong, or belongs to somebody else, is not noticed. The message shows who it goes to before you send it.
- When a task is passed on or set to Waiting on a device that is offline, a label that was set on it on another device in that time is lost when this one is back, also after Undo. The day, the line in the notes and everything else are put together as usual.
- The phone’s Back does not close a sheet that lies over a list. Escape, or a tap beside the sheet, does.
- A change of the note by Tell Claude replaces the whole note, and the line that says who has the task can go with it. So can a change in the sheet itself. The task then waits without a name.
- A version before this one shows no name for a passed task, but keeps the line in the notes. Set to Waiting again there, the task shows the name from before once this version reads it.
- The words that open a place are English ones. A step in another language gets a button only for a web address.
- With a call word in the step, a long number that is not a phone number can still be taken for one when nothing around it says what it is.
- Steps that are worded in another way than the rules know have no button for mail, a call or a text.
- The 5 minutes make no sound and send no notice at the end. A reload ends them.
- Taking back `has`, `plan` or `done` has no Undo, and the Undo of Done or Drop does not bring those words or the link back.
- On a small screen (320 by 568 with a step of three lines, or 240 wide) and on a phone held sideways, a message that is still up can lie over the buttons under the step for a few seconds.
- On a low screen, a phone held sideways or a wide and low window, the rows of a sheet are scrolled up when it opens, and its heading can be out of sight until it is scrolled back.
- With letters at one and a half times or twice their size the page of the step scrolls as a whole, with its bottom buttons, and nothing on it is cut off. The lower buttons can begin below the edge, and a message that is up can cover one for a few seconds. The sheets were not measured at those sizes: a row that changes something can lie where the tapped button was, and only the second of quiet protects there.
- The rows of the day sheet that “It’s for another day” opens are not moved off the spot of the tap.
- A tap in the first second is dropped without a sign.

### The card

The card on Now shows the same thing, with the task it belongs to. It is the first in the order that can be done now. The rules are in `js/card.js`.

- It looks up to 7 days ahead, and further for something about to be lost. It never offers a task before a day you chose yourself, before its time, or ahead of a repeat. In simulations with made-up people, a card that waited for each day lost most of the benefit.
- **Done** finishes the task. When the step was only the start of something long, it asks whether all of it is done. If not, the step goes into the notes and you say what comes next, or let Claude find it.
- **Not now** puts that task aside for 3 hours on this device, or until it starts when it has a time sooner than that. Nothing about the task changes.
- **Claude, do this** is there when its switch in the Ledger is on, see above. The card then shows the next one.
- **Not now** here counts for the step as well, but the card never brings up **Get it moving**. That belongs to the page of the one step, above.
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
