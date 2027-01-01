# Iterations

English | [简体中文](zh-CN/iterations.md)

An iteration keeps improving one project, one job after another, without you starting each one.
You say where it should go and take the finished work. Three agents share the rest:

| | |
|---|---|
| **Main agent** | picks the jobs most worth doing and writes them up, keeps a few sentences on what it found out, and talks with you, each in a conversation of its own. It changes nothing in the project |
| **Worker** | does the job and commits it, starting from a clean conversation each time |
| **Reviewer** | tries the result like a user would and leaves proof: a recording, screenshots, command output. It starts clean too, and is not shown what the worker says about its own work |

The gateway runs the loop. It wakes each agent when its part is due, begins each job in a clean
conversation, makes sure nothing skips the check, merges, and keeps the records. It never judges the
work itself.

It is in the [web UI](web-ui.md) only. There are two kinds, and you choose when you set one up:

- **Code project**: a git project with at least one commit. Each job is done in a copy of it, checked, and merged. Most of this
  page is about these.
- **In the directory**: anything else, a book or a pile of notes, or work that ends up somewhere else altogether. The gateway
  hands out one job after another and leaves it to the agent how to do it. See [below](#jobs-of-any-kind).

Either is on the gateway's machine or on a [host](remote-hosts.md) where your agents run.

## Starting one

**Iterations** on the right activity bar opens the list, and **New iteration** (the **+** in its head) the
form. The directory is all it needs: choose it and press **Create**. What follows is about a code project.

- **Project directory**: any directory in the repository. Click through the folders as in a new topic
  and press **Select** beside the one you mean, or type or paste a path. Where your agents run on
  several machines, the machine is chosen above it. Neither can be changed later. When other iterations work on
  that project already the form names them: see [several on one project](#several-iterations-on-one-project).
- **Direction**: one page on what the project is for, what "better" means here and in what order,
  what to leave alone, and what to ask about first. The reviewer is shown it too, so it is also the place
  to say how the project is started, if its own documents do not. Leave it empty and the main agent drafts
  it.

Under these two is a row for each setting, the same as on the [settings page](#the-settings-page), where you can change
them at any time. They have their defaults; tap a row to change one. Nothing is sent before you press **Create**, and
when that fails it says why and all you set is still there. **Cancel** closes the form, and asks first once you have filled
something in, as closing its tab does.

- **Main agent**, **Worker** and **Reviewer**: each follows the default, and its row says which agent that is. Tap
  it to choose one here, with its model and thinking effort. All three have to be on the project's machine, because they
  work in directories there; where the default is on another, the row says **Choose one**, and it cannot be created
  before you do. Changing the machine puts all three back to the default. A reviewer from another
  vendor than the worker finds more; for a project with a web page it also needs a browser it can drive
  on that machine, such as `playwright-cli`. An agent whose [permission
  level](agents.md#permission-levels) asks you first works too, but waits all night for an answer,
  unless the agent is set to allow everything on its own side.
- **Looking for jobs** and **Working hours**: see [when it works](#when-it-works). Unless you change them it looks
  whenever hardly any job is left, around the clock.
- **At a time**: one job, or [several](#several-jobs-at-a-time).
- **What is checked**: every job, all but the simple ones, or [none](#jobs-that-are-not-checked). With none, no reviewer has
  to be there, and you can start without one.
- **Automatic merge**: documents (the default), documents and [what you
  list](#code-that-goes-in-by-itself), or nothing.
- **Allowed changes**: the whole project, or the files and directories its jobs may change, one a line. See
  [below](#keeping-one-to-some-directories).
- **Standing rules**: what holds for all jobs, in your words. The first part goes to the worker with every job, the second to
  the reviewer with every check, so that nobody has to repeat it. Up to 4,000 characters each.
- **Install dependencies**: the command that does. It runs about three times for each job:
  for the worker, for the reviewer, and before the project's checks. Each time the copy is emptied first, so
  that nothing an earlier job left there counts for this one. Left empty, the project's own `node_modules` is
  copied each time. The copies are git working trees, in which `.git` is a file: a command that puts something
  in `.git/hooks` has to ask for the place with `git rev-parse --git-path hooks`.
- **Checks before the merge**: the project's own, such as types, lint and tests, one command a line. They run
  before anything goes in. The reviewer leaves them to the gateway, so with none entered here nobody runs
  them. A command an agent suggests, here and for the dependencies, counts [once
  you tap its card](#having-an-agent-change-it).
- **Command once work is in**: none by default. It runs when what you accepted yourself is in, a deployment
  for one. See [below](#a-command-once-work-is-in).
- **Name**: the directory's unless you give it one, with a number where another iteration has that already.
- **Daily summary**: at what time it comes.
- **Stop when quota is down to**: 30% unless you change it, and 0 never stops.
- **Daily token budget**: off (unlimited) by default. Counts reported tokens across all turns of the iteration per calendar day in the gateway's schedule timezone (resetting at 00:00). Leave blank for unlimited (`0` is not allowed). Under `delegation.confirm: true` or `'first'`, only you can set, raise, or clear it on the web UI page; under `delegation.confirm: false`, eligible agents can also set or clear it with `iterate set --daily-tokens <n>|none`. Once today's reported usage reaches the budget, no new picking, queued jobs, scheduled items, or routines start until midnight; in-flight jobs finish normally (extra tokens are tracked separately), and accepting waiting jobs, handling blocked items, and main-topic chat remain available. Sending a waiting job back saves your feedback and waits for budget before starting rework.

**Create** opens the main topic and shows the **Direction**. If you left it empty, the main agent reads
the project now and the draft appears there. In its topic it also lists the commands the project checks
itself with; copy the ones you want into **Settings**. Read the direction, change what is off, and press
**Start**: no job is picked before that. You can also say in the main topic what is wrong with the draft,
and it hands the page in again. If no draft comes, the main topic says why; write the page yourself, or
send `/clear` there to have it tried again.

**Start is your yes to these three agents.** They then start their turns without a card for each job.
Changing direction, answering asks, clearing the main topic, ending, and deleting remain on the web UI;
taking or sending back work, scheduling jobs, routines, and per-job check toggles also stay on the web UI
under `delegation.confirm: true` or `'first'`, and become available via CLI under `delegation.confirm: false`.
Setting one up, changing it and starting it you can leave to an agent, [when you ask it to](#having-an-agent-change-it).
Sub-agents one of the three proposes wait for your tap on
[the card](sub-agents.md) when `delegation.confirm` is `on` or `first`, and so does a message to
another conversation; when `delegation.confirm` is `off`, they run at once and post a record. The other way, only the main agent hears another agent, in the main topic
([asking for a job from anywhere](#asking-for-a-job-from-anywhere)). No other agent, plugin or scheduled task can write to
the other two or where jobs are picked, and no plugin or scheduled task into the main topic either, not even a task you set up yourself. What a task of yours finds can go on
[the list](#the-list) instead, where it is handed to whoever picks jobs as something to read, not as instructions.

### Duplicating an iteration as a draft

From an iteration's **⋯** menu, choose **Duplicate as new iteration** to clone its safe settings into a new draft of the same kind (code project to code project, or in-place to in-place). Pick the target machine and new directory first—if another iteration already uses that directory, a conflict warning is shown, and switching machines re-checks all three roles and flags any missing or cross-machine agent. Before creating, a three-part preview lists what **will carry over** (kind, available roles, parallelism, plus checkboxes for work/check rules, working hours, looking mode, and—unchecked by default—direction), what **needs re-selection** (missing directory or unavailable roles), and what **won't carry over** (all project commands `setup`/`checks`/`after`/`afterAuto`, automatic merge/path/no-check grants reset to safe defaults with diffs shown, scheduled tasks, routines, history, conversations, raw feedback, queue items, and status page). The copy starts as a **draft** without running any commands and leaves the source iteration untouched.

## Jobs of any kind

With **In the directory** the gateway keeps to what makes the loop go round: it hands out the jobs on the list in their
order, each to its agent in a clean conversation, waits until the agent says that it is done, and keeps the records. Any
directory will do, it need not be a git repository, and what the agents make can go anywhere they can reach, a tool of theirs
that writes to a server for one.

- **You write the jobs.** A line is enough, and it is done as you wrote it. Paste several and each line is a job, unless you
  turn **Each line is a job of its own** off. The main agent looks for jobs only when you turn that on under **Looking for jobs**,
  and only then is a **Direction** needed.
- **How to do a job** goes to the agent with every one: which skill to follow, in what steps, what to leave alone. It can start
  sub-agents as it likes. Those of the gateway follow [`delegation.confirm`](sub-agents.md) as they do anywhere else, and the
  iteration waits for them however long they take.
- **A check is a step you can turn on** (**What is checked**), for all jobs, or for one of them with its switch on the list. Another
  agent then looks at it in a clean conversation, by **How to check one**, which is yours to write. It is shown the job and what
  its worker says about it. What does not pass goes back to the worker, in the conversation it had, twice at most.
- **After each job** the next one begins at once, or waits until you have looked: your choice.
- **Nothing is thrown away.** A job that was sent back too often, was never handed in or ran into trouble waits under **Needs you**
  with the reason, and nothing after it is begun. You get a [notification](web-ui.md#notifications). **Leave it, go on** takes it as it is,
  **Send back** returns it with a word on what is to be different, and **Leave it out** drops it.
- **There is no copy.** What an agent does in the directory counts at once: nothing waits for you to accept it, whatever file it is, and nothing can be
  undone here. Whether there is a way back is up to what you keep there. So one job is done at a time, and automatic merge, allowed
  changes, installing, checks before the merge and a command after it are not among the settings.

It stays the kind it was made. An agent can set one up for you with `fleetherd iterate new <dir> --in-place`, which waits for
your tap on a card when `delegation.confirm` is `on` or `first`, and runs at once with a record when it is `off`.

### The settings page

**Settings** on the iteration's page has a row for each setting, with its name on the left and what is set on the right.
Dim is as it is by default, bright is what you changed.

- **Tap a row to change it**; each choice says in a sentence what it does. A choice is saved as you take it. What you
  type, an agent, and what has several things to fill in are saved with **Save**. Closing it with something typed and not
  saved asks you first.
- **Only that one setting is saved.** If it was changed elsewhere since you opened it, yours does not go over that at
  once: you are told what it is now, and doing it once more puts yours in its place. When saving fails it says why, and
  what you typed is still there.
- **A line under a row means that something is up**: an agent that cannot work, or that asks before it acts; nothing
  checked while something may go in by itself; other iterations on the project while this one may change all of it.
- A changed agent starts with the next job.
- **Iteration plugin Settings tab**: Uses the same grouped one-row-per-setting layout as the built-in iteration Settings page (label on the left, current value on the right, dim for defaults, bright for modified values, single-line summaries for long text, and inline row notes when an agent is unavailable or review is off with automatic acceptance). On any running, paused, or completed iteration, click a row to edit that single setting in a centered dialog on desktop or a bottom sheet on mobile: radio choices include per-option descriptions and save immediately on tap, while text, candidates, main agent, schedules, numeric limits, target branch, and pre-merge check commands save on **Save** and ask before discarding unsaved edits. Saves carry `expectedRevision`—if the setting changed elsewhere while open, the sheet shows the current value first and overwrites only on a second press, preserving your input across validation errors, conflicts, and failures. Host, path, and workspace mode stay fixed at creation; terminated iterations are read-only with an explicit notice; saved changes apply from the next dispatch or wake without interrupting in-flight tasks.
- **Iteration plugin running limits (`limits`)**: Optional per-iteration limits (unlimited by default, combinable, editable from the Settings tab's **Running limits** group as well as `manage.create`/`manage.settings`): allowed daily working window (`window: {start, end}`, supporting cross-midnight ranges such as `23:00–07:00`), hard deadline (`deadline`), maximum completed tasks (`maxTasks`), daily token budget (`dailyTokenLimit`), quota reserve threshold (`quotaReservePct`, `1–99%`), and IANA `timezone` (DST-safe for daily windows and `00:00` resets). Hitting any limit stops dispatching new tasks and main-agent wakes while letting in-flight tasks finish, be reviewed, accepted, and land normally. Window and daily token limits auto-resume at the next allowed window or local midnight (surviving restarts, and never auto-resuming manually paused iterations); deadline and max-task limits wind down to completion and record the specific limit reason rather than ordinary completion. Daily tokens are summed once per turn from gateway usage reports, and unreported turn usage or unreportable agent quota is explicitly displayed as unknown rather than assumed to be `0` or sufficient. The iteration header and Settings tab display the active blocking limit, next resume time, today's usage, and quota reserve status.

### Defaults for the three agents

On the settings page under **Iterations**, or in config.yaml. A role left out goes to
`routing.default`:

```yaml
iterate:
  main: { agent: claude }
  worker: { agent: codex, effort: high }
  reviewer: { agent: ag, model: gemini-3.8-flash-high }   # model and effort are optional
```

Change them whenever you like. Every iteration whose role follows the default takes the new choice the
next time that role starts a conversation: the main agent the next time it picks, the worker with its next
job, the reviewer with its next check. A conversation under way is not switched.

## How a job goes

Each job has a topic of its own under the main one, called *Job 12* and what it is about, and its check
one under that. They are opened as the agents are needed.

1. **Pick.** The main agent does this in a topic of its own each time, *Picking, round 5*, and is sent
   everything it needs in one message, which you can read there: the direction, what it has found out, the list
   with all that is not over, the last twenty jobs, what was looked into and is not to be done, and what you have
   said, in your words. It first writes out what is still a sentence on the list, then looks for more until three
   jobs are queued. Each has four parts: what to do, the evidence that it is needed, what it looks like when it is
   right, and how to check it; and it says which files it will change. It can also rule something out, ask you
   something, or say it found nothing worth doing. It is asked once for all of them, and does not wait for any.
2. **Do.** The gateway hands out the queue, yours before the main agent's: the next one as soon as the last is
   done, with nobody asked in between. The worker gets the first three parts, not how it will be checked, and what
   you want of every job, and works in a copy of the project of its own. It first sees for itself that the problem
   is still there. When it finds that nothing needs changing, it says why, and the job ends there as **Not needed**,
   without a check. It may have the sub-agents its own tool comes with change code, three at a time and no two in the
   same file. Its commit is its answer.
3. **Check.** The reviewer gets what was asked, the direction, the commit and what you want of every
   check. It starts no sub-agents, and has to use the
   finished thing: click through the page, run the command, and do every single point of what was
   asked. Then it tries what ordinary use brings (a phone's width, a reload, what already worked in the
   same place) and reads the whole change for anything nobody asked for. A pass that comes without files
   to look at is not taken. It can send the job back twice, and the worker then sees why; the third time
   the job is thrown away. It also throws away a job whose problem does not exist, or that nobody would
   run into. If the commit changes while it is being checked, that check counts for nothing and a new one
   starts. Small things it comes across beside the job do not send it back: each goes on the
   [list](#the-list) as a candidate.
4. **Merge.** A job that passed, or [is not checked](#jobs-that-are-not-checked), is merged onto the latest main branch and put through the project's own
   checks. One that fails there goes back to the worker. A check that failed before this change too is
   not held against it, and the job says so. Then it goes in, or waits for you.

When a job that already has a commit is sent back (by the reviewer, a merge conflict, failing project checks, or changes outside its allowed paths) and the worker stops without a new commit even after reminders, the gateway switches once automatically to a fresh worker conversation on a clean copy from that commit. The new conversation gets the job requirements and why it was sent back, while the old conversation stays linked in the record. If the fresh conversation also produces no new commit, the job waits under **Needs you** with its commit intact instead of being dropped, and other jobs go on.

It does one job at a time, unless you have it do [several](#several-jobs-at-a-time). Once only one is left in the queue, or none, the main agent is woken to bring it up to three
again, beside the job under way: about once for every two jobs, since it has everything to read anew each time. It is
woken at once when you have added a sentence, and also when everything queued has to wait for something, a job you have not
taken for example, and nothing would be done meanwhile, unless three are queued already. Nobody is told how a job came
out; whoever picks next sees it. Merging waits for nobody: it is done in a copy that no agent works in.

When it finds nothing more, it looks again after half an hour, then two hours, then every six; what is queued
is done meanwhile. A sentence you add is written out at once all the same. Where all that is queued waits for jobs you
have not taken, the page says that as well as the time, and **Go on now** has others looked for at once. When jobs keep coming to nothing
(nothing was changed, the check threw it away), it takes its time: ten minutes after the second in a row, then
half an hour, one hour and two, and after the sixth it pauses. What you added yourself does not wait for
that. One that is finished starts the count again, and so does **Go on**.

It does all of this around the clock, unless you set [when it works](#when-it-works).

"Documents" means what is there for people to read: READMEs and changelogs wherever they are, and Markdown
(or reStructuredText, AsciiDoc) at the top of the project or in a directory for it, such as `docs`,
`website` or `blog`. These always wait for you:

- **what agents go by**: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` and the like, every document one of them
  names, the whole directory a `SKILL.md` is in, and anything in a directory whose name starts with a dot;
- **what a program may be reading**: Markdown in any other place, `.mdx`, and whatever is called a prompt,
  rules, instructions, a template or test data.

So where your `AGENTS.md` says to read the `README.md`, a change to a README waits too.

### Jobs that are not checked

A typo or a changed sentence may not be worth a second agent. **What is checked** in the settings has three choices:

- **Every job**, as it is unless you change it.
- **Not the simple ones**: the main agent decides. It may say of a job it picks that it needs no check, and has to say
  why. Without a reason that does not count, and the job is checked like any other. The list shows the reason.
- **None**: every job is merged as soon as it is done. The reviewer is not needed then: its row is greyed out and says
  **Not needed**.

On the list each job has a **Check** switch of its own, which goes before all of that, whoever added the job. You can turn it
at any time, also while the job is being done. Turned off in the middle of a check, that check is stopped and the job goes
on to the merge. Turned on while the job is being merged, it is checked first. Once a job was checked nothing changes any more. A
[routine](#when-it-works) has the same choice in its form.

The worker of a job without a check is shown how to check it, is told that nobody else does, and has to try it out itself
before it commits. What it says it did and saw stands with the job under **Needs you** and stays on record. Everything else is the same: a
job that collides with newer code, or fails the project's own checks, goes back to the worker, and what [goes in by
itself](#how-a-job-goes) is not wider or narrower. So with **Documents** or your own paths there, a job that is not checked can go in
without anybody but its worker having seen it. The [command once work is in](#a-command-once-work-is-in) never runs for one of
those.

Such a job says **Not checked** wherever it stands: under **Needs you** and **Done**, on its card, in the daily summary and
in `fleetherd iterate records`. If its worker broke off for good before it could say that it was done, the job is dropped: with a
check, that would tell whether it is whole.

### Code that goes in by itself

With **Automatic merge** set to **Documents and what I list**, code goes in without you as well, from the files and directories
you name, one a line, from the top of the project (`src/strategies/lab`). It is meant for a part of the
project that nothing else depends on, where the checks say whether a job is any good. A job goes in only if

- every file it changes, adds, moves or deletes is on your list or is a document. With one file anywhere
  else the whole job waits for you;
- all of the project's own checks pass, those that failed before this change too.

What agents go by, and everything whose name starts with a dot or is in such a directory (`.github`,
`.env`), waits for you even if you list it. Leave off the list whatever decides what
gets in: the scripts your checks run, and their configuration.

### Keeping one to some directories

**Allowed changes**, set to **Only some places**, names all that its jobs may change, one a line, from the top of the
project (`src/strategies/lab`).
Whoever picks is told and leaves the rest alone, and the gateway looks at every commit: a job that adds, changes, moves
or deletes a file anywhere else goes back to the worker, which is told which files, before anybody checks it. That
counts as being sent back like any other, so the third time the job is thrown away.

- **Documents count too**, the changelog and the README among them. List them if its jobs are to keep them up to date.
- Names are taken letter by letter, as git has them: `src/Lab` is not `src/lab`. A file that is moved counts in both its
  places, and a link for where it stands, not for where it leads. Patterns such as `*` are not taken.
- When a file was moved in the project while a job was under way, git may take the job's change along to where it is now.
  If that is outside, the job does not go in by itself but waits for you.
- A change of the list counts from then on: a job that was finished before is not looked at again. What you accept
  goes in.

It is about what is committed, and no wall: the agents can read the whole project, and run what they like.

### Several iterations on one project

A project can have as many as you like, one for speed and one for the documentation, say. Each has its own direction,
list, agents, copies and records, and knows nothing of what the others are doing. So give them directions that do not
overlap, and best keep each to directories of its own: otherwise two may find the same fault and mend it twice.

- **They merge one at a time**, in the order their jobs get there, with the project's checks and [the command once work is
  in](#a-command-once-work-is-in). One that has to wait says **Waits for another iteration to finish merging**;
  its agents go on meanwhile, with picking, with other jobs and with your talk.
- **When two changed the same place**, the one that comes second goes back to its worker, is brought together with the
  first and checked again, as it is with changes of yours.
- **Ending or deleting one** leaves the others alone.

Each uses quota and disk space of its own, and starts its own servers for trying things out.

## Several jobs at a time

**At a time**, in **Settings**, is one, two or three. With two or three each job has a worker, a reviewer and two copies
of the project of its own, and a row of its own under **Under way**. What happens on one does not touch the others: a
turn that breaks off, an agent at its usage limit, a job that is sent back.

- **Jobs that change the same place wait for each other.** Whoever picks says for each which files it will change, and
  one is not begun while another that is being done, or waits for you, changes the same. Documents do not count. A job that does not say
  what it changes is done by itself: it waits until nothing else is being done, and nothing is begun beside it
  until its worker has committed and it is known.
- **Where two collide after all**, because that was not foreseen, the first to pass goes in. The other goes back to its
  worker, who brings the two together, and is checked again.
- **More are lined up**: with as many left in the queue as there are done at a time, others are picked, up to two more than that.
- **With little quota left it is one again.** Once the worker's or the reviewer's is within ten points of **Stop when quota is down to**,
  no second job is begun beside the one there is. Those under way are finished.
- **`/stop` in the topic of a worker or a reviewer stops that job alone**, and the others go on. Its row says so, with **Go on with it**
  beside **Drop this job…**. **Pause** is for all of them: turns under way finish, and nothing new starts.
- **With a smaller number** the jobs under way are finished first. After that the copies nobody needs any more are deleted.

It is quicker only where the machine can take it. On one with four cores, two builds at once each took a third longer than
alone, and two thirds longer where the build uses every core. A check that has a time limit may fail for that alone. Begin with two and watch. Quota is spent as much faster.

## When it works

All times of an iteration are in the zone of the gateway's [scheduled tasks](scheduled-tasks.md), wherever you read them. Where
yours is another, the page names it.

**Looking for jobs**, in **Settings**, is one of four:

| | |
|---|---|
| **All the time** (the default) | Once one job is left in the queue, or none, the main agent looks for more, up to three ([more](#several-jobs-at-a-time) with several at a time) |
| **Up to so many a day** | The same, but no more new ones in a day than you say; the count begins anew at midnight |
| **At set times** | On days of the week, every so often, or by a cron expression. Each time it looks once, until as many are queued as you say (if you say nothing, as many as it keeps lined up anyway: three with one job at a time), and not at all when there are as many already. If it finds none, it waits for the next time. Times that are never within the hours below are refused |
| **Never** | The main agent finds none by itself |

The limits are for what the main agent finds by itself, and the small things from checks that it picks up. What you add,
routines and what a scheduled task brings are none of that: a sentence you add is worked out at once and done, also with
**Never**. If that did not work out, it is tried again after half an hour, two hours and then every six, whichever of
them you chose. The main agent is told how many it may still find, and one more than that is not taken. A limit you change
counts at once, for a picking that is under way too. **Look for jobs now** has
it look once, whatever is set here.

**Working hours**, set to **Only at certain hours**, has it pick and begin nothing outside them. What is under way is finished, and what you accept
goes in at any time. Hours that end before they begin go over midnight, and count for the day they begin on: *Fri 22:00–06:00*
ends on Saturday morning. They cannot begin and end at the same time: choose **Around the clock** for that, and for all of
some days set 00:00 to 23:59. A time to look for jobs that is outside them is skipped, unless they begin within the hour, and
the page says that it was for the hours.

**A job with a time.** Under **Add a job** choose **At a time**, or press **Time…** on one that nobody has begun. It is worked
out at once and begun then, before anything else that is queued, also outside the hours. The time is the earliest: when the
gateway was down or a job was under way, it is done after that. With **Right away** it takes its turn again.

**A routine** is a job that comes again and again: choose **Repeating**, say what is to be done and how to check it.
It is queued at its time as you wrote it, with nobody asked to work it out, and before anything else, also outside the
hours. While the job from the time before is not over, or waits for you, it is skipped. A worker that finds nothing to
change says so, and that is as good a result as any: it is never a reason to slow down or to pause. Routines are listed
under **Up next**, each with when it comes next and what came of it last; there you change one, switch it off or delete
it. There can be twenty.

**What was missed** because the gateway was down is made up for within an hour, once, however many times fell into it. After
that it is skipped until the next time, and the page says so. What falls into a pause, or into the time before you press
**Start**, is not made up for.

Under `delegation.confirm: true` or `'first'`, only you set the time of a job and the routines on the page (`fleetherd iterate jobs`
shows routines without changing them). When `delegation.confirm` is `false`, eligible agents can also schedule queued jobs with
`iterate when` and manage routines with `iterate routine`.

## Following along

- **The topic list and the strip over the message box** say which job is on, where it stands, and how
  many wait for you. When nothing moves they say why, and until when: *Found nothing worth doing, looks
  again at 14:30*. Under the main topic the list has the job on hand and the ones that wait for you. The
  topics of the others go off it, and what was said in them stays in the [history](web-ui.md#history). One
  you have open is not taken away while you read it, and one you star is kept. The main topic row also
  shows the cumulative dispatched sub-agent topic count and how many are currently running (deduplicated
  by topic ID and preserved across reloads and topic retirement). Expanding the main topic lists finished
  sub-agent topics newest-first—directly inline when there are 5 or fewer, or behind a collapsible
  **Finished (count)** row with paged loading when there are more—opening the live topic if still present
  or its read-only history once retired (with a notice when history is disabled or unavailable).
- **Iterations** is a section of the topic list, under **Idle**, with the main topics whose agent is up or
  that have a job under way. One that needs you is at the top of the list instead. Once it is stopped, one that waits to look for jobs again included, you
  find it on the **Iterations** page only; it comes back to the list when it goes on.
- **A card for each job**, in the main topic: one message that is kept up to date. It says how long the work
  took, why the check sent it back, and whether it waits for you, went in, or came to nothing and why, with
  links to both of its topics. Nothing else of the jobs is said there, and none of it to the main agent: that topic is for your talk with it.
- **The iteration's page** has **Jobs**, **Direction** and **Settings**. Tap its row in the list to open it, or the
  strip; **Open its topic** in the row's ⋯ menu leads to the main topic. Each row in the list also shows
  today's completed job count and today's reported token usage in the gateway's schedule timezone (showing
  `—` when there is no record today, `not reported` or `at least …` when turns omitted tokens, `0` for a
  complete zero, and `used / limit` when a daily token budget is configured). With multiple iterations, the
  list adds a top status filter (**All**, **Needs me**, **Running**, **Paused**, counted per iteration)
  and a **Needs your action** group with cross-project counts, oldest wait time, and direct links to
  blocked jobs, the waiting section, or decisions (auto-recoverable waits stay out of it). **Jobs** is
  [one list](#the-list) of everything, from what needs you to what is done.
- **Watch it**, beside a job that is being done or jobs that are being picked, opens the topic of the agent at work:
  read along, or ask the main agent. A finished job opens the topics it was done and checked in, or their history once they are off the list.
- **What each job took** stands under its title: the time from the start of the work to the end of the
  check, agents, turns, tokens and cost, and by itself how long it has waited for you. The top of the list has
  the same for the whole iteration. [What it uses](#what-it-uses) says how that is counted.
- **Once a day** the main topic gets a summary: what waits for you, what went in, what you have not
  answered.
- **[Notifications](web-ui.md#notifications)** come for a question for you, a
  pause you did not ask for, and a job [in the directory](#jobs-of-any-kind) that all others wait for. When the main agent has answered something you said, its topic is listed as
  finished until you have looked, like any other; the turns it takes for its own work never are.

An agent anywhere on the gateway can look too, with `fleetherd iterate list`, `iterate show <id>`,
`iterate page <id>` for what was found out, `iterate jobs <id>` for the list and `iterate records <id>` for the
jobs so far (`iterate records <id> 12` tells everything about job 12). Only the worker does not get to see its own
iteration's direction, page, settings, list and records: you may have written there what only the reviewer is to
go by, and the list and a record say how a job is checked. That keeps it from coming across them; it is no lock,
because the files are on the same machine.

### The list

**Jobs** has, from top to bottom:

1. **Where it stands**, how many were done today, what the whole iteration used, and **Pause** or **Go on**. A job
   counts for the day it passed its check, or went in.
2. **Needs you**: its questions, and the finished jobs you [accept or decline](#taking-the-results). In a code project,
   each waiting job says why it did not merge automatically (for example, manual merge mode, non-document files, files
   outside your auto-merge paths or allowed scope, protected files such as dot-files or agent instructions, or
   pre-existing failing checks).
3. **Under way**: the job being done, or each of [several](#several-jobs-at-a-time), and which of its four steps it is at (**Prepare**, **Do**, **Check**,
   **Merge**; one that is not checked has no **Check**), and what you accepted and is on its way in. **Picking a job** stands here too while that goes on.
4. **Up next**: what is lined up, in the order it will be done, each with what it waits for: its turn, a job that
   changes the same place (naming the blocking job, the overlapping paths, and whether they are estimated planned files or
   actual changes), the others to be done where it does not say what it changes, quota, [the hours or its own time](#when-it-works), your **Start**. What the main agent added also waits while the loop takes its time
   after jobs that came to nothing, and says until when. **Add a job** takes one sentence; it is marked **Rough** until the rest is worked
   out, when jobs are picked. Below it you say whether that is **Right away**, **At a time** or **Repeating**. Drag a row by its grip to change the order, or put the focus on the grip and press the
   up and down keys; on a phone there are **Earlier** and **Later**. Esc, or letting go beside the page, leaves the
   order as it was. **Cross off** takes one away, with a reason if you like. What a
   [scheduled task](scheduled-tasks.md#sending-the-results-to-an-iteration) you connected brings stands here too, also
   **Rough**, with the task's name, which opens it, and when it came. **Candidates**, folded, are small things
   the checks came across, each with the job it was found with. The latest 50 are kept. **Routines** have rows of their own
   below the queue.
5. **Done**: every job that is over, how it ended, how long it took and what it cost. The box beside it searches
   titles, what was asked and every reason, in all of them.

Tap any row for all there is of it: the words it came in, what was asked, each step so far, the files it changed.
The page goes on while you read, type or drag, and leaves that alone. With the page open in two windows, both can add
and sort at once. Where both changed the same thing, the second is told and nothing is written over.

### What stays on record

Tap a job under **Done**, or run `fleetherd iterate records <id> 12`. All of job 12 is still there when it is
long over:

- **What was asked**, word for word: what to do, the evidence, when it is right and how to check it, and
  what you told the worker while it was at it. One you added has the sentence you wrote as well.
- **Every step**, from when to when: each piece of work, check and merge, a rework and a second check by
  themselves. A step the job was called off in ends when you called it off.
- **Every reason it was sent back for**, whole, not only the last one.
- **How long it waited for you**, from when it was done until you took or declined it.
- **Delivery, verification, and your decision**, kept separately: a job that stopped before handing in stays marked as not delivered and needing attention; **Leave it, go on** on a stuck job lets the next job run while listing that job separately as a manual bypass with its original note, without counting it as delivered, verified, or done today; a valid hand-in with verification turned off counts toward delivered/done once completed without counting as verified passed. Older records that lack delivery or verification evidence are shown as **Historical result needs check** without reopening them or counting them as done.
- How it ended, its commits, the evidence, and [what it used](#what-it-uses).

A text of more than 20,000 characters is cut, and says how much is missing. Jobs done with 3.113.0 or before have
less, and what they do not have is left out.

### What it uses

The page says what each job took: tokens, cost, how many agents and how many turns, and for one that is open
on the list the same for each step. At the top of the list it is for the whole iteration, with the day it is
counted from. `fleetherd iterate records <id> 12` and `iterate show <id>` say it too, also for each of the
three agents. It is written down at the end of every turn.

- **The numbers are the agents' own.** Claude reports tokens and a cost, which on a subscription is what
  the API would have charged; Codex reports tokens only; some agents report nothing. `-` stands for what
  nobody reported, and **at least** for a number that something is missing from: a turn that broke off, what the
  sub-agents of Codex used, or what Claude does by itself when a sub-agent or a command it left running is
  done, which it counts in the cost and not in the tokens. Credits without a currency are not taken for a cost.
- **A conversation is one agent**, and so is every sub-agent it starts. Work that is sent back goes on in the
  same conversation and adds none unless it switches to a fresh worker conversation; a second check starts a new one.
- **A turn** is an agent being set to work, until it stops. One that failed, was stopped or was only a
  reminder counts too; what you write while it is at work is part of it. A side question (`/btw`) is not counted.
- **How long a job took** is from the start of the work to the end of its last check, reworks and pauses in
  between included. What it waited for you is not in it. Had it to go back to the worker after you took it, that is added, without the time
  in between.
- **Picking a job counts for that job** when it was the only one that time. When several were picked at once
  nobody can tell how much was for which: then it is on a record of its own (`r3`), as it is when none was found.
  Drafting the direction and your talk with the main agent count for the iteration alone, as the last line of
  `iterate show`.
- Jobs done with 3.113.0 or before have no numbers and show `-`.

## Changing its course

| you want | do this |
|---|---|
| a certain job next, or something handled differently | say it in the main topic. The main agent puts jobs on the [list](#the-list), in the order you want. What you say is also kept word for word and, where it differs from the direction, the later one counts: whoever picks next goes by it |
| a lasting change | edit **Direction**. The main agent may suggest a change of its own; **See the change** shows it, and it counts once you press **Agree** |
| to answer a question | tap an option, or write in the main topic: the first thing you say there answers whatever is open. It does not stand still meanwhile, it picks jobs that do not depend on the answer, and has at most three questions open. With several open, a tapped option goes into the message box, so that one message can answer them all |
| a job at a certain time, or again and again | **At a time** or **Repeating** below **Add a job**. See [when it works](#when-it-works) |
| it to work only at night, find fewer jobs, or none | **Looking for jobs** and **Working hours** in **Settings** |
| a certain job done, when its turn comes | **Add a job** on the page's [list](#the-list), and drag it to where you want it |
| the current job stopped | **Drop this job…** beside it on **Jobs**, or in the ⋯ menu, which names each where there are several |
| another agent, or other rules | [**Settings**](#the-settings-page) on its page. A changed agent starts with the next job |
| a break | **Pause**. Turns under way finish and count, and nothing new starts. `/stop` in the topic of the agent whose turn it is pauses it too (with [several jobs at a time](#several-jobs-at-a-time) only that job), and so does the main agent when you tell it to |
| no waiting | **Go on now**, there while it says until when it waits. Where it waits for a time you set it is **Look for jobs now** |
| the main agent to forget a muddle | **Clear the main agent's conversation…** in the ⋯ menu, or `/clear` in the main topic. See [talking with the main agent](#talking-with-the-main-agent) |

### Asking for a job from anywhere

You need not go to the iteration to put something on its list. Say it to the agent you are talking with, in any topic: *put
that on the list of the iteration, first*. It can update the list directly with `fleetherd iterate add | move | decline | pause --id <id>`
(with `--each` on `add` to add one job per line), without waking the main agent, or tell the main agent with
[`sessions send`](conversation-history.md#sending-to-another-session) when a discussion is needed.

- In a turn you started or wrote into, `--id` changes apply at once; entries added this way sort alongside jobs you added and show the agent and source topic (clickable in the web UI) in the queue.
- Out of a scheduled run, a sub-agent, or another agent's message, it waits for your tap under `delegation.confirm: true` or `'first'`, and applies at once with a record when `delegation.confirm` is `false` (external coordination topics still wait for your tap).
- The main topic gets a record naming the agent, source topic, and change without waking the main agent. When `sessions send` is used instead, the main topic shows the message and the main agent's answer under it (never counting as your word).
- Crossing off an entry you added or a routine requires `delegation.confirm: false` and a reason (keeping the original text in the record); begun jobs cannot be moved or crossed off.
- Workers, reviewers, the picking topic, their sub-agents, untrusted external callers, plugins, private agents, and another iteration's main agent are refused.

Changing direction, answering asks, clearing the main topic, ending, and deleting stay on the page, whoever asks for it.

### Having an agent change it

Everything under **Settings** an agent can change for you (with **Daily token budget** available only when `delegation.confirm` is `false`), and set up, start or go on with an iteration too. Say it to the
one you are talking with, in any topic, or to the main agent in the main topic: *two jobs at a time, never wait for quota,
and let src and test go in by themselves*. It runs

```
fleetherd iterate set a1b2c3 --lines 2 --quota-floor 0 --merge src,test
```

`fleetherd help iterate set` lists all there is, and `fleetherd iterate show <id>` prints what it is now. `iterate new <dir>`
sets one up with the same options, `iterate start <id>` and `iterate resume <id>` are **Start** and **Go on** on the page.

- **In a turn you wrote something in** it is done at once.
- **Out of a scheduled run, from a sub-agent or when another agent asked for it** a card comes up in that conversation first, with
  what each setting was and what it becomes, by its name on the [settings page](#the-settings-page). Only its button counts. No tap within an hour is a no. When `delegation.confirm` is `off` (`false`), these run at once and the main-topic record notes that confirmation was off (topics under an external coordination topic still wait for a tap).
- **On such a card whenever `delegation.confirm` is `on` or `first`**, whoever asks: the commands (**Install dependencies**, **Checks before the merge**, **Command once work
  is in** and its **Also after an automatic merge**), and **What is checked** set to [**None**](#jobs-that-are-not-checked). What is
  changed with them waits for the same tap.
- If something on the card was changed elsewhere before you tapped, nothing is done, and you are told.
- **Never**: those that pick, do and check the jobs, and their sub-agents; agents that come in through the
  [MCP entrance](external-mcp.md); plugins; private agents. The main agent changes its own iteration alone.

When `delegation.confirm` is `false`, the same eligible agents can also run the panel operations `iterate accept <n…>`,
`iterate refuse <n> <reason>`, `iterate back <n> <text>`, `iterate skip [n] [reason]`, `iterate go [n]`, `iterate after`,
`iterate when <n> <time>|now`, `iterate routine add|edit|drop|list`, and `iterate verify <n> on|off` (distinct from `iterate set --verify all|some|none`, which sets the iteration-wide default),
as well as `iterate set --daily-tokens <n>|none`
(passing `--id <id>` outside the main topic; `-` reads the reason or text from stdin for `refuse`, `back`, `skip`, and `routine` `--what`/`--done`/`--verify`).
Under `delegation.confirm: true` or `'first'`, or from an external coordination topic, these commands—and any `iterate set` that includes `--daily-tokens`, even mixed with other settings—are refused without a card.
Each mutating run posts a record in the main topic without waking the main agent (read-only `routine list` posts nothing), and agent-supplied reasons or rework instructions are kept
on the job record without being recorded as your words.

The main topic gets a line for each change: which agent, from which topic, and what became what. The main agent is not
woken by it.

What an agent is told by a page or a file it reads can mislead it, also in the middle of a turn of yours. It could then
change a setting you did not ask for — and with `delegation.confirm: false`, commands and checking as well (under `on` or `first`, those still wait for your tap). The line in the main topic is where you see it.

### Talking with the main agent

The main topic is for that and nothing else. The work goes on beside your talk, picks and hands out new jobs while you
write, merges what is finished, and never cuts in. The code the main agent has in front of it is brought up to date
once it has finished what it is saying.

In that topic the main agent can put a job on the list, move one, cross off one that an agent added or a scheduled task sent, pause, ask you
something and suggest another direction. [When you ask it to](#having-an-agent-change-it) it changes the settings, starts
and goes on. Under `delegation.confirm: false` it can also cross off entries you added or routines (with a reason) and run `accept`, `refuse`, `back`, `skip`, `go`, `after`, `when`, `routine`, `verify`, and `set --daily-tokens` via CLI commands; under `true` or `'first'` it cannot. It cannot change the direction directly,
answer asks, clear, end, or delete anything: those are yours, on the page. An agent that cannot run commands
does the same with blocks at the very end of its reply, and a line under it says what was done and what was not. A command
it only shows you further up is not done.

Only you clear that conversation, and it is done at once. The list, the direction and what you said lately
are not in it: they go to the main agent with the next thing you say, and you see them folded under your words. Once more than
80,000 tokens are in it and the agent's cache has expired, a line over the message box says that going on costs more, with
**Clear…** beside it. Only Claude tells when its cache expires; with other agents the status line has the length alone.

An answer to a question has jobs picked at once, and so does a job that was put on the list. Anything else you say is heard with the next
picking; when that waits because nothing was found, the wait is over half an hour after it began.

### In the topics of the jobs

What you write to the worker while it is at a job is part of that job, and its check is told of it. Whoever picks next
hears what you wrote in any of the topics. What counts stays the same: the commit, and the verdict.

Once a job is done no agent works in its topics any more, also while it waits for you: the copy of the
project it was done in belongs to the next one. The same goes for a topic jobs were picked in once that is over.
What you write there is passed on to the main agent, and the topic says so. To have something done about it, write in the main topic, or decline the job and say why.

**A few judgements**, below the direction on **Direction**, is the main agent's memory from one picking to the next:
what turned out how, which way leads nowhere, where it is still worth looking. 1,500 characters at most; you
can edit it too. How things stand is not on it: that is the list. When you have changed the page since the main agent
last saw it, what it writes is not saved: it is shown your version and has to work your change in first.
This is a check right before the file is written, not a lock.

## Taking the results

**Needs you**, at the top of **Jobs**, lists what is finished. Each job shows the reviewer's reason and proof, or **Not checked** and what its worker says; tap
its title for what was asked and why, each step, and the files changed.

- **Accept** one, or tick several. It is merged onto the latest main branch, goes through the project's
  checks again, and goes in.
  - With a remote, it is pushed to that branch. Your own checkout is not touched: pull when you want it.
    Whatever your CI does on a push to that branch, it does on these.
  - Without one, the branch in your repository moves forward. If it is checked out somewhere with
    uncommitted changes, or with a file of yours where the job adds one (a `.env` that git ignores, say),
    nothing is done, and the job says so.
- **Decline** asks for a reason. The main agent goes by it.
- **Send back** asks what is to be different, and the worker does the job over from where it was. It goes before anything else on the
  list, is checked again like any job, and then goes in or waits for you as before. Should nothing come of it, you have the job again as it was.
- Has newer code got in the way, the worker sorts it out, the result is checked again, and then goes in
  without asking you twice.
- **What waits for you is kept fit to go in.** Each time something goes into the main branch, by the iteration or by anybody
  else, every job that waits is tried against it. One that collides goes back to its worker by itself, before anything new
  is begun, and then waits for you again. Until then it is under **Under way**, with the files and the commits that got in its way. Should the rework come to nothing, or
  you end the iteration meanwhile, you have the job again as it had passed, marked **Did not get into main**. Only collisions
  are looked for: the project's checks run when you accept. What others push is noticed with the next job, or within about ten minutes. It is
  not done while the iteration is paused or outside [its hours](#when-it-works), where you find out when you accept, as before.
- **Did not get into main** comes with the reason. **Try again** once that is dealt with.

To look at the code of a job that waits, ask your own repository on the project's machine: it is there as
`refs/iterate/<id>/job/<number>`. `git show refs/iterate/6n63lb/job/12` has its last commit, and
`git diff main...refs/iterate/6n63lb/job/12` all it changes. It is kept there and not only in the iteration's
directory, so that you can lose that without losing what waits for you. It is there from when a job goes to its check,
and once the job is in or turned down, the name goes. Where it cannot be written (the disk is full, say), a job that would wait says so under **Needs you**.

Each job is one merge commit, so `git revert -m 1 <commit>` takes one back.

Nothing piles up without end: from twenty jobs waiting on, only what goes in by itself is picked (if
anything does), and at twenty-five it pauses until you take some.

### A command once work is in

**Command once work is in**, under **Settings**, is for what you would do by hand after accepting: deploy, restart a
service, build a preview.

- **When**: once what you accepted yourself is in. Several accepted together have it once, when the last of them is in;
  one that has to go back to the worker first has it when it goes in later. What goes in by itself does not run it,
  unless you switch on **Also after an automatic merge**.
- **Where**: on the project's machine, by `bash -lc`, in the copy the gateway merges in, at the commit that just went in
  and with everything installed. The copy has no remote, and no branch is checked out. `ITERATE_COMMIT` is that commit and `ITERATE_JOBS` the numbers
  of the jobs, with spaces between them. The gateway's secret variables are not there, as in the project's checks.
- **As whom**: as the user your agents run as, with everything that user can reach: ssh keys, other directories,
  running services. An agent can write or change the command only with your tap on a card that shows all of it, and none can start it. What it calls is another matter: a
  `./deploy.sh` in the project is a file a job may change. A job you accept you have looked at; one that goes in by itself
  nobody has. So before you switch that on, keep the script out of [the paths that go in by
  themselves](#code-that-goes-in-by-itself), or outside the project.
- **While it runs**, the top of **Jobs** says so and for how long. Everything else goes on; only what is to be merged
  waits for it. It has 30 minutes. **Pause** and **End…** let it finish,
  **Delete…** stops it.
- **When it fails**, by any exit code but 0 or because its time is up, the iteration pauses and notifies you, with the end
  of what it printed. **Go on** does not run it again. **Run it again** does: for the same jobs, at the same commit, with
  the command as it is in **Settings** now. Once it goes through, the iteration goes on, unless it was paused for
  something else before the failure. It then stays paused for that, and the page names both reasons.
- **It never runs twice by itself.** A restart or an update of the gateway waits for it, half an hour at most. When the
  gateway is gone in the middle all the same, nobody knows how far it got: that counts as failed, so look before you
  run it again. Where the command goes on without the gateway, it is let finish first, and the page says until then that it
  runs. Only when it could not be started, because installing failed, is it tried again after 1, 5 and 15 minutes.

Tap a job under **Done** to see whether it ran for that one, for how long, and what it printed when it failed.

What is to go on after the command, a server or a script that restarts the gateway itself, has to be let go of:

```bash
cd ~/app; setsid ./update.sh > ~/update.log 2>&1 < /dev/null &
```

- **Its output has to go somewhere else.** With a plain `./server &` on the gateway's own machine, the command is not over
  before the server is: everything waits until the 30 minutes are up, the server is stopped, and that counts as failed.
  And a command that waits for the gateway to restart is waited for by the gateway.
- **The script, the directory it works in and its log have to be outside the copy**, which is cleared as soon as the
  command is over.

## When something is wrong

It handles the ordinary trouble itself. A turn that breaks off is tried again after 1, 5 and 15 minutes,
and a worker resuming an interrupted turn is told to check what already went out before continuing.
An agent at its usage limit is waited for without spending ordinary retries: if its latest quota reading
names a future reset time, it waits until then; otherwise it tries every 15 minutes for 2 hours, then
hourly, and pauses after 24 hours. When several jobs share that agent, only one is sent to probe while
the rest wait for its result. An unreachable machine is waited for, and work goes on when it is
back. A gateway restart carries on where it was.

When it cannot go on, it pauses, says why, and notifies you. **Go on** resumes.

| it says | what to do |
|---|---|
| a turn was stopped | somebody sent `/stop`. Go on when you are ready. With several jobs at a time only that one stands still, and says so in its row |
| too many finished jobs | take or decline some; it goes on by itself |
| the machine or an agent broke down several jobs in a row | five in a row, and not because of the work: the reviewer could not open the project, say. **Done** says what happened to each |
| several jobs in a row came to nothing | six in a row changed nothing or did not pass; what came back from each is in the main topic. If every one says the same error, the worker's provider or account is the trouble. If each was turned down for a reason of its own, the direction asks for things that are not there: change it |
| a change got into main around it | see [below](#what-it-does-not-stop). The commits are named in the main topic. Look at them, then go on |
| one of its agents cannot be used | the agent is gone from the configuration, or is on another machine. Choose another in **Settings**, or change the default |
| the command that runs once work is in did not go through | the end of what it printed is there. Put that right and press **Run it again**, or **Go on** without it. See [above](#a-command-once-work-is-in) |
| its topic was deleted | the main one: **Go on** opens another. The topic of the job on hand is opened again by itself |
| an agent stayed out of quota for 24 hours | the agent hit its usage limit without a known reset time for 24 hours straight. Top up, wait for reset, or switch agents in **Settings**, then press **Go on** to continue the job where it left off |

A state file that cannot be read is set aside under another name, and the list says so at the top. That
iteration does not run; the others do.

## What it does not stop

**The agents run as the same user as your other agents on that machine.** They have no wall around
them, and this matters most for pushing:

- Their copies of the project have no remote, so a `git push` out of habit goes nowhere. That stops
  mistakes. It does not stop an agent that wants to push: it can read that user's git credentials (an ssh
  key, a `gh` login) like any other program of that user, and add the remote back.
- After the fact, it is noticed. Each time the gateway looks at the main branch, it compares the new
  commits with the ones made in its copies. One that came from there and was not merged by the gateway, for this or for
  another iteration of the project, pauses the iteration and tells you. Only that is noticed: not a change that was altered first, nor a push
  to another branch or another repository.
- To rule it out you would have to run the agents where those credentials are not, and an iteration
  cannot do that yet: it pushes from the project's machine itself, with the same credentials. For the same
  reason a protected branch on the server that keeps the agents out refuses the iteration's own push too.

The same goes for everything else that user can do: other directories, running services, the network.
Give an iteration a project and a machine you would leave any agent alone with.

Some more to know:

- **The reviewer is an agent, not a proof.** It has to use the result and show evidence, but it can be
  wrong, and nothing stops it from looking up what the worker wrote. Look at the evidence before you accept
  what matters.
- **A job that is not checked was seen by its worker alone**, and what that says it tried is only its word.
- **It spends quota around the clock.** The quota line only works for agents that
  [report theirs](agents.md#quota-command).
- **It takes disk space and time**: the project's files up to four times over, and twice more for each further [job at a
  time](#several-jobs-at-a-time) (its history is shared with your repository), and its dependencies are installed anew for every job. They are deleted when a job is over, so
  between jobs only the main agent's copy has them.
- **What an agent leaves running stays running.** The three are told to stop what they started. A server or
  a browser that one of them forgot is named in the gateway's log (`was left running in …`) and never ended,
  because it cannot be told from a tunnel or a build daemon that others use by now. End it yourself when it
  is in the way. The same goes for what your own checks put in the background: let them stop it.
- **It never releases or deploys anything** beyond that push, unless you give it [a command for
  that](#a-command-once-work-is-in).

## Ending and deleting

**End…** stops it. The main topic, the records and what waits for you stay; you can still accept, and
**Start again** later. **Delete…** removes its topics, its copies, its records and both pages, after
listing what you have not accepted; the project's machine has to be reachable for that. Code that is in
stays in either way.

On the project's machine everything of it is in `~/.fleetherd/iterate/<id>/`; its state, its records and
the evidence are in `iterate/` in the gateway's configuration directory. An iteration from 3.117.0 or before has three
whole copies in there; they are replaced one by one as each is next used, and a job that is under way is finished in the one it
is in. When an update keeps the state in
another shape, the file as it was stays beside it under the number it had, as `<id>.json.v3`, until you delete the
iteration. The status
page of an iteration from 3.116.0 or before is kept whole too, as `<id>/page-before-list.md`, and the first picking after the
update puts the jobs that were noted on it on the list and boils the rest down to a few sentences.
Evidence of a job that did not get in is deleted after 30 days. In your repository it writes only its own
refs, `refs/iterate/<id>/`, and the branch work goes into. `git log --all` lists what is under those refs too.
