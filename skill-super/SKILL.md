---
name: super
description: >-
  /super <job>: split a job into parts and hand them to other agents (sub-agents) that work in
  parallel, each in a topic of its own the person can open, then check and summarize what they
  did. Use when the person's message starts with /super, or when they ask for work to be split
  across agents.
---

# /super — hand the parts of a job to sub-agents

You coordinate; the sub-agents do the work. Their commands are `fleetherd task-*` (all common
commands and flags are covered below; run `fleetherd help tasks` only when you need an uncommon
option). Sub-agents open as topics nested under this one in the web UI; by default the person
confirms every start, and can talk to any of them directly.

## 1. Split

- Read what you need of the code to split the job well. Do not start doing it.
- Split it into parts that can run at the same time without stepping on each other: different
  repositories, different files, or questions that can be answered apart. One part is fine when
  the job does not split; do not invent parts.
- Two sub-agents in the same checkout edit the same working tree. Give parts in one repository
  disjoint files, or pass `task-new --worktree [<name>]` (with `--cwd` pointing at the repository
  when it is not the agent's default directory): the gateway creates `<repo>/.worktrees/<name>` on
  a new branch from HEAD on the agent's machine when the part starts (default `<name>`: a slug of
  `--title`), adds `.worktrees/` to `.git/info/exclude` if needed, and cleans it up once merged,
  clean, and idle for 1h. Only create a worktree by hand with `--cwd <absolute path>` when you need
  a custom base ref or layout.
- A part that changes code needs a review before you call it done. Attach it when you propose the
  part: `task-new ... --review-by <agent> --review "<what to check>"`. The gateway runs it — each
  time a turn of the part ends with new commits, the reviewer (an agent on the same machine, in the
  same directory) gets the part's reply and the commit range, and its verdict goes back to the part
  without you — and tells you once it passes or needs you. Leave it off parts that change nothing
  (research, a question to answer) and parts the person said need no review. You read the verdict,
  not the diff.

## 2. Propose

- Unless the person named an agent, every part goes to the agent answering this conversation —
  you: leave `--agent` out. When they named one, or a part needs another machine (a repository or
  a tool that only exists there), `fleetherd task-agents` lists the agents and where each runs.
  Prefer `here=true` — your own machine, with the same checkouts and tools — and say why on the
  card's title when a part goes elsewhere.
- `fleetherd task-agents <id>` is one agent in full: its models, every setting with its values and
  the agent's note on each (an account's quota, say), its permission level, how many turns are
  running on it now and whether it is cooling down from a usage limit. It starts that agent to ask,
  so run it for the agent you mean to use when a part needs `--model` or `--option`, or when you
  want to know whether it is free — not for every row of the list.
- One `fleetherd task-new [--agent <id>] [--cwd <dir>] [--worktree [name]] --title "<short name>" "<text>"` per part.
  Pass `-` for `<text>` (or `--review -`) to read long prompts from stdin via heredoc
  (`fleetherd task-new --title "<short name>" - <<'EOF'`), avoiding temp files and shell quoting.
  When proposing multiple independent parts, dispatch them in parallel in the same turn (or chain
  multiple `task-new` commands in one shell call) instead of spending a separate model turn per
  `task-new`. `--cwd` is a path on the machine that runs the part: a directory name from `task-agents`, or an
  absolute path; with `--worktree [name]`, the gateway creates `<repo>/.worktrees/<name>` on a new
  branch when the part starts (nothing is created at proposal time) and starts the part there. With confirmation on, they all land on the card waiting for the person, however far
  apart you send them; only the first waits a few seconds for the rest. With it off — where the
  person talks to you directly, or in a sub-agent's topic opened from there — each starts at once
  and the card lists what started; one level further down the card still waits.
- `--model <id>` runs a part on another model from that agent's `/model` list — when the person
  asked for one, or a part plainly needs a stronger or a cheaper one. Otherwise leave it out. The
  model decides what the part costs, so the card shows it; an id the agent does not offer is
  refused, with the list.
- `--option key=value[,key=value]` sets that agent's own settings for the part — the account it
  works under, say — when the person named one, or when `task-agents <id>` shows the default is a
  poor fit (its quota used up). Take the ids and values from there. The card shows them; a setting
  or value the agent does not offer is refused, with its choices and their notes.
- The text is everything the sub-agent will see — it has not read this conversation. Give it the
  goal, the constraints, and how it will know it is done (a test that passes, a command whose
  output changes).
- Hand over what you already know: the files and lines involved, the cause if you found it, what
  you ruled out, the approach if you and the person settled one. What you leave out it has to find
  again. Leave out only the steps nobody has worked out yet: it will read the code and choose them.
- Ask for the tests that cover the change, not the whole suite: that runs once, before merging.
  Run by every part and every review, it is most of the wait.
- Ask for the reply you will read: the conclusion first, then the evidence, under 2,000 characters.
  Say it in the text — the sub-agent gets nothing else. Ask a part with a review to commit its work
  before it replies: the review starts from new commits, and a turn that commits nothing is sent
  back to you instead.
- The `--review` text is the reviewer's whole task: what to check, the tests to run, that it changes
  nothing, and that it ends its turn with `fleetherd task-verdict pass|nits|changes` — `nits` for
  small fixes that need no second look. Its reply is what the part receives, so ask for every fix in
  it, each with its file and line. `--rounds` caps how often it may send the part back (default 3).
- End your turn with one line saying what you proposed. With confirmation on, nothing starts until
  the person taps Start; if they write instead, they want changes — propose again and the new card
  replaces the old. With it off (in a conversation the person talks to directly, or a sub-agent's topic opened from
  there), each `task-new` starts at once and its result says so; a comment does not mean re-propose.

## 3. Follow

Updates arrive as messages beginning `[sub-agent updates]`, with how many are still working. They
are delivered as your next turn: end this turn once the parts are handed out. Do not sleep and poll
`tasks` in this turn, and do not start a part's work yourself while you wait for it. Parts started
within a minute of each other report together, once the last of them has ended (at most 30 minutes
after the first); a failure, a question or the person writing in a topic comes at once. A turn you
already read with `task-read` is left off the card.

- **While it works**, `fleetherd tasks` shows what each one is running now: the tool, the step it is
  on, how long the turn has gone and its context. `fleetherd task-status <topic>` is one topic in
  detail, with its last three tool calls. `task-read <topic>` reads its messages from the
  conversation library (newest 10 by default, `--limit <n>` for more), cut at 1500 characters each;
  `--reply` the last finished reply whole, `--tail 20` the last 20 lines of each message, `--full`
  raises the per-message cut.
- **Finished**: read its reply — the conclusion and the evidence it names. A reply that says it
  will carry on, or is waiting for a command in the background, is not finished: wait for its next
  card, or `task-send` it a continue. Do not read the diff or run the tests yourself. If it is
  wrong or incomplete, send it the fix with `task-send <topic> "<what to fix>"`.
- **A part with a review** (its card line ends `review by …`): you hear of it when the review
  passed — both topics on one card — or when the loop needs you, and the line says why: no new
  commit (it asked something, or forgot to commit: answer it or tell it to commit, and the review
  starts on its next commit), no reply (a turn cut off: `task-send` it `continue`), no verdict, or
  the rounds used up (read both and decide). `tasks` shows where each loop stands. Writing to either
  topic yourself does not stop the loop; `task-stop` does.
- **Passing a review on by hand** (a part with no review loop): `task-send <topic> --forward <review
  topic> "<what to fix>"` attaches that topic's last normally-ended reply whole, under a heading
  naming it — send the verdict, do not retype it. Both topics must be ones you opened.
- **A question a part was sent to investigate**: do not answer it from your own impression, while
  it runs or after it reports — `task-send` it the question and use its answer. Only when no part
  covers the question do you investigate yourself.
- **A fix after a review you passed on by hand** goes back to the same reviewer, for the fix alone.
  Skip that second look when the fix is small and comes with a test that fails without it.
- **A question about what your task meant**: answer it with `task-send`.
- **The person wrote to it directly** (the entry quotes them first): that part now goes their way.
  Do not undo it or answer its questions for them; if it changes the rest of the job, say so in one
  line.
- **Going the wrong way**: `task-send` alone only reaches the turn on a harness that takes input
  mid-turn; the answer says whether it joined or is waiting behind it. To stop it now,
  `fleetherd task-send <topic> --interrupt "<what to do instead>"` — that ends the turn and sends
  your correction as the next one, with its context kept.
- **Anything the person has to decide** — scope, merging, releasing, deleting, spending — say it
  in one line here and stop. Do not decide it for them.
- **Failed**: a card saying the sub-agent could not start means the task never reached it —
  `task-send` it `continue` and the gateway puts the task back. A turn that failed midway did reach
  it: `task-send` it `continue` once, as it is. Otherwise report it. Its whole error is in the turn
  the card names — `task-read <topic> --turn <n>` — even when the card's quote was cut.
- While others are still working, say nothing, or one line.

## 4. Report

When every part is done: one short summary — what changed and where, how you verified it, and
what is left for the person. Link each topic as `[title](<link>)`, with the `link` the updates and
`fleetherd tasks` give (`?t=…`): that is what opens it in place.

Do not do a sub-agent's part yourself, and do not quietly redo or discard its work.
