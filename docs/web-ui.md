# Web UI

English | [简体中文](zh-CN/web-ui.md)

![The web UI: a topic sidebar, Claude Code's tool calls and its answer, and the status footer](images/webui.png)

A workbench the daemon serves itself, laid out like VS Code and drawn in near-neutral greys: colour is
kept for state (running, waiting on you, failed, done) and links.
No bot to register, no account, no upstream service — it is the fastest way to have a working
gateway, and the only one that works with no chat platform at all.

```yaml
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}       # required: the shared secret the login page asks for
    host: 0.0.0.0             # default; 127.0.0.1 to keep it to an SSH tunnel
    port: 8787                # default
    title: Chat               # default; the browser tab's title
    maxTopics: 200            # default (10–2000); past this, quiet scheduled runs are evicted first, then the oldest unstarred topic; idle transcripts stay on disk (summaries only in memory), so raising it mainly affects disk rather than RAM
    decide: [Go ahead]        # default empty = off; see "Waiting for your go-ahead"

access:
  allowFrom: ["web:owner"]    # the identity is always <instance id>:owner
```

Open `http://<host>:8787`, enter the token, and you have the same conversation
every other platform gets: streaming replies, tool bubbles, the `/model`, `/effort`
and `/cd` button menus, `ask` questions, file upload and download. Menus are
laid out as a grid with the current choice lit, and hold 24 to a page where chat apps hold 12.

**Workbench layout.** The page is assembled as a plugin-driven workbench (12 built-in plugins:
Topics, Topic editor, History, Scheduled, Skills, Notifications, Settings,
Changes, Files, Terminal, Reader, and Status):

- **Activity bars** (a rail at each edge, mirror images of each other): the left one switches the
  primary sidebar between **Topics**, **Files** (when the [file window](#files) is on), **Skills**,
  **History**, and **Settings** (pinned at the bottom); the right one holds **Changes**,
  **Scheduled** and **Notifications** (plus any enabled gateway plugin side views, such as the bundled Iteration plugin), each opening and closing the secondary sidebar, so the topic list stays beside
  them. The right rail and the secondary sidebar show and hide together, never one without the
  other. They start closed; the button at the top-right corner of the editor area, at the end of the
  tab row, opens both on the view you had last (Changes the first time), and then sits at the top of
  the right rail, above Changes, to close both again. Closing the sidebar any other way — its ×, or
  clicking the open view's own button — takes the rail with it. The browser remembers it, **Reset
  Layout** closes it, and while it is closed that button carries the dot a scheduled run waiting
  on you would put on the Sessions button. A button sits on the bar of the side bar its view is in: move a view to
  the other side bar and its button moves with it.
- **Primary sidebar, editor area, secondary sidebar, and bottom panel**: lists and the file tree
  live in the primary sidebar, conversations and editors (settings, skills, history, files, diffs,
  document reader) open in the center editor area, **Changes**, **Scheduled** and
  **Notifications** open in the secondary sidebar on the right — Changes and Scheduled follow the
  topic you are in — and per-topic **Terminal**
  docks in the resizable bottom panel, opened from the project's tools (below). The tab names the topic, so the editor has no title row of its own except where the strip
  is hidden: on a phone, and in a topic's own window.
- **The project's tools**: a short list beside the conversation with what belongs to the topic's own
  project — **Project files** (the topic's working directory and nothing above it, when the
  [file window](#files) is on; it changes with the topic, unlike **Files** on the left, which goes
  anywhere on any machine), **Changes**, with the number of files changed in the latest turn, **Terminal**,
  the **Browser** of the BrowserMux plugin when it is installed, and **Side chat**, which makes what is in
  the message box a `/btw` question, answered beside the conversation.
  Press one to open it, press it again to close it. Where there is no room for the names the list is
  a column of icons. On a phone they move into a button in the topic header beside the right-side
  toggle, opening a menu of the same items so nothing covers the page.
- **Status bar** (bottom strip): shows connection state, running/idle agent counts (**Close idle**),
  plugin errors, **Notifications**, **Low attention**, **Language** (`English` / `简体中文`),
  **Theme** (`System` / `Dark` / `Light`),
  and daemon version.
- **Responsive breakpoints**: desktop (`≥ 1024px`) shows the full multi-pane workbench, and a
  narrower window comes out of the editor, not the side bars; when the editor would drop below 640px it narrows the secondary sidebar first (down to 264px) and collapses
  the primary sidebar only when that is not enough, giving both back as the window widens — so a
  1280px laptop keeps the topic list, the scheduled tasks and the conversation side by side. An
  edge you drag past that 640px stays where you left it until the window gets narrower.
  Tablet (`640–1023px`) turns sidebars into slide-over drawers, one at a time; mobile (`< 640px`)
  keeps the topic view as the main screen and slides the sidebar drawer in over it via the header
  menu button or a swipe from the left edge, with a bottom tab bar of the left rail's first four
  (**Topics**, **Files** when it is on, **Skills**, **History**) and **More** for the
  rest, **Settings**, device preferences, and gateway status. **Changes**, **Scheduled** and
  **Notifications** slide in from the right instead, from the same toggle the desktop has at the right end of the topic header —
  or of the tab strip, when more than one tab is open — into a drawer on the view it last showed,
  with a bottom tab bar of its own to move between them. Picking a topic or a task, tapping outside,
  swiping it back, or using the phone back gesture closes the drawer. The phone's topic header keeps
  only that toggle; the topic's actions (copy reference, fork, end agent, delete)
  are on its row in the topic drawer, behind **⋯** or a long press.
- **Drag-and-drop splits, view movement, and layout persistence**: on desktop (`≥ 1024px`), drag
  any editor tab onto the left, right, top, or bottom edge of an editor group to split side by
  side, or drag tabs within the permanent editor tab strip to reorder them (press `Esc` to cancel a
  drag). Views in the primary sidebar, secondary sidebar, and bottom panel can be dragged between
  parts or moved via the **⋯** (**Move view**) button in each part header. Layout state is saved
  automatically in this browser (`localStorage['aa_layout']`) and restored on reload (corrupt state
  falls back to the default layout). That includes the side bars' widths, saved as you let an edge
  go: the ones you set, not the narrower ones a small window makes of them. On tablet widths
  (`640–1023px`), editor splitting is disabled while tab reordering stays enabled.
- **Closing a tab**: its ×, a middle click on it, or **Close Active Editor** in the command palette
  (`Ctrl/Cmd+Shift+P`). A file, skill, instruction file or scheduled task with something
  you have not saved asks before it is thrown away; with nothing unsaved the tab closes at once.
  Reloading the page, **Update available** in the status bar included, or closing the browser tab
  asks as well while any open tab holds such a change, whichever tab is in front: that is the
  browser's own question, and staying keeps what you typed.
- **Side-by-side live topics**: on desktop (`≥ 1024px`), right-click a topic in the sidebar and
  choose **Open in new tab** (or `Ctrl/Cmd`-click it) to open a pinned topic editor alongside the
  main topic tab, then split it (`Ctrl/Cmd+\` or drag the tab to an edge). Clicking or choosing
  **Open in new tab** on a topic that is already open in any editor tab focuses that existing tab
  instead of opening a duplicate; clicking an unopened topic still navigates the main tab while
  pinned tabs stay on their topic. Every open topic
  editor stays live over a single multiplexed `/api/events` stream — streaming replies, typing,
  status, pending queue, unsent/outbox retries, and scroll position stay independent per editor,
  focus chooses where keyboard shortcuts and global commands apply, every visible topic counts as
  seen (one behind a file or settings tab does not), and pinned tabs restore after a reload. Tablet and mobile remain single-topic.
- **Busy topics stay current without being open**: on every screen size, the same stream also
  follows the topics that are running, waiting on you, or were active recently — up to 16 topics
  together with the open ones, open ones first. Their replies, status and queue are kept in this
  browser as they arrive, so switching to one shows where it is at once, without the page reopening
  its connection; a running topic the page has never seen is fetched once so it can be followed from
  there. What it keeps is written to the browser's cache at the end of each turn, every ten seconds
  while the tab is on screen, and when the tab is hidden.
- **A topic in a window of its own**: on desktop, **Open in new window** on a topic's row menu
  opens that topic in a separate browser window (a second
  monitor, or beside your editor under a tiling window manager). The window shows the topic and
  nothing else: no activity bars, topic list or status bar, its own tools (changes, files,
  terminal) still opening beside it. Its title starts with the topic's, so the task bar names it.
  Asking again for the same topic brings that window forward instead of opening another. It keeps
  its layout to itself, so the main window's saved layout is never changed by it. The address is
  the page's own with `&solo=1` added (`?t=<topic>&solo=1`), so it can be bookmarked or reopened by
  hand. A browser that blocks pop-ups says so at the bottom of the window; allow them for this site.
- **Layout keyboard shortcuts**: `Ctrl/Cmd+\` splits the active editor right; `Ctrl/Cmd+1`,
  `Ctrl/Cmd+2`, and `Ctrl/Cmd+3` focus editor groups 1–3; `Ctrl/Cmd+B` toggles the primary sidebar;
  `Ctrl/Cmd+Alt+B` toggles the secondary sidebar; `Ctrl/Cmd+J` toggles the bottom panel. The
  **Reset Layout** command (`workbench.action.resetLayout`) clears saved layout state and restores
  the default arrangement.

`/setting` is a page of its own rather than a message in the transcript: the **Settings** icon at
the bottom of the activity bar opens it, and typing `/setting` does the same.
It is one column of sections, and each setting is changed in place with the control that fits it: a
switch for on/off, a segmented control or a dropdown for a short list, and a card per agent, grouped
by machine, showing its harness in a colour of its own, its model and its permission level. A tap
opens one card: the model shows its whole id and opens that agent's list, any agent's, running or
not, with a field that filters it and takes a name it does not have; the levels sit side by side with
what the chosen one does under them, written as soon as you pick; and, with the instruction editor
on, every file the agent reads is listed — the shared ones and its own. A value in italics is not
set and is what applies. A banner says what
each change did, or why it was refused. The bar says these are saved to config.yaml for every topic
— none of them is the topic's own — and the agent answering the topic you opened it from is marked
*this topic*; switching topics puts the page away. What you type stays in the transcript as your
message — the page does not. See [settings](settings.md).

**Switching the model.** The model, and its thinking effort beside it, are buttons inside the message
box. The model's opens the models the topic's agent offers, the one in use ticked and the agent's
default marked, with a filter when the list is long. A tap switches this topic only — the same as
typing `/model <id>`, so a typed `/model` afterwards says the same — and config.yaml is not
touched; each agent's default is in **All settings**. An agent with no session yet is started to
ask (a second or two, said while it happens); a harness that offers no model choice says so. The
switch is there as soon as a topic has an agent — right after you pick one from the new topic's
list, so the first message can already go to the model you want; until that first reply the line
reads just *Model*. The choice stays with the topic across `/new`, `/cd` and restarts.

**Switching the reasoning effort.** Right after the model, a second button names the effort level
the topic is on — a gauge and `high`, or `default` where the model has not been told one. It opens
the levels the current model offers, the one in use ticked, and a tap is the same as typing
`/effort <level>`: this topic only, kept across `/new`, `/cd` and restarts, and refused in the same
words when the level is no longer offered. The levels belong to the model, so switching the model can
change them, and a model with none has no button. In a new topic it appears before the first message
when the gateway already knows the level — the topic's own choice, a level pinned in the agent's
`options`, or, the first time an agent is used, what a fresh session of it starts at (read once, by
starting the agent aside for a moment). Every harness that reports levels over ACP gets it: `claude`,
`codex`, `opencode`, `agy` on its Gemini models, and a `custom` agent such as cursor-agent.

**The agent's own settings.** An agent can offer settings of its own beside the model — a web
agent's account, say — and each gets a button of the same kind next to the model, named for the
setting and showing its current value. It opens that setting's choices, each with the agent's note
on it as a second line (an account whose quota is used up says so), and a tap sets it for this
topic. What can be changed, and when, is the agent's call: a setting it offers only one value for
is drawn dim and cannot be tapped (hover it for why), and a change it refuses stays open in the
list with its reason. In a new topic the button appears once you pick the agent, before the first
message — for a setting like an account, that is the moment it can still be changed. The gateway
keeps nothing of these: the agent remembers its own setting, and `/new` or `/cd` start a session
on the agent's default again, so pick the directory first. Only the web UI shows them; there is no
command for them.

**Switching permissions from the status line.** Beside the agent and its options, the status line
under the message box also shows the topic agent's current permission level as a chip — a shield and
the level. Tapping it opens the same popover with the available permission levels (`ask`, `auto`,
`full`) and updates that agent's permission level without leaving the conversation. The working
directory follows, by its last folder; the whole path is its tooltip.

**The goal, above the message box.** When the agent is pursuing a goal — Claude Code's own `/goal`,
typed as an ordinary message, which reaches it as it stands — a thin bar above the message box names
it: **Pursuing goal** while a turn works on it, **Goal set** between turns, or **Goal paused**,
**Goal blocked** or **Goal limited**, then the goal itself, how many times the agent has checked its
work against it, and the time spent on it, counted only while it is active and a turn runs. Tap it
to read the whole goal and why the last check said it is not met yet. It goes away once the goal is
met or `/goal clear` clears it. The bar only shows the goal: changing it is the agent's (`/goal`),
not a button's.

**The status line on a phone.** It takes two lines. The first has the agent, its permissions and the
working directory, with the power button that ends the agent at its end; the second has the readings —
context, cache, quota, and the running cost last. They are said short: no name on the quota while it is
all one provider's, only the larger unit of a countdown, and during a turn just the step, the context and
the quota. A tap on the readings shows everything, with the token counts and any quota pool the current
model is not spending from.

**The agent's plan, the turn in flight, and where it compacts.** When the agent keeps a task list —
Claude Code's TodoWrite or Task tools, or any ACP agent that sends a `plan` — a card above the
message box shows it folded to one line, **Plan · 2/5 ·** and the step in progress; tap it to list
every step, done, in progress or waiting. A new list replaces the old one, the card fades once every
step is done, and `/new` takes it away. A subagent's own list is not shown there. Claude Code
gives those tools only to models up to 4.6; for a newer one (Opus 5.5, say) set
`CLAUDE_CODE_ENABLE_TODO_TOOLS: "1"` in the agent's `env:`, or it keeps no list and the card never
appears. While a turn runs,
the readings start with what it is doing — **Step 12 · Bash (8s)**: how many tools the turn has
started, the last one, and how long since it started — and that goes when the turn ends. When the
harness compacts its context before the window is full, a thin mark on the context meter shows
where, and the meter turns amber and red against that point rather than the window's end. The
percentage and the total stay the model's window; from 80% of the way to the mark, the strip adds how
much is left: **32% 323k/1M compacts in ~44k** (on a phone, tap the readings to see it). Claude
Code picks the point for each model and does not report it, so for `claude` the mark sits where that
agent last compacted by itself on that model, and there is none before the first time; a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the agent's `env:` below the model's window gives
it from the start, 33k short of that value. agy's meter already ends where it compacts, so its mark
appears only under a larger `contextWindow`. Only the web UI shows these; a chat platform gets none of
them.

**When the context is compacted.** `claude`, `codex` and `opencode` (2.6.7+) say so in the conversation, on every
platform: one line reading **Compacting the context…** that becomes **Context compacted** when it is
done, at the point in the reply where it happened. From there on the agent remembers what came earlier
only as a summary, and the context reading drops. For `claude` the line also has the size before and
after — **369k → 17k** — and says whether it was automatic, or done while nobody was using the session;
no other harness reports either. The line is not a reply: it marks nothing unread, does not move the
topic up the list, and sends no notification. A message sent while it runs is answered right after.

**Topics.** The sidebar on the left lists parallel conversations and switches between them,
the same way a Telegram forum topic or a Feishu 话题 does: each has its own agent
session and its own context, and each gets named automatically from what it turned
out to be about. The agent that answers a topic sits on the top-left edge of its row, in the colour
of its harness — just the id, since the machine is named on the line below — and hovering it shows
the whole id; the title line is the subject alone. `+` opens
one; the agent can open one itself with
`fleetherd create-thread`, and write into one with `--channel main/<topic id>`. Under each
title is the directory the topic works in, led by the machine when its agent runs on a
[remote host](remote-hosts.md) (`devbox · fleetherd`); hover it for the full path. At the right
end of that line is the time: how long the topic has been working (`3m`, `1h`, `1d10h`, in blue
while it runs), or how long ago its last turn ended (`12m ago`, grey). Hover it for the clock
time. A topic nothing has been said in yet shows none. A machine the
gateway cannot reach is marked there, over its agents on a new topic, and above the composer
([When a host is offline](remote-hosts.md#when-a-host-is-offline)). At the end of
each row a **⋯** button (on hover or keyboard focus; always shown on a touch screen) opens that
topic's menu without switching to it: **Star**/**Unstar**, **Copy reference** (copies `<title> (<instance>:main/<id>)` so you can paste it into another conversation for an agent to inspect via `fleetherd sessions read`), **Fork** (copy the conversation into a
new topic beside it — see [`/fork`](chat-commands.md#forking-a-topic-fork)), **End agent**, and
**Delete topic** (red; it asks first, and the button that deletes is red there too). **End agent** ends the process behind this topic and
every sub-agent topic under it as soon as it is clicked — the item reads **End agent + N
sub-agents** when there are any, so how far it reaches is on screen before you press it, and a
running turn is interrupted on purpose. Every conversation is kept, and the next message resumes it. On mobile (`< 640px`), swiping a topic row left reveals **Star**/**Unstar**, **Stop** (red, matching **End agent** for the topic and its live sub-agents, and disabled when neither has a live process), and **More** (which opens the bottom action sheet with **Delete topic** and the rest of the row actions; long-pressing the row opens the same sheet). A starred row shows a
lit star at its end even when you are not hovering: a marker, not a button. Drag its right
edge to make it wider or narrower — the width is kept in this browser — and double-click the edge
for the default. On a narrow screen it becomes a drawer. Above the list, a search box and the
**Filter** button (the funnel) inside it narrow it: the search matches the title, the agent, the
directory name, its full path and the machine, word by word. **Filter** opens a panel of chips by
state — **Needs you**, **Running** (a turn in progress, or background tasks the agent left going after it),
**Idle** (its agent process is up with nothing to do), **Stopped** (no agent process) — star, agent
and host, and carries a dot while any is chosen. The list's group headings use the same states, and an
[iteration](iterations.md), which has a heading of its own, is counted here by its state.
Several values in one group widen the result, values in different groups narrow it. Filtering keeps or drops a whole conversation — the root
and every sub-agent under it — so a match anywhere in it keeps all of it, drawn exactly as it is
without a filter: the same fold and fold count, the same needs-you block and order, nothing
dimmed. The chips and **Showing N of M** count conversations, one tree each. **Clear** puts the
whole list back. The keyword and the filters are kept in this browser. The × in its header closes it at any
width, and the same × closes the task panel on the right: the two are one component, with the
same header and footer rows, the same slide and the same dimmed backdrop.

**Choosing an agent.** With more than one agent configured, a new topic opens on two cards: the
agents, and the folders of the one selected. The agent card lists all of them, grouped by machine:
each card shows the agent's id (without the `@machine` its heading already
names), what it is (Claude Code, Codex, OpenCode, Antigravity, or a custom agent's command) and its
model if one is set. On a phone the cards are chips that wrap, one line each: a dot in the harness's
colour, the id and the model, with what it is in the card's tooltip. Below it, the folder card is
an inline folder browser for the selected agent (with `/cd`'s breadcrumbs, parent navigation, and
filtering, showing only the current level's subfolders). Each card's header names its current
choice. You can pick the agent and folder in any order without leaving the page or echoing
commands into the transcript (leaving any draft in the composer intact). Picking an agent folds the
agent cards away and picking a folder folds the folder browser away, each leaving its header with a
**Change** button to expand it again; switching the agent moves the folder browser to that agent's
root, and the status strip immediately offers that agent's model
and settings (such as account) switches. Or just type — the card marked **default** (on a phone, the
chip with the tick) is the agent that answers. The launcher goes away as soon as anything is said in the topic.

**+** waits on nothing. The page keeps what a new topic offers — the agent list, each agent's
starting folder and every folder listed since — across reloads, and draws the new topic from it at
once, with its row at the top of the list; the topic is opened on the gateway in the background
meanwhile. An agent or folder picked before it is open goes to it before anything else does, and a
message sent by then shows at once and goes out as soon as the topic exists. You can start several
new topics: each keeps its own text, agent and folder, the agent and folder on the gateway and the
text in this browser. The topic being opened changes nothing you are doing: what you are typing,
the agent list and the folder you are in, a menu you opened and the tab in front stay as they are.
If the gateway cannot open one, its row says so; send again or tap the row to try again, or throw it
away with **Discard** in the row's menu. A new topic you leave with nothing
in it — nothing typed, no agent or folder picked, no message — is deleted, and **+** while one is in
front adds nothing.

That copy is refreshed in the background once it is an hour old, and only by a page someone has
open: the gateway lists every agent's starting folder again at most once an hour, however many pages
ask, and lists nothing while none is open. A reloaded `config.yaml` sends the new agent list to open
pages at once. Only a folder never listed before is fetched when entered; the refresh button on the
agent card has the gateway list the agents and their folders again now (and forgets every folder the
page had), and the one on the folder card lists that folder again.

**Stopping it.** While a reply is streaming, **Stop** beside Send ends the turn
(`/stop`) — and the same goes for an agent that goes on by itself when background work ends
after its turn: the topic shows as running from then on, before it says anything. **Stop** also stays while
a [sub-agent](sub-agents.md#talking-to-a-sub-agent) the topic started is still working, after the topic's own turn has ended. While an agent process is up
behind the topic, the power button beside its title ends the process (`/kill`) — the
conversation is kept, and the next message picks up where it left off. Both simply
send the command, so a draft in the composer is left where it is.

**Narrow composer.** When the message box is too narrow to hold the text and its buttons side by side (620px or less of its own width, not the window's), the text takes the whole first row and the buttons go under it: attach at the left, the model, voice and send at the right. On a handset (640px and below) it is always the layout.

**Slash commands.** Typing `/` at the start of the composer opens a floating list of matching commands directly above it, each row showing the command and its description with the typed query highlighted — prefix matches first, then substring matches, scrolling when more than six match. Up and down arrows move the selection, **Enter** or **Tab** fills it, and **Esc** closes the list; once a complete command name is typed, **Enter** sends as usual. When a command takes options, following it with a space switches the panel to a single-row argument hint.

**Closing idle agents.** An agent process stays up after its turn until the daemon's idle
timeout reclaims it (the dim blue dot). Clicking the **Idle** counter in the status bar ends all
of them at once: it lists the topics it is about to close, asks, and then says which were closed.
Each conversation is kept, and the next message in a topic starts its agent again where
it left off. A topic that starts working in the meantime is left running, and starred topics are
closed like the rest. **Clear all topics** is an icon button beside Topics in the sidebar header.
Beside it, **Mark all read** clears every unread badge in the topic list and tells the daemon the
finished replies it had not seen have been read, as the Sessions view's button does for scheduled
runs; of those it takes only the failures that stand in the topic list. It is greyed out while there is
nothing to mark.

**Scheduled tasks.** **Scheduled** and **Sessions** open in the secondary sidebar on the right — beside
the topic list, not in its place — each from a button of its own on the right activity bar, so they can
stay open while you switch topics. **Scheduled** lists every task the gateway has registered — what
it runs, when it runs next, where its output goes, and how the last run ended. Above that list a
search box, with **Filter** and a sort inside it, narrows and orders it: the search matches the task's
name, its prompt or command, and its target; **Filter** holds **Status** — Running, Active, Paused,
and Ended (expired and done together) — and **Tags** (every tag in use, plus **Untagged**); the sort switches
between **Status** (the default), **Next run**, **Last run** and **Created**, either direction, and
a task with nothing to sort by stays last. The keyword, the filters and the sort are kept in this
browser, and **Showing N of M** with **Clear** says what survived. **Sessions** lists the
topics the runs opened, [one for every run](scheduled-tasks.md#a-topic-for-every-run-on-the-web-ui) or one a day; those topics are kept out of the main topic list, but for one that
needs you (below), so this is where they live, and tapping one opens it (its ⋯ holds **Star**, **Copy reference**, **Fork**, **End agent** and **Delete topic**, the
same menu a topic row has). A sub-agent a run opened is listed under that run, folded behind the
same count pill a topic's sub-agents are. The list groups this month's runs by day and
older ones by month, each header folding on its own and the choice kept in this browser — the newest
group and the one holding the topic on screen start open, and a folded header still says how many
replies are unread and whether a run is working or waiting on an answer. **Mark all read**, the
check icon in the panel's title while Sessions is open, clears every run's unread badge at once and
tells the daemon the replies it had not seen have been read.
A run — or a sub-agent under one — waiting on an answer puts an amber dot on the Sessions button (in the
right activity bar, and on the button that opens it while it is hidden — on a phone, in the topic header), beside
its row at the top of the topic list. A running task puts no dot anywhere: its row already pulses and says
so. Its list rows, header buttons and row menus are the topic sidebar's
own. Below 1024px it is a drawer that slides in from the right edge and never shows together with
the topic drawer on the left; the dimmed chat behind it is what closes it. It is closed by default;
a column left open on a wide screen comes back after a reload, and on a narrow screen it opens from
the clock each time. Opening a session or switching topics leaves it where it is. Drag its left
edge to resize it, double-click the edge for the default width; like any view it can also be moved
to the primary sidebar with its **⋯** button, and its clock moves to the left activity bar with it. A task is a row like a topic's: a state dot, the name, and one line under it
with what it is doing (a countdown, `running now`, or the state word), where it posts, how the last
run ended (red when it was not ok) and its tags. The cron expression, the next run in full, the
target and the run mode are on the row's hover card and on the task's page a tap opens. The page
holds the full prompt or command, the tag editor (the × on a tag removes it, the **+ tag** field,
saved with Enter, adds one), the topics its runs opened, and its recent runs, each with a link to
the topic it posted into; its **Edit** changes the task in place — see
[Scheduled tasks](scheduled-tasks.md). The row's ⋯ (a click, or Enter or Space with the focus on it) holds **Pause** or **Resume**, **Run now** and
**Edit** (both greyed while a run is in flight, with the reason) and **Delete**, which asks once,
like deleting a topic. The **+** in the panel's head adds a task on the same form **Edit** uses —
or ask an agent in a topic, which registers one the same way. When a prompt set to run **In its topic** would come back
to it [long after the last turn](scheduled-tasks.md#when-the-next-run-is-a-long-way-off), the form says that this costs
more; it is saved all the same. A task an agent gave a reason for keeping there has that reason on its page.

**Notifications**, the bell on the right activity bar, collects what is worth a look but waits on
no one: for now the skill library's searches that found nothing and the searches whose hits nobody
opened (see [skills](skills.md#finding-a-skill-the-skills-tool)). The bell counts what this browser has not
shown yet, on its own button only: the toggle that opens the right side, and the phone's header
button, keep their dot for what is waiting on you. Opening the view counts everything in it as
seen, and what was new keeps a dot until you close it; the first time a browser loads the page,
what is already listed counts as seen. The list is read again every five minutes while the page is
in front, when you come back to the tab, and with the refresh button in its title.

**What needs you.** Every topic waiting on you moves to the top of the list, its title in green, in
up to three sections, each headed with how many it holds: **Needs your decision** (amber dot: a
question, a permission request, or a plan waiting for your go-ahead, below), **Failed** (red dot)
and **Finished, to read** (green dot). The second line of a row says what it needs: the command a
permission request wants to run, the question, or the first line of a finished reply, which is
usually the conclusion. A finished reply and a failed turn go back to their place once they have
been on screen; a topic behind a file or a settings tab is not on screen. A question stays in its
section until it is answered, even with its topic open.
When an unanswered question, permission request or form scrolls out of view — or sits above the
messages currently loaded — a bar stays fixed above the composer showing how many items are waiting
and the first line of the oldest one. Clicking it jumps straight to that card (loading older pages
first if needed) and cycles through the rest when there is more than one; the bar hides on its own
whenever every unanswered card is in view. Button-only confirmations (permissions, forms, relays)
stay waiting even if you type another message into the topic, until you tap a button or the card
closes.

The number on **Topics**, on the phone's menu button and in front of the page's title counts the
first two sections only: a result to read can wait. A reply given while the topic's own sub-agents
still work is not the end yet, so the topic stays under **Running** until they are done.

A session of a [scheduled task](scheduled-tasks.md) stands in the first two sections as well, with a
clock in front of its title, when it asks you something, waits for your go-ahead or failed; so does
a sub-agent of one that asks. Of a task's failures only the latest is listed; the earlier ones are
under **Sessions**, and do not come up when you have read it. It is counted with the rest, its menu
and swipe are the same, and once you have answered or read it, it is gone from this list. Its
finished results are never listed here, only under **Sessions**.

A sub-agent's topic is not one of these: its finished replies and failures are the news of the
agent that opened it, so it is never moved up, and its finished turn keeps the ordinary idle/online
dot instead of the green one. Its questions (amber) and its work (blue) are unchanged, and the
topic that started it is what turns green when the answer is waiting for you.

Below that group, a topic with no title yet comes first, under **New** — a new conversation is where
you are about to work — and the rest is ordered by what each topic is doing: **Running**, then
**Idle** (an agent that is up with nothing to do), then **Iterations** (those not stopped, at work or idle,
with their number), then **Stopped** (no agent process). An iteration's
row says how many tasks are done out of all and the most pressing thing about it: how many wait for you,
what is stuck, the task under way, or when it goes on; its agent, machine and directory are in the
tooltip. A starred topic
and an [iteration](iterations.md) are among them while their agent is up, something
under them is at work, or they need you (including a finished iteration you have not opened or marked read
yet, which waits under **Done to review** even when it had no main agent); once stopped and read they are
on their own page only, **Starred** or **Iterations**, until they run again. Searching or filtering the list still finds them, and one you have
open stays while you are in it. **Idle** and **Stopped** are in the
order of the time on their rows, the latest first, and a topic moves by itself when its turn ends or its
agent is ended. Starred topics come first in every section, the ones that need you included. A
[fork](chat-commands.md#forking-a-topic-fork) stands below the topic it was made from while both belong in
the same place, and in its own section otherwise. In **Idle** and **Stopped** a topic and the forks below
it move together, to where the latest time among them belongs: a fork that has just finished brings its
source up with it, and each row still says its own time. A sub-agent's topic that finishes does not. The
directory menu a new topic shows
after you pick its agent is not one of these: it is a control for your own next step rather than
something an agent is blocked on, so a topic you leave half set up keeps its place and sends no
notification.
[Sub-agent](sub-agents.md) topics are folded under the topic that opened
them — tap the count to open them — and a topic whose sub-agents are still working is shown as
working itself, even between its own turns. They move up only for a question of their own — the
agent that opened them reads the rest. A link to a topic in a
reply opens it in place, and pressing Back returns to the topic you came from; switching from the
topic list does not add a Back step.

**Waiting for your go-ahead.** Many agents lay out a plan, end with something like *say "go ahead"
and I start*, and wait. To the list that is a finished reply like any other, gone from the top once
you have read it. Name the words you use and such a topic waits as a decision instead, until you
answer it:

```yaml
platforms:
  web:
    decide: ["Go ahead", "As recommended, go ahead"]   # up to 6, each a button; default empty = off
```

It is off until you set it, and then no reply is read for it. `/reload` applies a change.

- **What counts.** Only the last 320 characters of a finished reply are read, and only literally:
  *say* or *reply* (in Chinese 说, 回, 复) followed closely, in the same sentence, by one of your
  words. A sentence that says it is not needed (没, 别, 不用, 不必, 不要, 不需要, 无需, 无须, 未 before
  the verb, or with a pronoun or adverb like 跟我, 你 or 再 between them) does not count, nor does one
  that only mentions the word. No model judges it, so an agent that asks some other way is not caught;
  ask it, in your own instructions, to end a plan with your word.
- **Where it shows.** The topic sits under **Needs your decision**, with the sentence before the
  request as its second line, and reading it changes nothing. Under the reply is a card with a
  button for each word and **Not now**. A word is sent as your own message, exactly as if you had
  typed it; to answer anything else, type it. **Not now** starts nothing and only takes the topic
  out of the section. **Next** goes to the next topic waiting, decisions first, then failures, and
  stays under the reply after a go-ahead; it is also the command **Next topic waiting for you** in
  the command palette.
- **When it ends.** When a new turn starts in the topic, or with **Not now**. A gateway restart keeps
  it. One untouched for three days folds under a line such as **2 older** at the end of the section
  and is no longer counted.
- A sub-agent's plan is its parent agent's to answer and is never listed here; a scheduled run's is,
  and under [Sessions](scheduled-tasks.md) too.

**Low attention.** With several agents working at once the list keeps moving: every running
topic's dot pulses, and its unread count climbs in a bright blue pill with each message. Turn on
**Low attention** in the status bar and that stops: a running
topic's dot stays bright blue but holds still, and unread counts turn grey. A question waiting on
you (its amber dot still pulses), a proposal, a failed turn and a reply you have not read still move to the
top in green, so they are the only things that stand out. The setting is kept in this browser
only. **Theme** (`System` / `Dark` / `Light`, applied before first paint and shared with the code
viewer and syntax highlighting) and **Language** (`English` / `简体中文`, switched in place without
reloading) are also toggled directly in the status bar alongside **Notifications** and **Close
idle**; **Settings** and **Skills** live in the activity bar, and **Clear all topics** is an icon
button beside Topics in the sidebar header.

**Code in a reply.** Every code block has a bar naming its language, with **Wrap** (long lines
break inside the block instead of scrolling sideways) and **Copy** (the code exactly as written,
with a check mark for a moment). Once a message has stopped changing its code is coloured with the
same grammars as the file viewer; the message a running turn is still writing stays plain until a
newer message follows it or the turn ends. A `diff` or `patch` block shows added lines green,
removed lines red and hunk headers blue as it streams in. A block indented under a list item is a
block there, not a line of code text. A table scrolls sideways inside its own frame on a narrow
screen, a `|` inside a cell's `` `code` `` (or written `\|`) no longer splits the cell, and
`- [ ]` / `- [x]` items show as boxes, unticked and ticked — read-only, since ticking one would
tell the agent nothing.

**Tool calls, folded and in full.** While a run of tools is in progress, its header shows a spinner,
**Working**, what has finished so far, and a live elapsed timer at the end of the line, with the step
being taken in view below (a single in-progress step shows the spinner and live timer beside its row).
Once the run finishes, it settles into one line — **Done** read 2 files, ran 3 commands · 12s — with any
failed count in red and the completion time at the end of the line (a run of one call stays that row with
its completion time). Click the line to see every call, a row each, and again to fold it. A command the
agent said the purpose of (Claude Code and Antigravity do) shows that instead of the command; the others
show the command itself. Click a row to read the whole command — up to 2000 characters, where a chat app
gets the first 40 (`tools.previewLimit`); its ✓ and duration always stay visible. **Show all** beside the
time opens every row, including the ones the agent adds after you press it.

**Copy and quote under the newest reply.** Once the turn is over, the last reply keeps the two buttons
beside its time; every other message has them in the bar that hovering or tapping it brings up.

**The agent's thinking, folded.** When the agent thinks out loud before it acts — what its harness
sends as thought (Claude Code's extended thinking, and any other ACP agent that reports one) — it is
a row of the tool bubble too, marked **Thought** with a light bulb, in the order it came: thinking,
then the call it led to. It is folded to one line like a tool, and grows as the agent goes on; click
it to read the whole of it. A long one keeps its last 16 KB. A subagent's thinking is left out, as
its reply is. Only the web UI shows it: a chat app gets exactly the messages it got before, and
neither the conversation library nor an agent reading the topic back (`fetch-messages`) sees it.

**Subagents, in a bar above the message box.** When the agent starts subagents of its own —
Claude Code's Agent tool, in the foreground or the background — their tool calls stay out of the
agent's tool bubble, and the agent's reply is no longer split wherever a subagent happened to run
a tool. The transcript keeps one line where they started — **Started 3 subagents**, or the name of one
started alone — which also says how many **failed** or were **interrupted**: stopped, or cut off with
the process they ran in, by a restart of the gateway say. Subagents started one right after another
share a line, with the time of the first. Which they are is in a bar behind the top of the message box,
which stays folded to one line — **2 subagents running, 5 in all**, or **… all ended** once none is —
and opens upward into a list of every subagent in the topic, newest first, scrolling on its own so the
message box stays in view. A row has a mark for its state, the name, what it is doing now (what the
agent said the call is for, or else the tool) and how long it has taken. Tap a row to see how many tools
it ran and each call, and a call to read it in full; tapping the line in the transcript opens the bar on
its subagents. Each subagent is marked done the moment it finishes, not when the agent's turn ends,
so a background one that finished early does not read as running while its siblings work.
A subagent is one row however it was drawn: one that ran so many tools its calls went
on in another message, or one the agent picked up again later — which puts it back to running
until it is done again. Claude Code's adapter does not report the calls such a subagent makes after
that, so the row shows its state and time without them.
A chat platform gets the same thing as text: one message per subagent, `↳ {name}` on its first
line and its tools under it, edited as it goes. Only `claude` agents say which subagent ran a
tool; other harnesses' subagents still share the agent's bubble.

**Background tasks, in the same bar.** What a `claude` agent leaves running when it ends its turn —
a command it put in the background, a Monitor, a workflow — is listed there too, beside the
subagents: folded, the bar says how many are running (**2 running**); open, each task is a row with
its kind and how long it has run (counting while it runs), **Waiting** for work the agent will act on
when it ends (a workflow, a `sleep` timer), or how it ended. The stop button on a row stops that one task and nothing else — the
conversation and its other tasks go on. Tap a row to read its tokens, when it reports them, and the last 32 KB of its output, read from
the machine the agent runs on when you open it (a remote host's too, with no file window needed);
the page only ever names the task, never a file. The topic's row in the sidebar shows a small pulse
and how many are running while no turn is (**monitoring**); it needs nothing from you, so it is not
moved up. A topic with background work is not closed as idle, and an agent with a task or a
subagent still running is not restarted by a reload until it ends; a gateway restart waits for the tasks the
agent is waiting on, and for its answer to them, but not for a dev server or a watcher it left
running. A chat platform sees none of this: the agent's own report when a task ends arrives there as
it always did.

A command the gateway runs for the conversation is listed the same way, whatever the agent's
harness: a [scheduled](scheduled-tasks.md) `--bash` task that posts into this topic — most often one
an agent started with `schedule background` — is a row with a clock while its command runs, its
name, how long it has run and its time limit (**3m 05s / 1h 00m**). Opened, it shows the task's id,
the machine and the command; its output is posted into the conversation when it ends, which is also
when the agent is woken with it. **Stop** ends that run: it is recorded as stopped from the web UI,
and nothing is posted and no agent is woken — you are the one who stopped it. Where the run leaves a
[quiet copy](scheduled-tasks.md#a-topic-for-every-run-on-the-web-ui) under **Sessions**, that says the
same, with the output up to then.

**Sub-agent traffic.** A bubble that is about a sub-agent rather than a reply is marked at its
top with **Sub-agent task** or **Sub-agent report**, and gets a rail in a colour of its own. A
task is the hand-off: the card that asks you to start the sub-agents, the record of what started,
and the task text a sub-agent's topic is handed (the message opening `↳ From …`, and every
`task-send` after it). A report is the folded `🔔` card the agent that opened the sub-agents is
told with — one row per sub-agent, folded and opened exactly like a tool bubble — or the reply a
`task-send --forward` carries into a topic, folded the same way. The mark travels
with the message, so a reload and a daemon restart keep it; a chat platform shows the same text
unmarked. A task text longer than about twelve lines is cut there, with **Show all** under it. The card
that asks you to start sub-agents never is.

**Quoting a selection.** Select text inside a message and a small bar appears next to it with
**Quote** and **Copy**: Quote puts the selection into the composer as a `>` quote, Copy copies just
the selected text. It shows once the selection settles — when the mouse button is released, or when
you stop dragging the handles on a phone, where it sits below the selection to stay clear of the
phone's own copy bar. A selection that spans two messages gets no bar. On a phone a long press is
left to the phone's own text selection; the rest of a message's actions are on the bar a tap on the
message reveals. Right-clicking a message still opens its full menu on a computer.

**Copying a link.** On a phone, hold a finger on any link in a message — a web address, a file the agent
sent, another topic — and a sheet offers **Copy link** and **Open** (**Download** for a file with no
preview). A tap still opens it. On a computer, right-click the link: **Copy link** is at the top of the
message's menu. A web address in a message you sent is a link as well. The address of a file or a topic
opens only for someone who can log in to this page. A link to a file that is only on the agent's machine
cannot be opened from here, so it is shown as text with the file's path after it.

**Rewinding a turn.** On `claude` and `codex` topics, the message action bar on the opening user
message of each rewindable turn includes a **Rewind** button (disabled while a turn is running).
Confirming removes that turn and later messages from the transcript and places the prompt text back
in the composer without reverting files on disk — see [`/rewind`](chat-commands.md#rewinding-a-conversation-rewind).

**Side questions.** A [`/btw`](chat-commands.md#side-questions-btw) and its answer stay out of the
transcript, so an answer that lands in the middle of a reply still streaming does not read as that
reply's next paragraph. Where you asked, the transcript keeps one line — **BTW**, the question, and
*Waiting…* or *Answer* — and the answer is read in a card over the composer that opens as soon as
you send the question and follows the answer as it is written. × or Escape puts the card away (it
stays shut while the rest of that answer arrives); the line opens it again. An answer from before
this version, or one whose question is no longer in the topic, is still drawn in the transcript,
marked **Side question** with a dashed rail.

**A question the agent takes back.** An agent can find that it no longer needs your answer: what it was
waiting for came out by itself. The card then closes at once and reads **No longer needed**, for a
question, a form and a permission request alike, and the agent goes on. A permission request taken back
counts as not given. If you were filling in a form, what you had typed stays on its card, a line per
field, for you to select and copy. It was not sent to anyone and is only in this page: reloading
clears it. A field the agent marked as a password is not kept. The card closes the same way when the
agent's process ends before you answered (it crashed, or its host went down). The turn then fails, and
**Retry** or your next message starts the agent again.

**A message to another topic.** When an agent wants to [send another topic something](conversation-history.md#sending-to-another-session)
and that waits for your yes, a card shows where it goes (tap the name to look there) and the message, folded past six
lines on your screen. Only its **Send** button sends it; what you type meanwhile goes to the agent as usual. The buttons
go once you tap, and the card then says how it ended: **Sent**, once it has arrived there, **Cancelled**, **Timed out, not
sent**, or **Could not be sent** and why. It reads **Not sent** when the gateway restarted before you tapped.

**Pictures.** Paste a screenshot (Ctrl-V) or attach one and it shows as a thumbnail in the
composer, with an × to take it back off the message. Once sent, your message shows it too, and a
tap fills the screen with it. Inside the full-screen viewer, pinch or scroll to zoom around the
focal point, drag to pan once zoomed, double-tap or double-click to toggle between fit-to-screen
and 2.5×, or use `+`, `-` and `0` on a keyboard; tap or click outside the image (or anywhere while
unzoomed), press `Esc`, use the close button, or press the phone's back button to close it. The gateway keeps that copy on its disk, so the picture is still
there after a restart — for 30 days, among the newest 200 files the page has shown. Past either, the
message keeps the picture's name but not the picture.

A picture over 300 KB is shrunk in the browser before it is sent: it is fitted to about 3.1
megapixels — 2048×1536 at 4:3, which is what a model can use of a photo, with a 4096 px cap on
one side for a panorama — and the quality is taken as high as still fits under 300 KB, so a phone
photo uploads in a moment and the agent still sees it in full. A common phone screenshot keeps
its own size or comes out close to it, so its text stays the size it was. JPEG, PNG and HEIC all
go out as WebP where the browser can write it, as JPEG where it cannot; a GIF keeps its animation
and is sent as it is, and a picture the browser cannot decode is sent untouched. Re-encoding
drops the camera's EXIF data, location included.

**Reading a file without downloading it.** When the agent sends a Markdown file, a log, a
CSV or a source file, click its name and it opens in a window over the conversation; **Download**
beside the name saves it as before. Markdown is rendered like a reply, with headings, tables and
code blocks; anything else opens in a code view with syntax highlighting and line numbers, wrapping
on a phone — a browser that could not load the editor shows the same text plain. An `.html` or
`.svg` file is shown as its source and is never run. A file over 512 KB shows its first 512 KB and says so, and the **Download** link
in the window's bar fetches the whole file; **Copy link** is beside it. PDFs, office documents and other binary files have no
preview and stay downloads. Preview lasts as long as the download link does — through restarts,
for 30 days; once the file is gone, the message keeps a plain link. Cancelling a download
mid-transfer closes the file on the gateway immediately rather than holding it open.

**An agent reading a file the page shows.** Paste a file's link (**Copy link**) into a message, in
any topic, and the file goes to the agent with it, as if you had attached it: its name appears under
your message. The link itself goes, since the agent could only try to open it: with a line to itself it
leaves nothing, in a sentence it leaves the file's name. The address in front does not matter, so there
is nothing to set up when the page moves to another one. Up to 10 files a message; a link the page no
longer serves stays a link, and so does one in a `/btw` or in an answer to a question, which are
words only. For a link it comes across by itself, an agent has a command, because the page's
file links (`…/f/<id>`) sit behind its login — and, deployed, behind whatever access proxy guards the page — so an agent that runs `curl`
on one gets a login page. `fleetherd fetch-file <link>` has the gateway hand the file over instead,
onto the agent's own machine (a host's agent gets it on that host), and prints where it went: by
default the attachments directory, or `-o <path>`. It reaches only a file shown in that topic, a
topic it sits under, or a sub-task it opened — one the agent sent there, a picture you sent, or a
link you pasted into a message, never one an agent merely quoted — up to the attachment size limit
(25 MB). Like the links themselves, it keeps working across restarts, for 30 days after the file
was sent and among the page's newest 200 files.

**Built for a bad connection.** Replies are sent when they settle rather than on
every keystroke of the stream, everything on the wire is compressed, and a dropped
connection resumes from where it left off instead of re-downloading the
conversation. In a 30-second streamed answer that is 13 updates collapsed to 3, at
about a quarter of the bytes. The page itself is downloaded once per version: a reload
only asks the daemon whether it changed, and the first reload after an upgrade gets the
new one. A tab you are not looking at stops receiving after 15 seconds and catches up
the moment you come back to it, and going back to a topic you just left fetches only
what was said since. Every topic that needs you — green in the sidebar, and a scheduled run
or a sub-agent that has finished or is asking — is fetched in the background before you open
it, in the order the sidebar lists them, and kept in the browser, so tapping it shows its
latest state at once — after a reload too, and for a topic you left while it was still
working. Anything that changes in it afterwards, an edit included, has it fetched again. Attached files go up as they are, not in a text encoding a third
larger. Sends carry a nonce, so the page retries safely on a
link that drops them. A send that gets no answer at all does not stay grey: after 15
seconds (longer for a big attachment, up to 5 minutes) it turns red with **Retry**,
**Copy** and **Discard**. A message that is still grey after that has not left the
browser.

**Nothing you typed is lost to a dropped connection.** A message is written down in the
browser the moment you send it and kept until the daemon has it, so a reload — including
the one an expired Cloudflare Access session forces on you — brings it back under the
conversation instead of losing it. If the page went away before the daemon answered, the
message says it is not confirmed until the page has checked; if the daemon never got it,
it turns red with **Retry**. Retry after a reload works for text; a message that carried
files offers **Copy** and **Discard**, because the files themselves are not kept. The
composer's draft is saved too, a second after you stop typing.

**When your sign-in runs out, the page asks for it again.** A sign-in lasts a week, counted
from the last time the page was loaded, so a page left open longer outlives it. The next thing
you do there that needs the gateway — send, star, save, open the settings — brings up the login
page. Enter the token and you are back in the same topic, with everything you had typed and not
saved still in place. What was refused has not been done: a message waits with **Retry**,
anything else you do again. With [single sign-on](#single-sign-on) and no token, the login page
has a **Reload** button instead, and text you had not saved in an editor does not survive a reload.

## Skills

**Skills** in the **⚙ Menu** at the bottom of the topic list opens the gateway's managed skills — the ones every
agent is given (see [Skills the gateway keeps](skills.md)). The page lists each skill with its
status (active, expired or archived), whether it is pinned and when it was last used. **New**
creates one; opening a skill shows its files, a `SKILL.md` editor and every recorded change, and
**Delete** archives it rather than removing it — **Restore** brings it back. Saving `SKILL.md`
or any other file of the skill carries the version the page read, so a file changed elsewhere since
is not overwritten: the save is refused, and your text stays in the editor. A new file is refused at
a path that already has one.
The page writes through the same store as `fleetherd skills`, and an archive made here still tells
the conversation that created the skill.

When the gateway refuses something you do here, the page shows the reason it gives — for a skill you have
open, under the bar with **Save**, however far down you have scrolled — and what you typed
stays where it is. "Could not reach the daemon" is kept for when it did not answer.

The name is what an agent is told in a chat, so every row and the skill's own page carry a copy
button for it; Enter or Space presses it when it has the focus. The window keeps the list it last drew in this browser: the next open shows it at once and asks the
daemon again behind it, and the list is redrawn only if the answer changed. A failure behind it
says nothing; the refresh button in the window's header asks by hand and reports one.

**Unsaved text** in a skill's editor is not replaced by what is read again. The refresh button on the
skill's page, **Pin** and **Unpin**, **Restore this version**, and a click on the same skill in the list
bring the files, the history and the pin up to date and leave the text as it is, still unsaved; so does a
save, for what you typed while it was on its way. Opening another file, or **New file**, asks first:
**Discard changes** throws it away, **Cancel** keeps it. If `SKILL.md` was changed meanwhile, saving is
still refused; **Discard** beside the editor then shows the newer text. With nothing unsaved, each of
these simply reads the latest.

## Changes

**Changes**, on the right activity bar (opened with the button at the top-right corner of the editor
area; on a phone, the toggle at the right end of the topic header), follows you from topic to topic.
It is read-only: it lists what changed, shows a diff, and takes comments into the composer — nothing
here stages, commits or discards, because an agent is usually working in that repository at the
same time.

The top switch chooses between **This topic** (the default) and **Repository**, and remembers your
last choice. **This topic** lists the topic's changed turns newest first (skipping turns that
changed nothing), interleaved chronologically with turns from its direct and indirect sub-agents
(including plugin child topics such as iteration work topics): each section starts with the user
prompt excerpt, timestamp, file count, line totals, and a button to jump to that message in the
conversation, followed by files grouped by directory (with directory name, branch, and
**Committed** or **Removed** tags when applicable). Sections from a sub-agent show its topic title
in the header — click it to open that topic (if the sub-agent topic was already deleted, its title
is shown as plain text while its recorded changes remain readable). The list shows the 30 most
recent turns first, with a **More** button to load older ones. The latest turn is expanded and
earlier turns stay folded until you click them, loading their file list on demand. While a turn is
running, a quiet note at the top says changes will appear when it finishes, and the new turn appears
automatically once it ends. If the topic has no recorded changes yet, a short empty state offers a
button to switch to **Repository**. Clicking a file opens that turn's diff (and on a phone, going
back returns to your previous scroll position in the list). The badge on the **Changes** quick-tool
button counts only the current topic's own most recent changed turn (hidden when zero).

**Repository** opens the repository the topic's working directory sits in, with three comparisons
and the history. **Working** is the working tree against `HEAD`,
untracked files included; **Branch** is the working tree against the merge base of `HEAD` and a base
branch, so committed and uncommitted work read together; **Committed** is `HEAD` against that merge
base. The base starts at the repository's default branch (`origin/HEAD`, else `main` or `master`)
and can be changed in the picker. A repository with no commits works too. Every path is relative to
the repository root, also when the topic's directory is a subdirectory of it. A directory the agent
just created is listed file by file; where there are too many untracked files to count them all, a
row says the counts were not read rather than showing `+0 −0`.

**Commits** lists the history itself: each commit with its short sha, subject, author and how long
ago. **Load more** pages further back. Opening one shows its message — the body folded away until
you ask for it — and the files it changed; **← Commits** goes back, and **Refresh** re-reads the
list. A file opened there is read from that commit and not from the working tree, and a line
comment made on it carries the short sha beside the file and lines, so an agent cannot take it for
a remark about today's file. The base picker belongs to the three comparisons and is not shown in
**Commits**.

An empty comparison says which one is empty and what it was compared against, and offers **See
commits** rather than leaving the right half of the window blank; a directory that is not inside a
repository says so in the middle of the window instead of reading as a failed request. A comparison
reports no changes only when its status was read completely: if the status request fails, only the
error notice is shown; if the change list is truncated, only the truncation warning is shown
(alongside any partial files returned), without saying there are no changes. On a wide
window the first file of a comparison opens by itself; a turn's own changes and a phone's list wait
to be picked, because a phone's two columns are stacked there and an opened file would push the
list out of sight.

Clicking a file shows its diff — one column or two, from the button in the bar; a phone opens on one
column. Selecting lines in the diff offers **Comment**; the file, the line range, which side of the
diff they came from, the selected lines in a code block and your comment are inserted into the
composer, where you can edit them and send when you are ready. Several comments accumulate. Nothing
is sent from the window. A browser where the code view is unavailable gets the plain patch with
added and removed lines coloured instead; there is no line selection in that mode, so **Comment** is
not offered.

The list refreshes when a turn in the topic ends, so it follows what the agent just did. Each row
has an **Edit** button when the page also has a file editor; it opens that file by its absolute
path. The editor applies its own workspace fence, so a file outside the topic's directory may still
be refused there.

## History

The topic list has two tabs at its top: **Topics** and **History**. History lists every
conversation the gateway has recorded — whichever agent and platform it ran on. It is the same
library `fleetherd sessions list/search/read` reads. Each row (and the header while viewing a topic or a History conversation) also offers a copy button that copies `<title> (#<id>)` — or `<title> (<instance>:main/<id>)` for an active topic — so you can hand any conversation straight to an agent.

A row says the title, the agent, the platform, when it was last active and how many messages it
holds. **Load older conversations** pages further back — as far as the gateway has been recording.
Typing in the search field and pressing Enter searches every conversation at once; clearing the
field puts the list back. Opening a search result jumps to the matched message and highlights each
search term separately (reusing the open tab when you pick another hit in the same conversation);
if the hit falls outside the 500-message window, the truncation notice stays shown without
selecting another message. The list is read again each time you open the tab.

Clicking a row opens the conversation where a topic is read, drawn the same way: your messages,
the agent's replies with their formatting, tool calls folded into lines. It is read-only — the
composer is replaced by a line saying why nothing can be sent: the conversation may have run on
another platform, or its topic may have been cleared from this page. If it is still a topic here,
**Open the topic** switches to it. A long conversation is cut at 500 messages and says so beside
the last one shown: what you are reading is part of the conversation, not all of it. The library
keeps less than a topic did — a run of tool calls is one line, and there are no buttons, pictures
or timings.

**Close**, the **Topics** tab, or opening any topic puts the topic you were in back where you left
it. On a phone, picking a conversation closes the drawer; open it again and tap **Topics** to go
back. Neither the tab nor the conversation is remembered: a reload opens on Topics, on the topic in
the address.

## A turn's changes

When a topic works in a git work tree, each turn records what it changed: a snapshot of the
work tree is taken just before the agent is asked and another when the turn ends, and the reply
ends with a line — `3 files changed +12 -4`. A turn that changed nothing gets no line.
Tapping it opens that turn's diff, file by file,
in the git window; the list is also how you get from "something changed" to the file that did.

**Open Diff Side-by-Side**, at the end of that line, opens each changed file as a diff tab beside the
conversation, the first 8 of them. Opening another turn of the same topic adds its tabs to that diff
pane instead of splitting another column; on layouts where splitting is disabled, the tabs open in
the current group. When a turn changed more, a line under the button says how many of
how many were opened; the rest are in [Changes](#changes), under **Commits** if the agent has committed
them, as they are now rather than as that turn left them. When the list of files cannot be read, because the
machine is unreachable or the record is gone, the same place says that nothing was opened and gives the
gateway's reason where there is one; press the button again to retry.

The snapshots are the daemon's own, under `~/.fleetherd/snapshots/<hash of the repository root>`
on the machine the agent runs on, and the project's `.git` is never touched. `.gitignore` decides
what a snapshot takes, with git's own exception: a file a snapshot has already recorded stays in
it even if it is ignored afterwards. A topic keeps its last 50 turns, across restarts; older ones
are deleted and their objects pruned. A turn can still be opened after the directory it worked in was
deleted, such as a git worktree removed once its branch was merged.

It can also be opened after the topic moved to an agent on another machine: a turn is read on the
machine it ran on. If that machine does not answer within ten seconds, or is no longer in the
gateway's configuration, the page says which machine it is.

The first snapshot has three seconds. A snapshot that fails, or a turn slower than that to get
going, simply has no entry — the turn itself is never delayed past that or failed. Only turns
on the web UI are recorded: a chat reply has nowhere to put a diff, and a directory that is not
a git work tree has nothing to compare.

Two topics working in the **same directory** at the same time see each other's edits: each one's
diff is "the work tree before my prompt" against "the work tree after", so an edit the other made
in between is in both. Two chats on one project at once is the one case this does not separate.

## Notifications

**Notifications** in the **⚙ Menu** at the bottom of the topic list turns on push notifications
for this device. The browser asks for permission once. After that the device is notified even when the
page is closed or the phone is locked. Tapping a notification opens the topic at its last line, in
the page that is already open if there is one. The topic is
fetched into the browser when the notification arrives, so it opens on the reply at once.

What notifies: any topic that starts needing you — for a sub-agent's topic, only a question of its
own. A topic you are reading when it happens does not notify, nor does a reply given while
the topic's sub-agents still work. The title says what is asked and in which topic (**Needs your
decision**, **Needs your approval**, **Question for you**, **Form to fill in**, **Failed**, **Done**), the text is the
thing itself: the command, the question with its choices, the reason, the conclusion. Notifications
have no buttons: a permission is only ever given in the page, where the whole command shows. Turn it
on in each browser where you want notifications, and off the same way.

- Chrome, Edge and Firefox on desktop and Android. On iPhone and iPad, only after **Add to Home
  Screen** (iOS 16.4 or later), opened from the home-screen icon.
- The page has to be served over HTTPS (or from `localhost`). A plain `http://` address on the
  network cannot ask for notifications.
- Notifications go through the browser maker's push service (Google, Mozilla or Apple). The
  gateway needs to reach it over HTTPS. The content is encrypted for your device, and is only the
  topic's name and one line.
- The key and the devices are kept in `~/.config/fleetherd/webui-push-<instance>/`. Deleting the
  directory forgets every device, and each one has to turn notifications on again.
- If file permissions prevent creating that directory or reading or writing `vapid.json`, the
  gateway still starts and the web UI works normally, with push notifications unavailable
  (`GET /api/push` reports `enabled: false`) and the reason logged at startup. Existing keys and
  subscriptions are kept untouched; fix the permissions and restart the gateway to restore
  notifications with the same key.

## Terminal

Turned on, the project's tools beside the conversation gain **Terminal**, which
opens a real shell on the machine the daemon runs on — so you can drive *any*
coding-agent CLI, TUI and all, from the same page. It is a panel at the bottom of
the conversation, half the chat tall to begin with: the transcript and the
composer stay on screen and usable, and the divider above it drags to whatever
height you want (the arrow keys work too, a double-click goes back to half). That
height is kept in the browser and comes back after a reload. It is one panel per
topic, and its two buttons mean different things: minimize parks it while
everything keeps running and stays attached — switch to another topic and back
and it is the same terminal, not a reconnect — and close ends the session for
good. The topic list marks which topics have a terminal open. The daemon does not
implement a terminal: it proxies, behind the same login, to a
[`ttyd`](https://github.com/tsl0922/ttyd) you run on a unix socket. Off unless you
ask for it.

```yaml
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}
    terminal:
      enabled: true
      socket: ~/.config/fleetherd/webui-term-web.sock   # where your ttyd listens
      # Optional: how to END a session. Without it the window has no close button,
      # only minimize — because what holds a session open on the far side is your
      # arrangement, not this daemon's. argv, never a shell string.
      endCommand: ["tmux", "-L", "aa-web", "kill-session", "-t", "=aa-{topic}"]
```

```bash
# The other half, which is not this package's job to run. The wrapper should put the
# session in tmux — otherwise closing the tab kills whatever was running in it.
printf '#!/bin/sh\nexec tmux -L aa-web new -A -s "aa-$1"\n' > /usr/local/bin/aa-terminal.sh
chmod +x /usr/local/bin/aa-terminal.sh
ttyd -i ~/.config/fleetherd/webui-term-web.sock -b /term -W -a -O \
     -T xterm-256color /usr/local/bin/aa-terminal.sh
```

**What the wrapper is handed.** `-a` makes ttyd pass every `arg` in the terminal's URL to the
wrapper as an argument, in order. A topic's terminal is `term/?arg=<topic id>`, so `$1` is the topic.
The [file window](#files)'s **Open in terminal** opens a new tab in the active topic's terminal
panel at `term/?arg=<topic id>&arg=<machine>&arg=<directory>&tab=<tab id>`: `$2` is the machine
(`local`, the gateway's own, or a host id from `hosts:`) and `$3` the directory, absolute on that
machine. The gateway does not know what runs behind the terminal, so doing something with `$2` and
`$3` is the wrapper's job. The one above ignores them and attaches to the topic's session. This one
opens the directory — on the terminal's own machine with tmux's `-c`, on another over `ssh -t`
(here assuming an ssh alias named like each host id) — in a session of its own, so a directory tab
never attaches to the topic's main one:

```sh
#!/bin/sh
# $1 topic id; $2 machine and $3 directory only for "Open in terminal".
topic=$1 host=$2 dir=$3
[ -n "$dir" ] || exec tmux -L aa-web new -A -s "aa-$topic"
# One session per machine and directory, never the topic's own.
name="aa-$topic-$(printf '%s:%s' "$host" "$dir" | cksum | cut -d' ' -f1)"
# `local` is the gateway's machine: the terminal's too when ttyd runs beside the gateway.
if [ "$host" = local ]; then
  exec tmux -L aa-web new -A -s "$name" -c "$dir"
fi
# The remote shell parses the command again, so the directory is quoted for it: ' becomes '\''.
q=$(printf '%s' "$dir" | sed "s/'/'\\\\''/g")
exec tmux -L aa-web new -A -s "$name" ssh -t "$host" "cd '$q' && exec \"\$SHELL\" -l"
```

With sessions named this way, write `endCommand`'s target as `=aa-{topic}`: the `=` makes tmux
match the name exactly, where a bare `aa-{topic}` also matches a directory session by its prefix
once the topic's own is gone.

## Files

Turned on, the left activity bar grows **Files** (on a phone, a tab of the left drawer's bottom
bar): a file browser and editor for the machines your agents run on — this one, and every host under
`hosts:`. A file you click opens in the editor area at once, or comes to the front if it is already
open there; a file is one tab however many topics open it, because a tab is the machine and the
path. Inside a git repository, changed files and directories carry git status badges (`M`, `A`, `?`,
etc.), from the repository the listed directory is in. Files up to 1 MiB of UTF-8 text are
editable; images (PNG, JPEG, GIF, WebP, up to 5 MiB) are shown, and anything else (binary, not
UTF-8, or over the limit) is named with a sentence saying why it cannot be edited here. Clicking an
image opens it in the same zoomable full-screen viewer. Markdown has
a Preview tab.

**Where it is: following, or pinned.** The window's location is a machine and a directory, not a
topic. By default it follows: switching topic moves it to that topic's machine and working
directory, and opening folders inside that directory keeps it following. It pins itself — and then
stays put when you switch topic — once you switch machine, or go to a directory outside the active
topic's working directory (through the path bar, a bookmark, or `..` above it). The pin button says
which it is: while pinned, a click unpins and goes back to the active topic's directory; while
following, a click pins it where it is. Each machine remembers its last location, the folders you
had open, and the directories you visited lately, in the browser.

- **Machine.** A menu of the machines that have something reachable — `local` is the gateway's own
  — each with a dot that is lit while it can be reached.
- **`..`** A `..` row at the top of the list, `Alt+↑`, and `Backspace` while the tree has focus go
  up one directory. At the edge of what the window may reach the row is disabled and says why: to go
  further, add the directory to `roots`.
- **Path bar.** A breadcrumb you can click; the middle folds to `…` when it is narrow, and
  ancestors out of reach are disabled. Clicking its empty part or the pencil, or `Ctrl+L`, turns it
  into a box with directory completion: Enter goes there (a file opens in the editor, and its folder
  becomes the location), Esc puts the breadcrumb back. A pasted absolute path or `~/…` works. Beside
  it, a button copies the path and a star bookmarks the folder.
- **Places.** One menu with the active topic's directory, your bookmarks (every machine's — one on
  another machine switches to it), this machine's recent directories, and its roots: the agents' and
  topics' directories there, the repositories they are in, and `roots`.
- **Bookmarks.** Folders and single files, in a section of their own above the tree; its heading
  folds it, and the browser remembers that. Bookmark from an entry's menu (below) or, for the folder
  you are in, the star. Clicking a bookmarked folder goes there, a bookmarked file opens, on whichever
  machine it is. A bookmark's own menu changes the name it is shown under, or removes it; renaming a
  file here takes its bookmark along. The same list is under **Files and folders** in the
  **Starred** view. They are kept by the gateway (`webui-bookmarks-<instance>.json` beside the topic
  list), so a phone and a desktop show the same ones; recent directories stay in each browser. A
  bookmark is a label, not a permission: opening one is checked like any other path.
- **Menus.** Right-click an entry, press the menu key on it, or use the `…` at the end of its row;
  on a phone, press and hold. A folder: open, bookmark, new topic here, open in terminal, new file,
  new folder, upload here, copy path, rename, delete. A file: open, download, bookmark, insert its
  path into the message, copy path, rename, delete. The empty area — or the `..` row, when the list
  fills the screen — has the ones for the folder you are in: new file, new folder, upload here,
  bookmark this folder, refresh. What cannot be used is left out: the terminal while it is off,
  the message box without a topic open, a new topic in a folder no agent's directory holds, and
  rename and delete on an agent's or a topic's own directory. **New topic here** starts one in that
  folder, with the agent whose directory holds it.
- **Upload** takes several files at once into the folder you asked on. A name already taken is asked
  about, for that file or for all the rest: replace it, keep both (`report (1).pdf`), or skip it.
  Progress shows above the tree, where it can be stopped, and a file that was refused is named with
  the reason. **Download** is one file at a time, never a folder. Either way a file is at most
  25 MiB, on every machine.
- **Search** finds file names under the current location — with `git ls-files` inside a
  repository, by a bounded walk elsewhere.
- **Open in terminal**, with the [terminal](#terminal) on as well and a topic open, opens a new tab
  in that topic's terminal panel handed the machine and the directory; what the terminal does with
  them is your wrapper's to decide (see [Terminal](#terminal)).

On a desktop the side bar holds a tree rooted at the location; going `..` re-roots it and keeps the
old root open as a folder in it. On a phone it is a one-level list — tap a folder to go in, the
`..` row or the breadcrumb to come back — under a header with the machine and a breadcrumb that
scrolls sideways.

Off unless you ask for it, and the reason is the same as the terminal's: a save is a write on that
machine, which is running commands by another route. What it can reach, on each machine, is the
working directory of every agent there and of every topic whose agent runs there, the git repository
each of those is in, plus `roots` — nothing else. That gives no more than the page already did:
anyone who can sign in could open a topic with any agent and `/cd` to its directory. Paths are
normalized and must land under one of those; a `..` that tries to climb out is refused.
**Symlinks inside those directories are followed**, so whatever a link points at can be edited
through it; that is deliberate, because a workspace laid out as links into mounted volumes is
normal, but it also means `roots` is as far as this is a boundary. The ceiling is the agent's own
tool access, which is why it is opt-in like the terminal.

Every save is checked: if the file changed on the machine since you opened it — its size, its
timestamp, or the SHA-256 of its bytes — the editor offers reload, overwrite or cancel instead of
quietly replacing someone else's work. The check happens immediately before the write and again
just before the file is replaced, but it is a check, not a lock: two saves landing in the same
instant can still overwrite each other. Saves keep the file's permissions, write through symlinks
rather than replacing them, and leave a BOM and a uniform CRLF or LF as they were, so opening and
saving a file you did not edit returns the same bytes. A file that mixes endings, or uses only CR,
cannot be held as it is by an editor: the window says above the editor which ending a save will
write instead of changing it quietly. An upload goes through the same check: it is written only
where there is no such file, unless you chose to replace it. Each write is logged with who, which
machine and which file.

Deleting always asks first, and cannot be undone. A folder is deleted only when it is empty —
otherwise the window says so and leaves it alone. Renaming or deleting something you have open with
unsaved changes, or a folder it is in, asks about those first; a renamed file's tab opens again under
the new name. An agent's or a topic's own directory is never renamed or deleted from here.

```yaml
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}
    files:
      enabled: true
      # Optional: directories reachable on every machine besides the agents' and
      # topics' working directories. Absolute, or ~/… in that machine's home.
      roots:
        - /srv/shared
```

The settings page can also edit the instructions every agent reads — the gateway's own and each
agent's on its machine — in this same editor, with its own switch, `instructions.enabled`; see
[Your instructions](instructions.md#editing-them-in-the-web-ui).

## How you use it

The page can keep a record of how it is used, so that you can see which parts get in your way. It is
off by default:

```yaml
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}
    usage:
      enabled: true
```

Restart the gateway, use the page for a week or two, then run this on the gateway's machine:

```bash
fleetherd usage --days 7
```

It lists what is used most and what was never used, what is slowest (a phone apart from a desktop),
what failed, and what looks awkward: a button pressed again and again, a panel opened and closed at
once, going back and forth between topics, searches that led nowhere, something tried again right
after it failed, the same steps over and over.

- **What is kept:** which button or command, when, how long it took, whether it worked, the topic's
  id, and whether it was a phone or a desktop (by the width of the window).
- **What is not:** messages, searches, file names, paths, the text on buttons, error messages.
- **Where:** `usage/` in the gateway's config directory, one file a day, for 90 days. Nothing is sent
  anywhere else.
- **On a bad network:** records are sent every 5 minutes at most and when you leave the page, a few KB at
  a time, and give way to your messages and to switching topics. What cannot be sent is dropped.
- Inside the terminal and plugin pages nothing is seen, only how long they were open.

## Exposing it

> [!WARNING]
> The default binds every interface and speaks plain HTTP, so the token is the
> only thing between your network and an agent with full tool access. Put a
> reverse proxy with TLS in front of it before exposing it beyond a network you
> control, or set `host: 127.0.0.1` and reach it over an SSH tunnel.
> If you do proxy it, turn response buffering **off** (`proxy_buffering off;` in
> nginx) — buffered server-sent events show nothing until the turn ends, and pass
> `Upgrade`/`Connection` through if you enable the terminal.
> Enabling the terminal moves that token from guarding *a conversation with an
> agent* to guarding *a shell*. Same ceiling, much shorter path.

## Single sign-on

When a token is not enough. One shared secret has no name on
it, never expires, and cannot be revoked for one person. If the page already sits
behind an identity-aware proxy — Cloudflare Access, Teleport's Application
Service — that proxy has authenticated a *person*, with SSO and MFA, and says so
in a JWT it signed. Point `sso:` at the proxy's public keys and the daemon checks
that signature instead of asking for a password a second time.

```yaml
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}
    sso:
      # Cloudflare Access. For Teleport: header Teleport-Jwt-Assertion,
      # jwksUrl https://<proxy>/.well-known/jwks.json, claim username.
      header: Cf-Access-Jwt-Assertion          # default
      cookie: CF_Authorization                 # the WebSocket handshake's copy
      jwksUrl: https://<team>.cloudflareaccess.com/cdn-cgi/access/certs
      issuer: https://<team>.cloudflareaccess.com
      audience: <the application's AUD tag>    # NOT optional: it is what stops a
                                               # token for another app of the same
                                               # provider from opening this one
      claim: email                             # default
      allow: ["you@example.com"]
      from: ["172.24.0.0/16"]                  # the proxy, and nothing else
      password: false                          # once sso works, close the old door
```

`from` is required, and is the reason a forged header is not interesting even if
something above it is misconfigured: the signature makes forgery useless, and
`from` makes a mistake in the four fields above it survivable. A refusal logs the
address it came from, which is how you find what to put there. `fleetherd
doctor` fetches the JWKS and reports how many keys it found — do that before
setting `password: false`, because with the password door shut a provider outage
means nobody opens the page at all.

## What to expect

Everyone who knows the token shares the same topics. A daemon restart does not lose what was said
in them: the daemon writes each topic's transcript to its own disk within a few seconds of any
change, and the agent's session is on disk too. So after a restart or a container rebuild every
topic comes back, in every browser, with everything that was said in it — including a reply that
finished after you put your phone down. The messages from before sit above a divider saying so,
and the agent carries on below them with its context intact. A page left open does not need a
reload: while the daemon is down it says it is reconnecting, and when the daemon is back it catches
up on its own. The code of settings, files, the terminal and the like is downloaded the first time
one of them is opened; a panel whose download failed says so with a **Retry** button, and tries again
by itself once the page is connected again. If what came back is a newer version, a line above the
composer says so with a **Reload** button — it does not reload by itself and throw away what you were
in the middle of.
(Before 2.13.0 only starred topics
were kept this way; an unstarred topic from then shows what your browser had of it, or nothing.)
A **starred** topic (a lit star at the end of its row) is never removed to make room for a new one, and "Clear
unstarred topics" leaves it alone. Starred topics also have a list of their own, **Starred**, behind
the star below **Topics** on the left activity bar (on a phone, a tab of the drawer's bottom bar), under
the same headings as in the topic list. That list has them too, first in their sections, until their
agent is stopped. With the
[file window](#files) on, bookmarked files and folders are listed below them.

### If the topic list cannot be read

The list of topics is one file, `webui-topics-<instance>.json` in the config directory. If the gateway
cannot read it at start — cut short by a full disk, edited wrong by hand, owned by another user — it
removes nothing: the file is renamed to `webui-topics-<instance>.json.damaged-<time>`, the log says so,
and every topic with a transcript comes back in the list, named after the first thing you said in it.
Only the damaged file has the rest: names, stars, which topic opened which, and which ones a scheduled
task opened. To get those back:

1. Stop the gateway.
2. Repair the `.damaged-…` file: fix its owner or mode, or complete the JSON. If too little of it is
   left, take the list from a backup instead.
3. **Copy** it to `webui-topics-<instance>.json`, leaving the damaged file where it is, and start the
   gateway. Topics opened in the meantime are added to the repaired list.
4. Once the list looks right, delete the damaged file.

Do the last step even if you do not repair anything: while a damaged file is there, transcripts and
uploads that no topic uses are not cleared away, and `maxTopics` allows twice its number, so that no
topic whose star was lost is evicted before you get to it.

### If the table of sent files cannot be read

The pictures you send and the files an agent sends are kept in `webui-uploads-<instance>/` in the config
directory, under names of the gateway's own. Which link opens which file is in one more file beside it,
`webui-downloads-<instance>.json`. If the gateway cannot read that at start — cut short, empty, edited
wrong by hand, owned by another user — it deletes none of the files and starts all the same:

- The table is renamed to `webui-downloads-<instance>.json.damaged-<time>`, its content unchanged. The log
  says which file, why, and the new name.
- Links and pictures from before do not open until the table is repaired. What is sent from then on works
  as usual.
- If the table cannot be renamed, it is left as it is and nothing is written over it. Files sent since then
  open only until the next restart. The log says that too.

To get the old links back:

1. Stop the gateway; a running one writes over the file you put back.
2. Repair the `.damaged-…` file: fix its owner or mode, or complete the JSON. Each entry has a `token` (the
   end of its link), a `file` (its name in `webui-uploads-<instance>/`), a `name` and the time it was sent.
   An entry that is lost cannot be made again, but its file is still in that directory.
3. To keep the links to files sent in the meantime, copy the entries from the `files` list of the current
   `webui-downloads-<instance>.json` to the end of the repaired one.
4. **Copy** the repaired file to `webui-downloads-<instance>.json`, leaving the damaged one where it is, and
   start the gateway.
5. Once the links open, delete the damaged file.

Do the last step even if you do not repair anything: while a damaged file is there, no start clears away
the files that are past their 30 days or that no message shows. The first start after it does, and that
includes every file the table does not name.
