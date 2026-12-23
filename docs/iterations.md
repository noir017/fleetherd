# Iterations

English | [简体中文](zh-CN/iterations.md)

An iteration keeps improving one project, one job after another, without you starting each one.
You say where it should go and take the finished work. Three agents share the rest:

| | |
|---|---|
| **Main agent** | picks the job most worth doing, writes it up, keeps a page on how things stand, and talks with you. It changes nothing in the project |
| **Worker** | does the job and commits it, starting from a clean conversation each time |
| **Reviewer** | tries the result like a user would and leaves proof: a recording, screenshots, command output. It starts clean too, and is not shown what the worker says about its own work |

The gateway runs the loop. It wakes each agent when its part is due, clears their conversations
between jobs, makes sure nothing skips the check, merges, and keeps the records. It never judges the
work itself.

It is in the [web UI](web-ui.md) only, and needs a git project with at least one commit, on the
gateway's machine or on a [host](remote-hosts.md) where your agents run.

## Starting one

**Iterations** on the right activity bar opens the list; **New iteration** opens the form.

- **Project directory**: any directory in the repository. It cannot be changed later, and a project
  has one running iteration at a time.
- **The three agents**: each follows the default, or is one you choose here, with its model and
  thinking effort. All three have to be on the project's machine, because they work in directories
  there. A reviewer from another vendor than the worker finds more. An agent whose
  [permission level](agents.md#permission-levels) asks you first works too, but waits all night for
  an answer.
- **Direction**: one page on what the project is for, what "better" means here and in what order,
  what to leave alone, and what to ask about first. Leave it empty and the main agent drafts it.
- **What goes in by itself**: documents (the default), or nothing.
- **The project's own checks**: types, lint, tests, one command a line. They run before anything goes
  in. The main agent lists them when it drafts the direction, and you copy in the ones you want: only
  a person can enter a command here.
- Under **More settings**: the command that installs what a fresh copy needs (left empty, the
  project's own `node_modules` is copied), when the daily summary comes, and how little quota an agent
  may have left before its part waits (30% unless you change it; 0 never waits).

**Create** opens three topics, the worker's and the reviewer's folded under the main one. Read the
direction, change what is off, and press **Start**.

**Start is your yes to these three agents.** They then start their turns without a card for each job.
Nobody but you can create, start, change or delete an iteration, or take its work: no command does it.
Sub-agents one of the three proposes still wait for your tap on
[the card](sub-agents.md), whatever `delegation.confirm` says, and so does a message to another
conversation.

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
next time that role starts a conversation: the main agent next round, the worker with its next job,
the reviewer with its next check. A conversation under way is not switched.

## One round

1. **Pick.** The main agent's conversation is cleared, and it is sent everything it needs in one
   message, which you can read in its topic: the direction, its status page, the last twenty jobs, and
   what you have said, in your words. It hands in one job in four parts: what to do, the evidence that
   it is needed, what it looks like when it is right, and how to check it. Or it asks you something, or
   says it found nothing worth doing.
2. **Do.** The worker gets the first three parts, not how it will be checked, and works in a copy of
   the project of its own. Its commit is its answer.
3. **Check.** The reviewer gets what was asked, the direction and the commit. It has to use the
   finished thing: click through the page, run the command, and do every single point of what was
   asked. A pass that comes without files to look at is not taken. It can send the job back twice, and
   the worker then sees why; the third time the job is thrown away. It also throws away a job whose
   problem never existed. If the commit changes while it is being checked, that check counts for
   nothing and a new one starts.
4. **Merge.** A job that passed is merged onto the latest main branch and put through the project's own
   checks. One that fails there goes back to the worker. A check that failed before this change too is
   not held against it, and the job says so. Then it goes in, or waits for you.
5. **Write up.** The main agent is told the outcome in a few lines, brings its status page up to date,
   and the next round begins.

It does one job at a time. When it finds nothing, it looks again after half an hour, then two hours,
then every six.

"Documents" means Markdown and the like. `AGENTS.md`, `CLAUDE.md`, `SKILL.md` and anything in a
directory whose name starts with a dot always wait for you, because agents act on them.

## Following along

- **The topic list and the strip over the message box** say which job is on, where it stands, and how
  many wait for you.
- **The iteration's page** (tap the strip, or a row of the list) has **Results**, **Direction**,
  **Status**, **Records** and **Settings**.
- **Watch it** opens the topic of the agent at work. All three are ordinary topics: read along, or ask
  the main agent.
- **Once a day** the main topic gets a summary: what waits for you, what went in, what you have not
  answered.
- **[Notifications](web-ui.md#notifications)** come for two things only: a question for you, and a
  pause you did not ask for.

An agent anywhere on the gateway can look too, with `fleetherd iterate list` and `iterate show <id>`.

## Changing its course

| you want | do this |
|---|---|
| a certain job next, or something handled differently | say it in the main topic. It is kept word for word and, where it differs from the direction, the later one counts. The next pick goes by it |
| a lasting change | edit **Direction**. The main agent may suggest a change of its own; it counts once you press **Agree** |
| to answer a question | tap an option, or write in the main topic: the first thing you say there answers whatever is open. It does not stand still meanwhile, it picks jobs that do not depend on the answer, and has at most three questions open |
| the current job stopped | **Drop this job…** in the ⋯ menu |
| a break | **Pause**. Turns under way finish and count, and nothing new starts. `/stop` in the topic of the agent whose turn it is pauses it too |
| no waiting | **Go on now** |
| the main agent to forget a muddle | **Clear the main agent's conversation**: it writes up its status page first. `/clear` in its topic clears at once |

While you talk with the main agent, its conversation is left alone: the next round begins when you have
been quiet for half an hour. What you write to the worker or the reviewer is passed on to the main agent
next round, but does not change what counts: the commit, and the verdict.

The status page is the main agent's memory from one round to the next, one page at most. You can edit it
as well.

## Taking the results

**Results** lists what is finished. Each job shows what was asked and why, the reviewer's reason and
proof, and the files changed.

- **Accept** one, or tick several. It is merged onto the latest main branch, goes through the project's
  checks again, and goes in.
  - With a remote, it is pushed to that branch. Your own checkout is not touched: pull when you want it.
    Whatever your CI does on a push to that branch, it does on these.
  - Without one, the branch in your repository moves forward. If it is checked out somewhere with
    uncommitted changes, nothing is done, and the job says so.
- **Decline** asks for a reason. The main agent goes by it.
- Has newer code got in the way, the worker sorts it out, the result is checked again, and then goes in
  without asking you twice.
- **Did not get into main** comes with the reason. **Try again** once that is dealt with.

Each job is one merge commit, so `git revert -m 1 <commit>` takes one back.

Nothing piles up without end: from twenty jobs waiting on, only documents are picked (where those go in
by themselves), and at twenty-five it pauses until you take some.

## When something is wrong

It handles the ordinary trouble itself. A turn that breaks off is tried again after 1, 5 and 15 minutes.
An agent at its usage limit is waited for. An unreachable machine is waited for, and work goes on when it
is back. A gateway restart carries on where it was.

When it cannot go on, it pauses, says why, and notifies you. **Go on** resumes.

| it says | what to do |
|---|---|
| a turn was stopped | somebody sent `/stop`. Go on when you are ready |
| too many finished jobs | take or decline some; it goes on by itself |
| several jobs in a row failed | five in a row, because of the machine or an agent, not the work. **Records** says what happened to each |
| a change got into main around it | see [below](#what-it-does-not-stop). The commits are named in the topic. Look at them, then go on |
| one of its agents cannot be used | the agent is gone from the configuration, or is on another machine. Choose another, or change the default |
| its topic was deleted | Go on opens new ones |

A state file that cannot be read is set aside under another name, and the list says so at the top. That
iteration does not run; the others do.

## What it does not stop

**The agents run as the same user as your other agents on that machine.** They have no wall around
them, and this matters most for pushing:

- Their copies of the project have no remote, so a `git push` out of habit goes nowhere. That stops
  mistakes. It does not stop an agent that wants to push: it can read that user's git credentials (an ssh
  key, a `gh` login) like any other program of that user, and add the remote back.
- After the fact, it is noticed. Each time the gateway looks at the main branch, it compares the new
  commits with the ones made in its copies. One that came from there and was not merged by the gateway
  pauses the iteration and tells you.
- To rule it out you would have to run the agents where those credentials are not, and an iteration
  cannot do that yet: it pushes from the project's machine itself. A protected branch on the server keeps
  agents out, but refuses the iteration's own push as well.

The same goes for everything else that user can do: other directories, running services, the network.
Give an iteration a project and a machine you would leave any agent alone with.

Some more to know:

- **The reviewer is an agent, not a proof.** It has to use the result and show evidence, but it can be
  wrong. Look at the evidence before you accept what matters.
- **It spends quota around the clock.** The quota line only works for agents that
  [report theirs](agents.md#quota-command).
- **It takes disk space**: three copies of the project with its dependencies.
- **It never releases or deploys anything** beyond that push.

## Ending and deleting

**End…** stops it. The topics, the records and what waits for you stay; you can still accept, and
**Start again** later. **Delete…** removes its topics, its copies, its records and both pages, after
listing what you have not accepted. Code that is in stays in either way.

On the project's machine everything of it is in `~/.fleetherd/iterate/<id>/`; its state, its records and
the evidence are in `iterate/` in the gateway's configuration directory. Evidence of a job that did not
get in is deleted after 30 days. In your repository it writes only its own refs, `refs/iterate/<id>/`,
and the branch work goes into.
