import { createTranslator, type DictOf, type DomainTranslator } from './index.js';

/**
 * What the iteration loop says: the messages its three agents are sent (core/iterate.ts messageFor),
 * the refusals of `fleetherd iterate`, and the lines the person reads. The agents' texts are whole:
 * an agent is told nothing else, needs no skill, and may be any harness.
 */
const en = {
  // ── The main agent ──
  'main.intro':
    'You keep one project getting better, one job a round. This message is all you have for this round; the conversation before it was cleared.\n\n' +
    'Three things are yours: pick the job most worth doing and write it up; bring the status page up to date when its result is back; answer the person. Another agent does the job and a third one checks it. Change nothing in the project yourself, and hand out no sub-tasks.',
  'main.direction': 'Direction (set by the person; it decides)',
  'main.directionEmpty': '(empty)',
  'main.words': 'What the person said (their own words, newest last)',
  'main.page': 'Status page (yours, in {pageFile})',
  'main.pageEmpty': '(not written yet)',
  'main.pageCut': '(the rest is over one page and was cut here)',
  'main.records': 'Done lately (older ones are in {recordsFile})',
  'main.recordsEmpty': '(nothing yet)',
  'main.shelf': 'Finished, waiting for the person (not in {main} yet: do not do these again, nor what would collide with them)',
  'main.asks': 'Waiting for the person\'s answer (do not ask again; pick what does not depend on it)',
  'main.howTitle': 'How to pick',
  'main.how':
    'The project\'s latest code is in {mainDir}. Read it and run it as you like; whatever you change there is wiped every round.\n' +
    '- Only what the direction asks for. What the person said lately is newer than the direction; where they differ, follow the later one.\n' +
    '- Evidence has to be something to see: a fault you can reproduce, a number you measured, words the person wrote. See it yourself before you write it down; a guess does not count.\n' +
    '- One job is what one agent finishes in one go and what can be checked by itself. Split a bigger one and start with the most useful part.\n' +
    '- No refactoring, no renaming, nothing nobody runs into.\n' +
    '- What costs money, cannot be undone, involves other people or is the person\'s to decide: ask. Then pick something else; do not wait.\n' +
    '- When nothing is worth doing, hand in none. Do not fill the round.',
  'main.handInTitle': 'Handing in',
  'main.handIn':
    'Hand in exactly one of these before this round ends. With ask or none, update the status page first (at most {max} characters: how things stand, what you found out, what comes next; not a copy of the records).\n\n' +
    'A job, all four parts:\n' +
    '```\n' +
    "fleetherd iterate next - <<'EOF'\n" +
    'what: what to do\n' +
    'evidence: where you saw it and how to reproduce it\n' +
    'done: what it looks like when it is right; results that can be seen, not how to get there\n' +
    'verify: how to check it, as commands or steps. The agent doing the job is not shown this part\n' +
    'EOF\n' +
    '```\n' +
    'A question. Someone who read none of this must be able to answer it; options may be left out:\n' +
    '```\n' +
    "fleetherd iterate ask - <<'EOF'\n" +
    'question: the question, and what you suggest\n' +
    'options:\n' +
    '- one\n' +
    '- the other\n' +
    'EOF\n' +
    '```\n' +
    'To suggest a change to the direction, put the whole new page after `direction:`. It takes effect once the person agrees.\n\n' +
    'Nothing found:\n' +
    '```\n' +
    "fleetherd iterate none - <<'EOF'\n" +
    'where you looked, and why none of it is worth doing\n' +
    'EOF\n' +
    '```\n' +
    'If you cannot run that command, end your reply with a block that has the command\'s words on its first line and the same text in it:\n' +
    '~~~\n' +
    '```iterate next\n' +
    'what: …\n' +
    '```\n' +
    '~~~',
  'main.busyTitle': 'Right now',
  'main.busy':
    'Job #{n}, "{title}", is under way. You are told when its result is in. There is nothing to pick or hand in now: answer with one line and stop.',

  'main.draft':
    'A person wants this project to keep getting better, one job at a time. Before that starts, write the page it goes by: the direction.\n\n' +
    'The project\'s latest code is in {mainDir}. Read its documentation, code and recent commits, and run it. Then write one page (at most {max} characters):\n' +
    '- what the project is for and who uses it\n' +
    '- what "better" means here, most important first\n' +
    '- what to leave alone, and what must be asked first\n' +
    '- where to look for work: where faults get reported, what to run, what to measure\n\n' +
    'Write what you can tell from the project. Mark what you guessed; the person corrects the page before anything starts.\n\n' +
    'Hand it in:\n' +
    '```\n' +
    "fleetherd iterate ask - <<'EOF'\n" +
    'question: what you are least sure of\n' +
    'direction:\n' +
    'the whole page\n' +
    'EOF\n' +
    '```\n' +
    'If you cannot run that command, end your reply with a ```iterate ask block holding the same text.\n\n' +
    'Also say in your reply which commands the project checks itself with (types, lint, tests), one per line, so the person can enter them.',
  'main.draftSaid': 'What the person said about it:\n{words}',

  'main.result':
    'Job #{n}, "{title}": {outcome}.{note}\n\n' +
    'Now rewrite the status page {pageFile} (at most {max} characters): how things stand, what you found out, what comes next. Then stop; the next job is picked in the next round.',
  'main.pageMissing': 'The status page {pageFile} has not been updated this round. Rewrite it now (at most {max} characters): how things stand, what you found out, what comes next. Then stop.',
  'main.pageLong': 'The status page {pageFile} is {length} characters long, over one page. Cut it to at most {max}: keep how things stand, what you found out and what comes next. Then stop.',
  'main.pageBeforeClear':
    'This conversation is about to be cleared. First bring the status page {pageFile} up to date (at most {max} characters): what you found out here and what the person asked for only survives if it is on that page. Then stop.',
  'main.nudge': 'This round has no result yet. Hand in one of next, ask or none.',

  // ── The agent doing the job ──
  'worker.what': 'What to do',
  'worker.evidence': 'Evidence',
  'worker.done': 'Right when',
  'worker.how':
    '{rules}The working directory is a copy of the project of your own, on branch {branch}, started from the latest {main}.\n' +
    '- Do this one job and nothing beside it.\n' +
    '- Run it and look at it yourself before you hand it in.\n' +
    '- Commit with git and leave nothing uncommitted. The commit is how you hand in; there is no remote and nothing to push.\n' +
    '- If the evidence does not hold, or this should not be done, commit nothing and say why in your reply.',
  'worker.rules': 'Read the project\'s rules first: {files}.\n',
  'worker.redo': 'The check did not pass. What has to change:\n\n{note}\n\nFix it on the same branch and commit.',
  'worker.conflict':
    '{main} has moved on and your change collides with it in: {note}.\nThe new {main} is in this copy, as branch {main}. Merge it into your branch, resolve the conflicts so that both changes keep working, run it, and commit.',
  'worker.broken':
    'Your change passed its check, but on top of the latest {main} the project\'s own checks fail. They passed before it:\n\n{note}\n\nThe latest {main} is in this copy, as branch {main}. Merge it into your branch, fix this, and commit.',
  'worker.commit': 'There is no new commit. If the job is done, commit it. If it should not or cannot be done, commit nothing and say why in your reply.',
  'worker.dirty': 'The commit is there, but this is still uncommitted:\n{note}\nCommit what belongs to the job and remove the rest.',
  'worker.broke': 'Your last turn broke off ({note}). Go on from where you were, and commit when it is done.',

  // ── The agent checking it. `reviewer.body` is the part tried against known good and bad changes. ──
  'reviewer.body':
    'You check a finished job. You had no part in it. Assume something is wrong with it and look for that.\n\n' +
    '# The job\n{task}\n\n' +
    '# The project\'s direction\n{direction}\n\n' +
    '# The change\n{change}\n\n' +
    '# How to check it\n{verify}\n\n' +
    '# The project\'s rules\n{rules}\n\n' +
    '# How to judge\n' +
    '- See the problem on the commit before the change, then see it gone after it. Use the thing itself; reading the code is not enough.\n' +
    '- Does it fix the cause or only what shows? Does its test check behaviour, or repeat the code?\n' +
    '- Look at every place that uses what was changed. Is any of them broken now?\n' +
    '- Is anything in it that the job did not ask for?\n\n' +
    'pass: you found no way anyone gets to that goes wrong. Wording, naming and what could be nicer still are not reasons to send it back.\n' +
    'redo: you can say how to get to something that goes wrong, or it carries unrelated changes, or its test misses the point.\n' +
    'drop: the problem was never there, nobody runs into it, or it is the person\'s to decide.',
  'reviewer.handIn':
    '# Handing in your verdict\n' +
    'The change is in {checkDir}, at commit {commit}; before it was {base}. The copy is yours to run and to change; the original is not touched.\n\n' +
    'Put what you saw into {evidenceDir}: a recording, screenshots or command output that shows it to someone who was not there. A pass without evidence is not taken.\n' +
    '```\n' +
    "fleetherd iterate verdict pass - <<'EOF'\n" +
    'the reason, in three sentences at most. For redo: what is wrong, how to get to it, and what would make it right; the agent fixing it is shown only this\n' +
    'EOF\n' +
    '```\n' +
    'pass, redo or drop. If you cannot run that command, end your reply with a block:\n' +
    '~~~\n' +
    '```iterate verdict pass\n' +
    'the reason\n' +
    '```\n' +
    '~~~',
  'reviewer.verdict': 'There is no verdict yet. Hand in pass, redo or drop.',
  'reviewer.evidence': 'You passed it, but {evidenceDir} is empty. Put what you saw there (a recording, screenshots, command output), then hand in the verdict again.',
  'reviewer.noRules': '(the project has no file of rules)',

  // ── Refusals of `fleetherd iterate`, and of a block at the end of a reply ──
  'refuse.notHere': 'this conversation is not one of an iteration\'s agents; `fleetherd iterate list` shows the iterations',
  'refuse.role.next': 'only the iteration\'s main agent hands in next, ask or none',
  'refuse.role.verdict': 'only the agent checking the job hands in a verdict',
  'refuse.role.worker': 'the job is handed in by committing it with git; there is nothing to run',
  'refuse.draft': 'the iteration has not started; hand in the direction with `fleetherd iterate ask`, the whole page after `direction:`',
  'refuse.ended': 'the iteration has ended',
  'refuse.itemOpen': 'job #{n} is still under way; hand in the next one once its result is in',
  'refuse.notAsked': 'no result is due right now',
  'refuse.asksFull': '{count} questions already wait for the person; pick something that does not depend on them, or hand in none',
  'refuse.noVerdictDue': 'no check is running, so there is nothing to give a verdict on',
  'refuse.noEvidence': 'a pass needs evidence: put a recording, screenshots or command output into {evidenceDir}, then hand it in again',
  'refuse.action': 'iterate takes next, ask, none or verdict, not "{word}"',
  'refuse.verdictWord': 'the verdict is pass, redo or drop, not "{word}"',
  'refuse.empty': 'nothing was written; the text goes on stdin or as the last argument',
  'refuse.missing': 'missing: {fields}. Each part starts on a line of its own, as `{example}: …`',
  'refuse.tooLong': '{field} is {length} characters long; at most {max}',

  // ── What an accepted hand-in answers ──
  'took.next': 'taken as this round\'s job; end your turn',
  'took.ask': 'the person has the question; go on with something that does not depend on it',
  'took.direction': 'the person has the suggested page',
  'took.draft': 'the draft is on the page; the person corrects it and starts',
  'took.none': 'noted; end your turn',
  'took.verdict': 'verdict taken for {commit}; end your turn',

  // ── How a job ended, as a sentence's end ──
  'outcome.waiting': 'passed the check, waiting for the person to take it; not in {main} yet',
  'outcome.landed': 'passed the check and is in {main}',
  'outcome.refused': 'the person did not take it',
  'outcome.rejected': 'did not pass the check, thrown away',
  'outcome.empty': 'nothing was changed',
  'outcome.skipped': 'the person called it off',
  'outcome.conflict': 'collided with newer changes in {main} and could not be resolved, thrown away',
  'outcome.trouble': 'not done, because of trouble on the machine or with an agent',
  'outcome.none': 'nothing found',

  // ── Words quoted back to the main agent ──
  'word.answer': '(answering "{about}") {text}',
  'word.refused': '(not taking #{about}) {text}',
  'word.agreed': '(agreed to your change of the direction)',
  'word.declined': '(did not agree to your change of the direction)',
  'word.inTopic': '(said to the agent {where}) {text}',
  'word.where.worker': 'doing the job',
  'word.where.reviewer': 'checking it',

  // ── What the person reads in the topic ──
  'header.draft': '**Iteration · drafting the direction**',
  'header.opening': '**Iteration · round {round}**',
  'header.busy': '**Iteration · picking up again**',
  'header.result': '**Iteration · result of #{n}**',
  'header.page': '**Iteration · status page**',
  'header.nudge': '**Iteration · reminder**',
  'header.work': '**Iteration · job #{n}**',
  'header.check': '**Iteration · check of #{n}**',
  'say.ask': '**A question for you**\n\n{question}',
  'say.direction': '**A suggested change of the direction**\n\n{question}\n\nRead it and decide on the iteration\'s page.',
  'say.paused': '**The iteration has paused**: {why}.{note}',
  'pause.person': 'you paused it',
  'pause.stopped': 'a turn was stopped',
  'pause.shelf': '{count} finished jobs wait for you; it goes on once there are fewer',
  'pause.errors': '{count} jobs in a row failed because of trouble on the machine or with an agent',
  'pause.foreign': 'commits from its copies reached {main} without going through it',
  'pause.agent': 'one of its agents cannot be used',
  'pause.topic': 'its topic is gone',
  'card.title': '**Results · {day}**',
  'card.waiting': 'Waiting for you ({count}):',
  'card.landed': 'In {main} since the last card ({count}):',
  'card.asks': 'Waiting for your answer ({count}):',
};

export type IterateMessageKey = keyof typeof en;

const zhCN: DictOf<typeof en> = {
  'main.intro':
    '你负责让一个项目持续变好，一轮做一件活。这条消息是本轮的全部依据，之前的对话已经清空。\n\n' +
    '你管三件事：挑出最值得做的一件，写清楚交出去；结果回来后更新现状页；回答人的问题。活由另一个 agent 干，再由第三个 agent 验。你自己不改项目，也不派别的子任务。',
  'main.direction': '方向（人定的，以它为准）',
  'main.directionEmpty': '（空）',
  'main.words': '人说过的话（原话，越靠后越新）',
  'main.page': '现状页（你写的，在 {pageFile}）',
  'main.pageEmpty': '（还没写）',
  'main.pageCut': '（超过一页的部分已截掉）',
  'main.records': '最近做过的（更早的在 {recordsFile}）',
  'main.recordsEmpty': '（还没有）',
  'main.shelf': '做好了在等人收的（还没进 {main}：别重复做，也别做会和它们撞上的）',
  'main.asks': '在等人回答的（别重复问，挑不依赖它的做）',
  'main.howTitle': '怎么挑',
  'main.how':
    '项目的最新代码在 {mainDir}，随便看、随便跑；你在那里的改动每轮都会被清掉。\n' +
    '- 只做方向页要的。人最近说的话比方向页新，两者不一致时听后说的。\n' +
    '- 证据要看得见：能重现的毛病、量出来的数字、人写过的话。先亲自看到再写，猜的不算。\n' +
    '- 一件活要让一个 agent 一次做完，而且能单独验。大的拆开，先做最有用的一块。\n' +
    '- 重构、改名、没人碰得到的情况，不做。\n' +
    '- 要花钱的、不能撤回的、牵涉别人的、该由人决定的，用 ask 问。问完接着挑别的，不用等。\n' +
    '- 真没有值得做的就交 none，不要凑数。',
  'main.handInTitle': '交结果',
  'main.handIn':
    '本轮结束前必须交一次，三选一。交 ask 或 none 时，先更新现状页（最多 {max} 字：现在是什么样、弄清楚了什么、接下来打算做什么；不要抄记录）。\n\n' +
    '派活，四项都要写：\n' +
    '```\n' +
    "fleetherd iterate next - <<'EOF'\n" +
    'what: 做什么\n' +
    'evidence: 证据。在哪看到的，怎么重现\n' +
    'done: 做成什么样算对。写看得到的结果，不写做法\n' +
    'verify: 怎么验。写具体的命令或操作，干活的 agent 看不到这一项\n' +
    'EOF\n' +
    '```\n' +
    '要人定。没看过这段对话的人也要能答；options 可以不写：\n' +
    '```\n' +
    "fleetherd iterate ask - <<'EOF'\n" +
    'question: 问题，和你的建议\n' +
    'options:\n' +
    '- 选项一\n' +
    '- 选项二\n' +
    'EOF\n' +
    '```\n' +
    '想改方向页，就把改好的整页写在 `direction:` 后面，人同意了才生效。\n\n' +
    '没找到：\n' +
    '```\n' +
    "fleetherd iterate none - <<'EOF'\n" +
    '看过哪些地方，为什么都不值得做\n' +
    'EOF\n' +
    '```\n' +
    '跑不了这个命令，就在回复最后放一个代码块，第一行写命令的词，里面写同样的内容：\n' +
    '~~~\n' +
    '```iterate next\n' +
    'what: …\n' +
    '```\n' +
    '~~~',
  'main.busyTitle': '现在',
  'main.busy': '第 {n} 件「{title}」正在做，结果出来会告诉你。现在不用挑活，也不用交结果，回一句就结束。',

  'main.draft':
    '有人想让这个项目一件一件地持续变好。开始之前，要先有一页它照着走的东西：方向页。\n\n' +
    '项目的最新代码在 {mainDir}。看它的文档、代码和最近的提交，也实际跑一跑，然后写一页（最多 {max} 字）：\n' +
    '- 这个项目是干什么的，谁在用\n' +
    '- 在这里什么叫「更好」，最要紧的排前面\n' +
    '- 哪些不要动，哪些要先问\n' +
    '- 去哪里找活：毛病会出现在哪、该跑什么、该量什么\n\n' +
    '写你从项目里看得出来的。猜的要标明，人会先改过再开始。\n\n' +
    '交上来：\n' +
    '```\n' +
    "fleetherd iterate ask - <<'EOF'\n" +
    'question: 你最拿不准的是什么\n' +
    'direction:\n' +
    '整页内容\n' +
    'EOF\n' +
    '```\n' +
    '跑不了这个命令，就在回复最后放一个 ```iterate ask 代码块，写同样的内容。\n\n' +
    '另外在回复里列出这个项目自己的检查命令（类型、lint、测试），一行一个，方便人填进去。',
  'main.draftSaid': '人对它说过的话：\n{words}',

  'main.result':
    '第 {n} 件「{title}」：{outcome}。{note}\n\n' +
    '现在重写现状页 {pageFile}（最多 {max} 字）：现在是什么样、弄清楚了什么、接下来打算做什么。写完就结束，下一件到下一轮再挑。',
  'main.pageMissing': '本轮还没更新现状页 {pageFile}。现在重写它（最多 {max} 字）：现在是什么样、弄清楚了什么、接下来打算做什么。写完就结束。',
  'main.pageLong': '现状页 {pageFile} 有 {length} 字，超过一页了。删到 {max} 字以内，留下现在是什么样、弄清楚了什么、接下来打算做什么。写完就结束。',
  'main.pageBeforeClear':
    '这段对话马上要清空。先更新现状页 {pageFile}（最多 {max} 字）：这里弄清楚的事、人提过的要求，写进去才留得下来。写完就结束。',
  'main.nudge': '本轮还没交结果。next、ask、none 三选一，交一次。',

  'worker.what': '做什么',
  'worker.evidence': '证据',
  'worker.done': '做成什么样算对',
  'worker.how':
    '{rules}工作目录是项目的一份副本，归你用，在分支 {branch} 上，从最新的 {main} 开始。\n' +
    '- 只做这一件，不顺手改别的。\n' +
    '- 自己先跑过、看过再交。\n' +
    '- 用 git 提交，不留没提交的改动。提交就是交活；这里没有远端，不用推送。\n' +
    '- 证据对不上，或者这件不该做，就不要提交，在回复里说明原因。',
  'worker.rules': '先读项目的规矩：{files}。\n',
  'worker.redo': '验收没过，要改的是：\n\n{note}\n\n在同一个分支上改好，提交。',
  'worker.conflict':
    '{main} 上有了新的改动，和你的撞在：{note}。\n新的 {main} 已经在这份副本里，就是分支 {main}。把它合进你的分支，解开冲突，让两边的改动都还管用，跑一遍，提交。',
  'worker.broken':
    '你的改动验收过了，但放到最新的 {main} 上，项目自己的检查没过，而改之前是过的：\n\n{note}\n\n最新的 {main} 已经在这份副本里，就是分支 {main}。把它合进你的分支，改好，提交。',
  'worker.commit': '没有看到新的提交。做完了就提交；不该做或做不了，就不要提交，在回复里说明原因。',
  'worker.dirty': '提交看到了，但还有这些没提交：\n{note}\n属于这件活的提交上去，其余的删掉。',
  'worker.broke': '你上一轮断了（{note}）。接着做，做完提交。',

  'reviewer.body':
    '你来验收一件做完的活。你没参与过它。先假定它有问题，去找出来。\n\n' +
    '# 这件活\n{task}\n\n' +
    '# 项目的方向\n{direction}\n\n' +
    '# 改动\n{change}\n\n' +
    '# 怎么验\n{verify}\n\n' +
    '# 项目的规矩\n{rules}\n\n' +
    '# 怎么判\n' +
    '- 先在改之前的提交上看到问题，再在改之后看到它没了。要真的用一遍，只读代码不算。\n' +
    '- 改的是原因还是表面？测试测的是行为，还是照着代码抄了一遍？\n' +
    '- 用到被改的东西的地方逐个看，有没有被改坏的？\n' +
    '- 有没有夹带这件活没要求的改动？\n\n' +
    'pass：找不到走得到的坏情况。措辞、命名、还能更好的地方，都不是退回的理由。\n' +
    'redo：说得出怎么走到出错的地方，或者夹带了无关改动，或者测试没测到要害。\n' +
    'drop：问题本来就不存在，没人会碰到，或者该由人决定。',
  'reviewer.handIn':
    '# 交判定\n' +
    '成品在 {checkDir}，停在提交 {commit}；改之前是 {base}。这份副本随你跑、随你改，不影响原件。\n\n' +
    '把你看到的放进 {evidenceDir}：录屏、截图或命令输出，要让不在场的人看得明白。没有证据的 pass 不收。\n' +
    '```\n' +
    "fleetherd iterate verdict pass - <<'EOF'\n" +
    '理由，最多三句话。判 redo 时写清哪里不对、怎么走到、改成什么样算过；去改的 agent 只看得到这一段\n' +
    'EOF\n' +
    '```\n' +
    'pass、redo、drop 三选一。跑不了这个命令，就在回复最后放一个代码块：\n' +
    '~~~\n' +
    '```iterate verdict pass\n' +
    '理由\n' +
    '```\n' +
    '~~~',
  'reviewer.verdict': '还没交判定。pass、redo、drop 三选一，交一次。',
  'reviewer.evidence': '你判了 pass，但 {evidenceDir} 是空的。把你看到的放进去（录屏、截图、命令输出），再交一次判定。',
  'reviewer.noRules': '（项目里没有写规矩的文件）',

  'refuse.notHere': '这个会话不属于任何迭代；`fleetherd iterate list` 列出所有迭代',
  'refuse.role.next': 'next、ask、none 只由迭代的主 agent 交',
  'refuse.role.verdict': '判定只由验收的 agent 交',
  'refuse.role.worker': '用 git 提交就是交活，不用跑别的命令',
  'refuse.draft': '迭代还没开始；用 `fleetherd iterate ask` 交方向页，整页写在 `direction:` 后面',
  'refuse.ended': '这个迭代已经结束',
  'refuse.itemOpen': '第 {n} 件还在做，等它有结果再交下一件',
  'refuse.notAsked': '现在不需要交结果',
  'refuse.asksFull': '已经有 {count} 个问题在等人回答；挑不依赖它们的做，或者交 none',
  'refuse.noVerdictDue': '现在没有在验收的活，没有可以判的',
  'refuse.noEvidence': '判 pass 要有证据：把录屏、截图或命令输出放进 {evidenceDir}，再交一次',
  'refuse.action': 'iterate 只认 next、ask、none、verdict，不认「{word}」',
  'refuse.verdictWord': '判定只有 pass、redo、drop，没有「{word}」',
  'refuse.empty': '没有内容；从标准输入给，或者写成最后一个参数',
  'refuse.missing': '缺：{fields}。每一项另起一行，写成 `{example}: …`',
  'refuse.tooLong': '{field} 有 {length} 字，最多 {max} 字',

  'took.next': '收下了，作为本轮的活；可以结束了',
  'took.ask': '问题已经转给人；接着做不依赖它的',
  'took.direction': '建议的方向页已经转给人',
  'took.draft': '草稿已经放上去，人改完会点开始',
  'took.none': '记下了；可以结束了',
  'took.verdict': '收到对 {commit} 的判定；可以结束了',

  'outcome.waiting': '验收通过，在等人收下，还没进 {main}',
  'outcome.landed': '验收通过，已经进 {main}',
  'outcome.refused': '人没有收',
  'outcome.rejected': '验收没过，已经扔掉',
  'outcome.empty': '没有做出改动',
  'outcome.skipped': '人叫停了这件',
  'outcome.conflict': '和 {main} 上的新改动撞了，没能解开，已经扔掉',
  'outcome.trouble': '没做成，是机器或 agent 出了问题',
  'outcome.none': '没找到值得做的',

  'word.answer': '（回答「{about}」）{text}',
  'word.refused': '（不收第 {about} 件）{text}',
  'word.agreed': '（同意了你对方向页的修改）',
  'word.declined': '（没有同意你对方向页的修改）',
  'word.inTopic': '（对{where}的 agent 说）{text}',
  'word.where.worker': '干活',
  'word.where.reviewer': '验收',

  'header.draft': '**迭代 · 起草方向页**',
  'header.opening': '**迭代 · 第 {round} 轮**',
  'header.busy': '**迭代 · 接着来**',
  'header.result': '**迭代 · 第 {n} 件的结果**',
  'header.page': '**迭代 · 现状页**',
  'header.nudge': '**迭代 · 提醒**',
  'header.work': '**迭代 · 第 {n} 件**',
  'header.check': '**迭代 · 验收第 {n} 件**',
  'say.ask': '**要你定**\n\n{question}',
  'say.direction': '**建议修改方向页**\n\n{question}\n\n到迭代页面看改动，再决定同不同意。',
  'say.paused': '**迭代已暂停**：{why}。{note}',
  'pause.person': '你按了暂停',
  'pause.stopped': '有一轮被停掉了',
  'pause.shelf': '有 {count} 件做好了在等你收，少于这个数就接着跑',
  'pause.errors': '连续 {count} 件因为机器或 agent 出问题没做成',
  'pause.foreign': '有提交从它的副本绕过它进了 {main}',
  'pause.agent': '有一个 agent 用不了',
  'pause.topic': '它的话题不在了',
  'card.title': '**今日成果 · {day}**',
  'card.waiting': '等你收下（{count} 件）：',
  'card.landed': '上张卡之后进了 {main}（{count} 件）：',
  'card.asks': '等你回答（{count} 个）：',
};

export const tIterate: DomainTranslator<IterateMessageKey> = createTranslator({ en, 'zh-CN': zhCN });
