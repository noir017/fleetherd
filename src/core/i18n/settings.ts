import { createTranslator, type DictOf } from './index.js';

export const en = {
  // Permission levels
  'level.plan.detail': 'it plans before it acts, and whatever it asks to do waits for your OK',
  'level.ask.detail': 'edits and commands wait for your OK',
  'level.edits.detail': 'edits in its working directory go through; commands wait for your OK',
  'level.auto.detail': 'whatever it asks to do is approved',
  'level.full.detail': 'its no-prompt mode: nothing is asked, and no sandbox',
  'level.apiAgent.detail': 'calls a cloud API and runs nothing on this machine',
  'level.ask.agyDetail': 'edits go through; commands wait for your OK',
  'level.ask.noModeDetail': 'whatever requests it makes wait for your OK',

  // Setting row labels
  'row.agent.label': 'Default agent',
  'row.model.label': 'Default model · {target}',
  'row.permissions.label': 'Permissions · {target}',
  'row.delegation.label': 'Confirm agent actions',
  'row.idle.label': 'Idle reclaim',
  'row.keepContext.label': 'Scheduled prompts: new session past',
  'row.scope.label': 'Conversation scope',
  'row.stream.label': 'Live streaming',
  'row.voice.label': 'Confirm voice transcripts',
  'row.cleanup.label': 'Clean up voice transcripts',
  'row.reviewAgent.label': 'Auto review',
  'row.reviewModel.label': 'Review model',
  'row.iterate.label': 'Iteration · {role}',
  'row.iterate.fieldLabel': 'Iteration · {role} · {field}',
  'row.locale.label': 'Language',

  // Group names and notes
  'group.agents': 'Agents',
  'group.subagents': 'Sub-agents',
  'group.conversations': 'Conversations',
  'group.replies': 'Replies',
  'group.voice': 'Voice',
  'group.reviews': 'Reviews',
  'group.iterate': 'Iterations',
  'group.general': 'General',
  'group.more': 'More',
  'group.note.agents':
    'Each agent’s own settings. A model applies from its next session (`/new`), `/model` changes one topic only; a permission level applies at once.',
  'group.note.reviews':
    'An agent reads a conversation that has gone quiet and writes what it learned into the skill library. The review runs with its tools switched off and every permission refused.',
  'group.note.iterate':
    'Who does what in an iteration that names no agent of its own. Change it whenever you like: a conversation under way keeps what it has, and the next one started for that role takes the new choice. All three have to be on the project’s machine. A model and a thinking effort can be set once an agent is chosen, and are cleared when it changes.',

  // Screen headers & field labels
  'screen.about':
    'These apply to every conversation. A change applies at once unless its row says when; `/model` and `/agent` change one topic only.',
  'field.model': 'Model',
  'field.permissions': 'Permissions',
  'field.agent': 'Agent',
  'field.effort': 'Thinking effort',

  // An iteration's roles
  'iterate.role.main': 'Main agent',
  'iterate.role.worker': 'Worker',
  'iterate.role.reviewer': 'Reviewer',
  'iterate.gone': 'no agent has this id now',
  'iterate.shed': 'The model and thinking effort set here were for {agent} and are cleared.',
  'iterate.effortTyped':
    '{agent} does not list that level for its own model. Saved as typed: the levels depend on the model, so check it is one the model has.',
  'iterate.agentFirst': 'Choose an agent for this role first: `/setting {key} <agent>`.',
  'iterate.keys':
    'An iteration has three roles, `main`, `worker` and `reviewer`, each with an `agent`, a `model` and an `effort`: `/setting iterate.worker.agent <agent>`.',

  // Setting descriptions
  'desc.agent': 'Which agent answers when no routing rule matches.',
  'desc.model':
    'The model `{target}` starts its sessions with. `/model` still overrides it for one conversation.',
  'desc.permissions':
    'How much `{target}` may do without you. Each level sets the mode its harness runs in ' +
    'and whether what it asks to do waits for your OK: `plan`, `ask` and `edits` put each request ' +
    'to you as buttons — one nobody answers is declined, never approved; `auto` and `full` approve. ' +
    'Only the levels its harness has a mode for are offered. A change applies at once: a running ' +
    'session is switched to the new mode, and its next request is answered the new way.',
  'desc.delegation':
    'When your agents wait for your tap before starting sub-tasks (`task-new`), changing an ' +
    'iteration (`iterate`), or sending across sessions (`sessions send`): always (`on`, the ' +
    'default), once per agent per conversation for sub-tasks (`first`), or never (`off`, which ' +
    'runs them at once and posts a record of what happened). `first` remembers only in memory, ' +
    'so a restart or another conversation asks again, and a sub-agent of a sub-agent still asks. ' +
    'External coordination topics always ask. Only you can change this; no agent command reaches it.',
  'desc.idle':
    'How long a conversation may sit quiet before its agent child is stopped. It resumes on the next message.',
  'desc.keepContext':
    'Advise an agent to use a new session for a scheduled prompt that runs longer than this after the last one, and show a reminder in the web task form when choosing a fixed session (In its topic). Set it to about how long the model’s cache lasts.',
  'desc.scope':
    'What counts as one conversation — a thread, a channel, a person, or the whole deployment.',
  'desc.stream':
    'Whether a reply is typed out by editing one message as it arrives (`on`), or sent whole once ' +
    'each part is finished (`off`, the default). Off costs no edits, so a long reply can never run ' +
    'into a platform’s per-message edit cap; either way a segment is sent at every tool boundary.',
  'desc.voice':
    'Whether a voice message’s transcript waits for your ✅ Send (`on`, the default) or goes to the ' +
    'agent at once (`off`). Either way the transcript is shown in the chat, labelled as one.',
  'desc.cleanup':
    'Whether a voice message is also written up as the message you meant — fillers, repeats and ' +
    'self-corrections removed — and shown above the words as heard, with ✅ Send sending that ' +
    'version (`on`, the default); or transcribed word for word only (`off`).',
  'desc.reviewAgent':
    'Which agent reviews conversations that go quiet and writes what it learned into the skill ' +
    'library. Any agent can: a review runs on its machine with its tools switched off where the ' +
    'harness allows it and every permission refused. `off` turns auto review off; naming an agent ' +
    'replaces a `review.api` endpoint. The next sweep reads the new value — within a minute.',
  'desc.reviewModel':
    'The model reviews run with. Unset follows the reviewer’s own model; pick one here to give ' +
    'reviews a different model from the agent’s. A `review.api` endpoint names its own model in ' +
    'config.yaml. A change lands on the next sweep.',
  'desc.iterate.agent':
    'Who takes this role in an iteration that names no agent of its own. Unset, it is the default agent. It has to run on the project’s machine.',
  'desc.iterate.model': 'The model this role’s conversations run on. Unset, whatever the agent is set to.',
  'desc.iterate.effort': 'How hard the model thinks in this role’s conversations. Unset, whatever the agent is set to.',
  'desc.locale':
    'Language used for settings, system notifications and the Web UI.',

  // Setting hints
  'hint.agent': 'Answers a new conversation that no routing rule claims.',
  'hint.delegation':
    'Wait for your tap before sub-tasks, agent-requested iteration changes, or cross-session messages run. `first` asks once per agent for sub-tasks; `off` runs them at once and posts a record.',
  'hint.idle': 'Stop an agent that has been quiet this long. Its conversation resumes on the next message.',
  'hint.scope': 'What counts as one conversation: a topic, a channel, a person, or the whole gateway.',
  'hint.stream': 'Type each reply out as it arrives, instead of sending each part once it is finished.',
  'hint.voice': 'Hold a voice message’s transcript until you tap ✅ Send.',
  'hint.cleanup': 'Also write a voice message up as the message you meant, and send that version.',
  'hint.reviewAgent':
    'Have an agent review a quiet conversation and write what it learned into the skill library. Off by default.',
  'hint.reviewModel': 'The model reviews run with. Unset follows the reviewer’s own model.',
  'hint.iterate.main': 'Picks the jobs, writes them up and talks with you.',
  'hint.iterate.worker': 'Does the job, starting afresh for each one.',
  'hint.iterate.reviewer': 'Tries the result and shows proof. One from another vendor than the worker finds more.',
  'hint.effort.list': 'These are the levels of {agent}’s own model. A model of another name may have others; type one.',
  'hint.effort.loading': 'Asking {agent} for its levels… One can be typed meanwhile.',
  'hint.effort.none': '{agent} lists no levels for its own model. If the model used here has some, type one.',
  'hint.effort.error': '{agent} did not start, so it could not be asked for its levels ({reason}). Type one.',
  'hint.locale': 'Interface language for settings and Web UI.',

  // Effects
  'effect.live.text': 'in effect now',
  'effect.live.sentence': 'Takes effect at once.',
  'effect.nextSession.label': 'next session',
  'effect.nextSession.text': 'applies to {target}’s next agent session — /new starts one now',
  'effect.nextSession.sentence': 'Takes effect from {target}’s next agent session — `/new` starts one now.',
  'effect.iterate.text': 'applies to the next conversation an iteration starts for this role',
  'effect.iterate.sentence': 'Applies to the next conversation an iteration starts for this role.',
  'effect.restart.label': 'after restart',
  'effect.restart.text':
    'takes effect when the daemon restarts; conversations keep their current identity until then',
  'effect.restart.sentence':
    'Takes effect when the daemon restarts; conversations keep their current identity until then.',

  // Unset and sources
  'unset.model': 'harness default',
  'unset.modelParen': '(harness default)',
  'unset.reviewModel': "agent's own",
  'unset.iterateAgent': 'Default agent ({agent})',
  'unset.iterate': 'as set for the agent',
  'unset.permissionSession': 'not set · from a running session’s mode',
  'unset.permissionPin': 'not set · from its pinned mode',
  'unset.permissionNone': 'not set',
  'source.gateway': 'set here',
  'source.pod': 'pod.yaml',

  // Options
  'option.delegation.on': 'on — wait for your tap before sub-tasks, iteration changes, or cross-session sends run',
  'option.delegation.onDetail': 'wait for your tap before sub-tasks, iteration changes, or cross-session sends run',
  'option.delegation.first': 'first — wait once per agent per conversation for sub-tasks',
  'option.delegation.firstDetail': 'wait once per agent per conversation for sub-tasks',
  'option.delegation.off': 'off — run at once and post a record',
  'option.delegation.offDetail': 'run at once and post a record',
  'option.stream.off': 'off — send each finished part as a whole message',
  'option.stream.offDetail': 'send each finished part as a whole message',
  'option.stream.on': 'on — type the reply out by editing one message',
  'option.stream.onDetail': 'type the reply out by editing one message',
  'option.voice.on': 'on — wait for ✅ Send before the agent sees it',
  'option.voice.onDetail': 'wait for ✅ Send before the agent sees it',
  'option.voice.off': 'off — send each transcript on at once',
  'option.voice.offDetail': 'send each transcript on at once',
  'option.cleanup.on': 'on — show a cleaned-up version too, and send that',
  'option.cleanup.onDetail': 'show a cleaned-up version too, and send that',
  'option.cleanup.off': 'off — word for word only',
  'option.cleanup.offDetail': 'word for word only',
  'option.review.off': 'off — no automatic reviews',
  'option.review.offDetail': 'no automatic reviews',
  'option.idle.never': 'off (never reclaim)',
  'option.idle.neverDetail': 'never reclaim',
  'option.keepContext.off': 'off (never ask)',
  'option.keepContext.offDetail': 'never ask',
  'option.scope.perThread': 'a topic / thread is its own conversation',
  'option.scope.perChannel': 'every lane of a channel shares one',
  'option.scope.perUser': 'one conversation per person, anywhere',
  'option.scope.shared': 'one conversation for the whole deployment',

  // Menu, acks & notices
  'menu.head': 'Settings — saved to config.yaml, not just this conversation. Tap one to change it.',
  'menu.overflow': '{count} more (type them): {keys}',
  'menu.prev': '◀ Prev',
  'menu.next': 'Next ▶',
  'menu.back': '◀ Back',
  'menu.expired':
    'That settings menu has expired (superseded, or the gateway restarted). Run /setting again for a fresh one.',
  'menu.superseded': 'Settings — superseded by a newer /setting menu.',
  'menu.typeModelPlaceholder': 'Or type a model name',
  'menu.typeEffortPlaceholder': 'Or type a level',
  'menu.pageNav': 'page {page}/{total}',
  'ack.saved': 'Saved {label} = `{display}` ({effect}).',
  'ack.overridden':
    'This topic has a `/model` override in force, so it keeps using `{model}` until `/model default` or `/new`.',
  'ack.unchanged': '{label} is already `{value}`.',
  'notice.unknownKey': 'No setting called `{key}`. Configured settings:\n{keys}',
  'notice.typedOnly': 'Type a value for this setting: `/setting {key} <value>`.',
  'notice.typedOnlyNoLive':
    'Type a model name for this agent: `/setting {key} <model>` (it offered no live list to pick from).',
  'notice.refused':
    '`{key}` is not editable from chat — {group} stays in the file, because {reason}.\n{action}',
  'notice.editRestart': 'Edit config.yaml and restart the daemon.',
  'notice.editReload': 'Edit config.yaml, then send /reload.',
  'notice.noAgentNamed': 'No agent named there. Configured agents: {agents}.',

  // Push notifications
  'push.decide': 'Needs your decision · {topic}',
  'push.permission': 'Needs your approval · {topic}',
  'push.question': 'Question for you · {topic}',
  'push.form': 'Form to fill in · {topic}',
  'push.failed': 'Failed · {topic}',
  'push.finished': 'Done · {topic}',
} as const;

export const zhCN: DictOf<typeof en> = {
  // Permission levels
  'level.plan.detail': '行动前先列计划，提出的操作均等待你确认',
  'level.ask.detail': '修改文件与执行命令均等待你确认',
  'level.edits.detail': '允许修改工作目录内的文件；执行命令等待你确认',
  'level.auto.detail': '提出的所有操作均直接批准',
  'level.full.detail': '无提示模式：不询问任何操作，且无沙箱限制',
  'level.apiAgent.detail': '仅调用云端 API，不在本机执行任何操作',
  'level.ask.agyDetail': '修改文件直接放行；执行命令等待你确认',
  'level.ask.noModeDetail': '提出的任何操作请求均等待你确认',

  // Setting row labels
  'row.agent.label': '默认代理',
  'row.model.label': '默认模型 · {target}',
  'row.permissions.label': '权限档位 · {target}',
  'row.delegation.label': '确认代理操作',
  'row.idle.label': '空闲回收时间',
  'row.keepContext.label': '定时任务：隔多久劝用新会话',
  'row.scope.label': '会话共享范围',
  'row.stream.label': '打字机流式输出',
  'row.voice.label': '语音识别结果确认',
  'row.cleanup.label': '语音口语化修饰清洗',
  'row.reviewAgent.label': '自动复盘代理',
  'row.reviewModel.label': '复盘模型',
  'row.iterate.label': '迭代 · {role}',
  'row.iterate.fieldLabel': '迭代 · {role} · {field}',
  'row.locale.label': '语言',

  // Group names and notes
  'group.agents': '代理设置',
  'group.subagents': '子代理',
  'group.conversations': '会话与上下文',
  'group.replies': '回复效果',
  'group.voice': '语音转文字',
  'group.reviews': '自动复盘',
  'group.iterate': '迭代',
  'group.general': '通用',
  'group.more': '更多',
  'group.note.agents':
    '各个代理的独立设置。默认模型自下次会话（`/new`）生效，`/model` 仅覆盖当前话题；权限档位即时生效。',
  'group.note.reviews':
    '由代理阅读已休止的会话，并将沉淀的知识写入技能库。复盘执行时禁用工具并拒绝所有权限申请。',
  'group.note.iterate':
    '迭代里没有单独指定 agent 的，就用这里选的。随时可以改，那个角色下一次开新对话时生效，正在进行的不受影响。三个都要和项目在同一台机器上。先选 agent，才能另设模型和思考强度；换 agent 时这两项会清掉。',

  // Screen headers & field labels
  'screen.about':
    '这些设置对所有会话生效。修改立即生效（另有说明者除外）；`/model` 与 `/agent` 仅修改当前话题。',
  'field.model': '模型',
  'field.permissions': '权限档位',
  'field.agent': 'Agent',
  'field.effort': '思考强度',

  // An iteration's roles
  'iterate.role.main': '主 agent',
  'iterate.role.worker': '干活的 agent',
  'iterate.role.reviewer': '验收的 agent',
  'iterate.gone': '现在没有这个 agent',
  'iterate.shed': '这里原来的模型和思考强度是给 {agent} 选的，已一起清掉。',
  'iterate.effortTyped': '{agent} 自己的模型没有列出这一档，已照写保存。有哪几档要看模型，请确认所用的模型支持。',
  'iterate.agentFirst': '先给这个角色选 agent：`/setting {key} <agent>`。',
  'iterate.keys':
    '迭代有三个角色 `main`、`worker`、`reviewer`，各有 `agent`、`model`、`effort` 三项，例如 `/setting iterate.worker.agent <agent>`。',

  // Setting descriptions
  'desc.agent': '未匹配到路由规则时默认响应的代理。',
  'desc.model': '`{target}` 启动会话时默认使用的模型。`/model` 仍可覆盖单个会话。',
  'desc.permissions':
    '`{target}` 可以在无需人工确认的情况下执行哪些操作。每个档位决定了宿主运行时模式以及操作是否需要等待你批准：`plan`、`ask` 与 `edits` 会以按钮形式向你请示——无人应答时拒绝，绝不默认批准；`auto` 与 `full` 直接批准。仅提供宿主支持的档位。修改立即生效：运行中的会话切换到新模式，其后续请求按新规则响应。',
  'desc.delegation':
    '代理在派发子任务（`task-new`）、修改迭代（`iterate`）或跨会话发消息（`sessions send`）时何时等待你点击确认：始终等待（`on`，默认）、子任务在每个会话中每位代理首次询问（`first`）或从不等待（`off`，立即执行并发送记录）。`first` 仅保存在内存中，重启或切换新会话后会重新确认，子代理的子代理再派任务时仍会询问。外部协作话题始终需要确认。此项仅人工可修改，代理命令无法变更。',
  'desc.idle': '会话静默多久后回收其子代理进程。收到新消息时自动恢复。',
  'desc.keepContext':
    '隔多久以上的定时任务，劝 agent 用新会话；网页任务表单选「固定话题」时的长间隔提醒也按这个时长生效。模型那边的缓存留多久，就设多久左右。',
  'desc.scope': '划分独立会话的维度——话题/线程、频道、人员或整个网关共享。',
  'desc.stream':
    '回复是逐字编辑同一条消息流式输出（`on`），还是各部分生成完毕后整段发送（`off`，默认）。关闭时不消耗编辑次数，长回复不会触碰平台的单条消息编辑上限；无论哪种方式，工具调用的边界均会发送分段。',
  'desc.voice':
    '语音识别文本是否等待你点击 ✅ 发送（`on`，默认），还是直接发送给代理（`off`）。无论哪种方式，聊天中都会展示识别结果。',
  'desc.cleanup':
    '是否对语音识别文本进行口语化修饰与清洗（去除语气词、重复和自我修正），并在原文上方展示，点击 ✅ 发送该整理版本（`on`，默认）；或是仅按原词逐字识别（`off`）。',
  'desc.reviewAgent':
    '由哪个代理复盘静默的会话并将所学经验沉淀至技能库。任何代理均可：复盘在其所在机器上执行，宿主允许的情况下禁用工具并拒绝所有权限申请。`off` 关闭自动复盘；指定代理将替代 `review.api` 端点。修改将在下次轮巡（一分钟内）生效。',
  'desc.reviewModel':
    '复盘执行时使用的模型。未设置时沿用复盘代理自身的默认模型；在此选择可为复盘指定不同于代理的模型。`/review.api` 端点在 config.yaml 中声明自身模型。修改将在下次轮巡生效。',
  'desc.iterate.agent': '迭代里没有单独指定时，由谁担任这个角色。不设就用默认代理。要和项目在同一台机器上。',
  'desc.iterate.model': '这个角色的对话用哪个模型。不设就按 agent 自己的设置。',
  'desc.iterate.effort': '这个角色的对话里模型想得多深。不设就按 agent 自己的设置。',
  'desc.locale': '设置项、系统通知及 Web UI 所使用的界面语言。',

  // Setting hints
  'hint.agent': '未匹配到路由规则的新会话将由此代理响应。',
  'hint.delegation':
    '在子任务启动、代理请求修改迭代或跨会话发消息前等待你确认。`first` 对子任务在每个会话中每位代理仅询问一次；`off` 立即执行并留记录。',
  'hint.idle': '停止静默达到此时间的代理。收到新消息时自动恢复。',
  'hint.scope': '划分独立会话的维度：话题、频道、个人或整个网关。',
  'hint.stream': '消息逐字流式打印，而不是每段生成完毕后再整段发送。',
  'hint.voice': '暂缓发送语音识别文本，直到你点击 ✅ 发送。',
  'hint.cleanup': '同时生成口语修饰后的语义清洗版，并发送该版本。',
  'hint.reviewAgent': '由代理复盘休止的会话并沉淀经验至技能库。默认关闭。',
  'hint.reviewModel': '复盘执行所用的模型。未设置时沿用复盘代理自身的模型。',
  'hint.iterate.main': '挑活，写清楚要做什么，和你说话。',
  'hint.iterate.worker': '动手改，每件活都从头开始。',
  'hint.iterate.reviewer': '上手试一遍，留下录屏和截图。和干活的不是同一家的，更容易看出问题。',
  'hint.effort.list': '这是 {agent} 自己的模型有的几档。这里另选了模型的话，档位可能不一样，可以直接输入。',
  'hint.effort.loading': '正在问 {agent} 有哪几档……也可以直接输入。',
  'hint.effort.none': '{agent} 自己的模型没有列出档位。这里用的模型如果有，直接输入。',
  'hint.effort.error': '{agent} 没能启动，问不到有哪几档（{reason}）。可以直接输入。',
  'hint.locale': '设置页与 Web UI 的界面语言。',

  // Effects
  'effect.live.text': '立即生效',
  'effect.live.sentence': '修改立即生效。',
  'effect.nextSession.label': '下次会话',
  'effect.nextSession.text': '自 {target} 下次会话生效 —— 现可发送 /new 开启新会话',
  'effect.nextSession.sentence': '自 {target} 下次会话生效 —— 现可发送 `/new` 开启新会话。',
  'effect.iterate.text': '迭代下一次给这个角色开新对话时生效',
  'effect.iterate.sentence': '迭代下一次给这个角色开新对话时生效。',
  'effect.restart.label': '重启后',
  'effect.restart.text': '守护进程重启后生效；在此之前现有会话保持当前标识',
  'effect.restart.sentence': '守护进程重启后生效；在此之前现有会话保持当前标识。',

  // Unset and sources
  'unset.model': '宿主默认',
  'unset.modelParen': '(宿主默认)',
  'unset.reviewModel': '代理自身模型',
  'unset.iterateAgent': '默认代理（{agent}）',
  'unset.iterate': '按 agent 自己的设置',
  'unset.permissionSession': '未设置 · 取自运行中会话模式',
  'unset.permissionPin': '未设置 · 取自固定模式',
  'unset.permissionNone': '未设置',
  'source.gateway': '网关设定',
  'source.pod': 'pod.yaml',

  // Options
  'option.delegation.on': '开启 — 子任务、迭代修改与跨会话发消息前等待确认',
  'option.delegation.onDetail': '子任务、迭代修改与跨会话发消息前等待确认',
  'option.delegation.first': '首次 — 子任务在每个会话中每位代理仅首次确认',
  'option.delegation.firstDetail': '子任务在每个会话中每位代理仅首次确认',
  'option.delegation.off': '关闭 — 立即执行并发送记录',
  'option.delegation.offDetail': '立即执行并发送记录',
  'option.stream.off': '关闭 — 生成完毕后整段发送',
  'option.stream.offDetail': '生成完毕后整段发送',
  'option.stream.on': '开启 — 逐字编辑同一条消息输出',
  'option.stream.onDetail': '逐字编辑同一条消息输出',
  'option.voice.on': '开启 — 需点击 ✅ 发送后代理才可见',
  'option.voice.onDetail': '需点击 ✅ 发送后代理才可见',
  'option.voice.off': '关闭 — 识别后立即送出',
  'option.voice.offDetail': '识别后立即送出',
  'option.cleanup.on': '开启 — 生成口语修饰版并发送该版',
  'option.cleanup.onDetail': '生成口语修饰版并发送该版',
  'option.cleanup.off': '关闭 — 仅逐字原词记录',
  'option.cleanup.offDetail': '仅逐字原词记录',
  'option.review.off': '关闭 — 不执行自动复盘',
  'option.review.offDetail': '不执行自动复盘',
  'option.idle.never': '关闭 (从不回收)',
  'option.idle.neverDetail': '从不回收',
  'option.keepContext.off': '关闭 (隔多久都不管)',
  'option.keepContext.offDetail': '隔多久都不管',
  'option.scope.perThread': '每个话题/线程独立会话',
  'option.scope.perChannel': '频道内所有子分支共享同一会话',
  'option.scope.perUser': '每位用户跨位置共享同一会话',
  'option.scope.shared': '整个部署实例所有用户共享单一会话',

  // Menu, acks & notices
  'menu.head': '系统设置 —— 保存至 config.yaml，全局生效。点击即可修改。',
  'menu.overflow': '另有 {count} 项（可手动输入）：{keys}',
  'menu.prev': '◀ 上一页',
  'menu.next': '下一页 ▶',
  'menu.back': '◀ 返回',
  'menu.expired': '该设置菜单已失效（已被新菜单取代或网关已重启）。请重新运行 /setting 获取新菜单。',
  'menu.superseded': '系统设置 —— 已被更新的 /setting 菜单取代。',
  'menu.typeModelPlaceholder': '或直接输入模型名称',
  'menu.typeEffortPlaceholder': '或直接输入档位',
  'menu.pageNav': '第 {page}/{total} 页',
  'ack.saved': '已保存 {label} = `{display}`（{effect}）。',
  'ack.overridden': '当前话题生效了 `/model` 临时覆盖，将继续使用 `{model}`，直到执行 `/model default` 或 `/new`。',
  'ack.unchanged': '{label} 已是 `{value}`。',
  'notice.unknownKey': '不存在名为 `{key}` 的设置项。可用设置项：\n{keys}',
  'notice.typedOnly': '请直接为该项输入设置值：`/setting {key} <value>`。',
  'notice.typedOnlyNoLive': '请直接为该代理输入模型名称：`/setting {key} <model>`（未提供可供选择的实时模型列表）。',
  'notice.refused': '`{key}` 无法在聊天中修改 —— {group}必须在配置文件中修改，因为{reason}。\n{action}',
  'notice.editRestart': '编辑 config.yaml 并重启网关守护进程。',
  'notice.editReload': '编辑 config.yaml，然后发送 /reload。',
  'notice.noAgentNamed': '不存在该名称的代理。已配置的代理：{agents}。',

  // Push notifications
  'push.decide': '等你拍板 · {topic}',
  'push.permission': '要你批准 · {topic}',
  'push.question': '等你选 · {topic}',
  'push.form': '等你填写 · {topic}',
  'push.failed': '出错了 · {topic}',
  'push.finished': '做完了 · {topic}',
};

export type SettingsMessageKey = keyof typeof en;

export const tSettings = createTranslator<SettingsMessageKey>({ en, 'zh-CN': zhCN });
