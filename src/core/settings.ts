import type { AgentDef, Config, PermissionLevel, SessionScope } from '../config/schema.js';
import { agentDisplayName, findAgent, PERMISSION_LEVELS, REVIEW_ARGS_HARNESSES } from '../config/schema.js';
import type {
  EffortSelector,
  SessionModeSelector,
  SettingsScreen,
  SettingsScreenControl,
  SettingsScreenField,
  SettingsScreenFieldControl,
  SettingsScreenGroup,
  SettingsScreenNotice,
  SettingsScreenOption,
  SettingsScreenRow,
  SettingsScreenTyped,
} from '../types.js';
import { agentGroupOf, agentKindOf } from './agent-menu.js';
import { formatButtonId, parseButtonId } from './button-id.js';
import { HARNESS_FACTS } from './harness-facts.js';
import {
  localeLabel,
  localeOf,
  normalizeLocale,
  SUPPORTED_LOCALES,
  type Locale,
} from './i18n/index.js';
import { tSettings } from './i18n/settings.js';
import { ROLES, type Role } from './iterate.js';
import { matchModels, type ModelOption } from './model-menu.js';
import { pageCount, pageOf, pageSlice, truncateLabel, wrapPage } from './paging.js';
import {
  apiAgentDetail,
  isApiAgent,
  levelDetail,
  levelMode,
  offeredLevels,
  offeredLevelsFor,
  parseLevel,
  unsetLevel,
  type UnsetLevelSource,
} from './permission-levels.js';
/**
 * `/setting` as data: which config.yaml fields are editable from chat, what each accepts, when a
 * change takes effect, and every string either surface says.
 *
 * ── What this is for ──────────────────────────────────────────────────────────
 * Changing config.yaml otherwise means reaching the machine the daemon runs on, editing YAML, and
 * restarting — and a restart stops every resident agent child. A handful of those fields are not
 * deployment plumbing at all but a decision someone makes on a Tuesday: which agent answers by
 * default, what model an agent should default to, how long an idle conversation keeps its process.
 * Those are exactly the fields that stayed on the user surface instead of being frozen into
 * EXPERIENCE (see config/README.md), and they were paying the heaviest edit cost in the product.
 *
 * ── Why a table rather than a switch ──────────────────────────────────────────
 * One entry per setting drives all of it: the menu rows, the `/help`-style text list, value
 * validation, the config path that gets patched, and the ack sentence. That is the same
 * single-source rule GENERIC_COMMANDS and REVERSE_COMMANDS follow — a settings screen that lists a
 * field it cannot actually write (or writes one it never listed) is the drift worth designing out.
 *
 * ── What is deliberately NOT here ─────────────────────────────────────────────
 * `access.allowFrom`, platform credentials, the `agents[]` shape (harness/command/args/env/cwd) and
 * `routing.pipeline`. Those are refused BY NAME (see NOT_EDITABLE) rather than merely absent,
 * because "nothing happened" is the failure mode this repo avoids. The reasons differ and are worth
 * keeping distinct: the allowlist is the one field where a wrong tap locks the operator out of their
 * own bot with no path back from chat; credentials have no business in a chat log; a routing rule is
 * a structure, not a value a picker can offer.
 *
 * ── Its relationship to `/model` ──────────────────────────────────────────────
 * `/model` sets a RUNTIME override for one conversation and is forgotten on restart. `/setting
 * model.<agent>` writes the persisted default. The override outranks the default (see
 * agent-acp.ts applyModelPreference), so an ack says so when one is in the way.
 *
 * ── Why auto review is in this table ──────────────────────────────────────────
 * `review.agent` and `review.model` are the same kind of Tuesday decision as the rest: which agent
 * reviews a quiet conversation — and, when its own model is the wrong trade for the job, which
 * model reviews use — is a judgement about cost and quality, not deployment plumbing. Leaving it
 * to a file edit meant the feature could only be turned on by someone with a shell, on the machine
 * that runs the daemon. Two things make it safe enough for chat. Any agent can review, because
 * what a reviewer may do is the gateway's to decide, not the agent's: its tools are switched off
 * where the harness allows it and every permission it asks for is refused (AGENTS.md invariant 8,
 * daemon/review-run.ts) — so the row offers every agent. And the sweep re-reads `review` from the
 * live Config at the start of every pass (daemon/review.ts `reviewer()`), so a change lands on the
 * next sweep, within a minute, without restarting anything. The other kind of reviewer,
 * `review.api`, carries a URL and a key and stays in config.yaml: picking an agent here replaces
 * it, but nothing here writes one.
 *
 * ── Why an agent's permission level is in this table ──────────────────────────
 * `agents[].permissions` is the one field of an agent definition besides its model that is here,
 * though the rest of the definition is refused by name. How an agent is launched is a definition;
 * how much it may do without asking is a decision the person makes per task — plan this, then let
 * it edit — and making it a file edit and a `/reload` meant nobody made it. Three things make it
 * safe from chat (AGENTS.md security invariant 1). Only a person reaches this table: `/setting` is
 * read off a person's own message (ConversationRegistry, before the merger), and no reverse command
 * writes a setting — what an agent sends, schedules or hands a sub-agent reaches the merger as a
 * prompt, never as a command. Lowering the level from chat grants nothing new: whoever can type
 * here is in access.allowFrom, which is already everyone who could answer the agent's permission
 * buttons with Allow. And a level that asks keeps invariant 1's direction — a request that cannot
 * be put to anyone, or that nobody answers, is declined, never approved. Like `delegation.confirm`,
 * this is an interface boundary, not code enforcement: an agent on the gateway's own machine as the
 * same user can edit config.yaml.
 *
 * ── Why an iteration's roles are in this table ────────────────────────────────
 * `iterate.<role>` is who does what in an iteration that names no agent of its own (core/iterate.ts
 * resolveRole). A row of these is named by its ROLE (`target`), and an agent may well be called
 * `main`: iterateSetting tells the two apart. A model and an effort belong to the agent they were
 * chosen for, so their rows exist only while the role has one, and go when it changes.
 */

/** The settings this gateway can write. Everything else is refused by name. */
export type SettingId =
  | 'agent'
  | 'model'
  | 'permissions'
  | 'delegation'
  | 'idle'
  | 'keep-context'
  | 'scope'
  | 'stream'
  | 'voice'
  | 'cleanup'
  | 'review.agent'
  | 'review.model'
  | 'iterate.agent'
  | 'iterate.model'
  | 'iterate.effort'
  | 'locale';

/** One field of a role's default in `iterate:`. */
type IterateField = 'agent' | 'model' | 'effort';
const ITERATE_FIELDS: readonly IterateField[] = ['agent', 'model', 'effort'];

/** The settings whose `target` is a role. Tested ahead of a switch over the rest, which stays exhaustive. */
export function isIterateId(id: SettingId): id is `iterate.${IterateField}` {
  return ITERATE_FIELDS.some((f) => id === `iterate.${f}`);
}

/** The role and field an `iterate.*` row is about; undefined for every other row. */
export function iterateSetting(row: Pick<SettingRow, 'id' | 'target'>): { role: Role; field: IterateField } | undefined {
  const role = ROLES.find((r) => r === row.target);
  const field = ITERATE_FIELDS.find((f) => row.id === `iterate.${f}`);
  return role && field ? { role, field } : undefined;
}

/**
 * When a change reaches the running daemon.
 *
 * - `live`     — the runtime re-reads this value per message, so patching the in-memory Config is
 *                the whole job.
 * - `next-session` — the value is read when an agent child is spawned, so a resident one keeps the
 *                old value until it is disposed (`/new`, an idle reclaim, a restart).
 * - `restart`  — written to the file only. Used where applying it live would change something
 *                under the user's feet more surprisingly than a restart would.
 */
export type SettingEffect = 'live' | 'next-session' | 'restart';

/** One selectable value of a setting. `raw` is what the parser accepts; `label` is what a button shows. */
export interface SettingOption {
  raw: string;
  /**
   * What a chat button shows. It stays whole — a button has one line, so the value and its
   * explanation are joined with a dash.
   */
  label: string;
  /**
   * The value alone, for a screen that draws the label and its explanation as two lines (the web
   * UI's settings screen). Absent where `label` has no explanation to separate.
   */
  title?: string;
  /** The explanation `label` appends after its dash, when there is one. */
  detail?: string;
}

/**
 * One line of the settings screen: a setting, its target when it has one, and its current value.
 *
 * Built fresh from the Config every time a menu is opened or a list is printed, so the value shown
 * is never a cached one. Row ORDER is stable (see settingsRows) because a menu button carries an
 * index into it.
 */
export interface SettingRow {
  id: SettingId;
  /** The agent a per-agent setting applies to, or the role an `iterate.*` one does; absent for global ones. */
  target?: string;
  /**
   * On a per-agent row: the agent is one a host's pod declares (config/pods.ts), so the value is
   * written to config.yaml's `podModels` / `podPermissions` over the pod's own. On a model row
   * `model` is what the pod says (absent: nothing). Absent for an agent config.yaml defines.
   */
  pod?: { model?: string };
  /** Menu label, e.g. `Default model · cc`. */
  label: string;
  /** Current value, already formatted for display. */
  value: string;
  /** The option that value is, where it cannot be read back off `value` (settingCurrentRaw). */
  raw?: string;
  /**
   * Nothing is set, and `value` is what that means rather than a stored value: a permission row
   * with no `agents[].permissions` shows the level its mode implies (unsetLevel). A screen draws
   * it as a placeholder.
   */
  unset?: boolean;
  /** Where the value comes from, when that is not the file (`not set · from its mode`). */
  valueNote?: string;
  effect: SettingEffect;
}

/**
 * What the daemon knows that the config does not: which agent is answering here, and what models it
 * currently offers.
 */
export interface SettingsContext {
  /** The agent answering the conversation `/setting` was typed in — the default target of `model`. */
  boundAgent: string;
  /**
   * Models that agent offers right now, as its live ACP session reports them; empty when there is
   * no live session or the harness reports no selector.
   */
  models: readonly ModelOption[];
  /**
   * What the gateway knows of ANY agent's model list (daemon/model-catalog.ts) — the answer for
   * every agent that is not answering here. A model list only exists on a live session, and this
   * conversation has at most one, so for the others the daemon asks: from another conversation's
   * live session, from what it learned before, or by bringing a session up just to ask. Absent:
   * nothing can ask (a test, a caller without a catalog), and the hint says to type a name.
   */
  lists?: (agentId: string) => AgentModelList | undefined;
  /**
   * What the gateway knows of an agent's session modes (the same catalog), which decide the
   * permission levels its row offers. Absent: the modes are unknown, so a permission row offers
   * none and asks for one to be typed.
   */
  modes?: (agentId: string) => AgentModes | undefined;
  /** What the gateway knows of an agent's effort levels (the same catalog). Absent: a level can only be typed. */
  efforts?: (agentId: string) => AgentEfforts | undefined;
  /** The pods' agents and the model each pod gives, so a key resolves to a row that knows it. */
  pods?: PodModels;
}

/** What is known of one agent's model list. */
export type AgentModelList =
  /** Asked, and this is the answer. */
  | { kind: 'list'; options: readonly ModelOption[] }
  /** Being asked now. */
  | { kind: 'loading' }
  /** Asked, and the harness offers no model choice (no `model` select option). */
  | { kind: 'none' }
  /** Could not ask: the agent did not start. */
  | { kind: 'error'; reason: string };

/** What is known of one agent's session modes — AgentModelList's twin, asked by the same session. */
export type AgentModes =
  /**
   * `current` is the mode the session reports — a live one where there is one, else the last the
   * gateway asked about. It is what an unset level is read off (unsetLevel): a session's mode
   * outranks a pinned `options.mode`, which the harness may not have taken. Absent when the source
   * did not report one.
   */
  | { kind: 'list'; options: SessionModeSelector['options']; current?: string }
  | { kind: 'loading' }
  /** Asked, and the harness reports no mode selector. */
  | { kind: 'none' }
  | { kind: 'error'; reason: string };

/** What is known of the effort levels an agent offers, on the model it starts with. */
export type AgentEfforts =
  | { kind: 'list'; options: EffortSelector['options'] }
  | { kind: 'loading' }
  /** Asked, and its model offers none. */
  | { kind: 'none' }
  | { kind: 'error'; reason: string };

/**
 * The agents the hosts' pods declare, each with the model its pod.yaml gives (config/pods.ts
 * podAgentModels). Read from pods.json by the daemon: the merged Config only has the answer, not
 * where it came from.
 */
export type PodModels = ReadonlyMap<string, string | undefined>;

/** Where a setting lives in the config tree. */
export type SettingLocation =
  /** A fixed path (`session.scope`, `routing.default`). */
  | { kind: 'path'; path: string[] }
  /**
   * A field of one `agents[]` entry, named by AGENT ID rather than by index. The index has to be
   * resolved against the file at write time — see daemon/settings-store.ts.
   */
  | { kind: 'agent'; agentId: string; key: 'model' | 'permissions' };

/** Outcome of reading a user-supplied value for a setting. */
export type ParsedSettingValue =
  | {
      kind: 'value';
      /** The value to write. `undefined` means DELETE the key (fall back to the schema default). */
      value: string | number | boolean | undefined;
      /** How the ack spells it. */
      display: string;
      /** An extra sentence the ack should carry (e.g. a model name the agent never advertised). */
      note?: string;
    }
  | { kind: 'invalid'; reason: string };

// ─────────────────────────────── the table ───────────────────────────────

/** Scope options, with what each one means in one clause. */
const SCOPE_OPTIONS = [
  ['per_thread', 'a topic / thread is its own conversation'],
  ['per_channel', 'every lane of a channel shares one'],
  ['per_user', 'one conversation per person, anywhere'],
  ['shared', 'one conversation for the whole deployment'],
] as const satisfies ReadonlyArray<readonly [SessionScope, string]>;

/**
 * Idle-reclaim presets.
 *
 * Offered as buttons because the useful answers are few and far apart — the question is "minutes,
 * an hour, or half a day", not a number. The typed form still takes any `<n>m` / `<n>h`.
 */
const IDLE_PRESETS = ['off', '15m', '1h', '4h', '12h'] as const;

/** Around how long the models' prompt caches last: 5 minutes, half an hour, an hour. */
const KEEP_CONTEXT_PRESETS = ['5m', '15m', '30m', '50m', '2h', 'off'] as const;

/** Upper bound on a typed duration: past a month the value is a typo, not a policy. */
const MAX_DURATION_MS = 30 * 24 * 3_600_000;

/** Tokens that clear an optional field back to its default (`agents[].model`). */
const CLEAR_TOKENS = new Set(['-', 'default', 'unset', 'clear', 'none']);

/**
 * Tokens that turn auto review off. `off` is the word both surfaces print, and the rest are the
 * clearing vocabulary this table already uses, so `/setting review -` does what it says everywhere
 * else rather than looking for an agent literally named "-".
 */
const REVIEW_OFF = new Set(['off', ...CLEAR_TOKENS]);

/**
 * Most options a text answer lists before it stops being scannable on a phone. Past this the answer
 * is a narrower query (or the menu), not a longer message — the same cap MODEL_MATCH_MAX sets.
 */
const DETAIL_OPTION_MAX = 12;

/**
 * Config keys `/setting` recognizes and refuses, with the reason.
 *
 * Keyed by the first dot-segment of what the user typed, so `access`, `access.allowFrom` and
 * `allowFrom` all land on the same sentence. Refusing by name rather than answering "unknown
 * setting" is the point: these are real fields with real names, and the useful reply says where to
 * change them and why they are not here.
 */
const NOT_EDITABLE: Record<string, string> = {
  access: 'the authorization allowlist',
  allowfrom: 'the authorization allowlist',
  platforms: 'platform credentials and instances',
  token: 'platform credentials and instances',
  agents: 'an agent definition beyond its model and permissions',
  harness: 'an agent definition beyond its model and permissions',
  command: 'an agent definition beyond its model and permissions',
  args: 'an agent definition beyond its model and permissions',
  env: 'an agent definition beyond its model and permissions',
  cwd: 'an agent definition beyond its model and permissions',
  hooks: "an agent's pre-launch hook",
  prelaunch: "an agent's pre-launch hook",
  routing: 'the routing pipeline',
  pipeline: 'the routing pipeline',
  display: 'reply decoration (header / footer / reactions)',
  header: 'reply decoration (header / footer / reactions)',
  footer: 'reply decoration (header / footer / reactions)',
  reactions: 'reply decoration (header / footer / reactions)',
  chat: 'per-platform response gating',
  requiremention: 'per-platform response gating',
  allowbots: 'per-platform response gating',
  channels: 'per-platform response gating',
  autothread: 'per-platform response gating',
  tools: 'the streaming experience',
  inbound: 'the streaming experience',
  attachments: 'the streaming experience',
  ipc: 'the streaming experience',
  // Reached only when no row matched — i.e. anything under `voice.` other than its two switches,
  // or a switch itself on a deployment with no `voice:` block.
  voice: 'voice transcription beyond its two switches',
  cleanup: 'voice transcription beyond its two switches',
  transcriber: 'voice transcription beyond its two switches',
  vocabulary: 'voice transcription beyond its two switches',
  // Security invariant 12: only config.yaml may configure or enable plugins.
  plugins: 'trusted plugins',
  plugin: 'trusted plugins',
};

/**
 * Why each refused group is refused. Split from NOT_EDITABLE so a group's reason is written once,
 * however many spellings reach it.
 */
const REFUSAL_REASON: Record<string, string> = {
  'the authorization allowlist':
    'one wrong value there locks you out of your own bot, and chat is the surface you would be locked out of',
  'platform credentials and instances':
    'they need a restart, and a credential has no business in a chat log',
  'an agent definition beyond its model and permissions':
    'how an agent is launched is an edit to its definition, not a value to pick from a list',
  "an agent's pre-launch hook":
    'it is a shell command this machine runs, and setting one from chat would be running commands on it remotely',
  'the routing pipeline': 'a routing rule is a structure, not a single value to pick',
  'reply decoration (header / footer / reactions)': 'it is not wired into /setting',
  'per-platform response gating': 'it is not wired into /setting',
  'the streaming experience':
    'it is not in config.yaml at all — those values are frozen in the code on purpose (see src/config/README.md)',
  'voice transcription beyond its two switches':
    'the transcriber is an endpoint and a key, the vocabulary is a list, and turning the feature on is a `voice:` block to add, not a value to pick (`/setting voice` and `/setting cleanup` appear once it exists)',
  'trusted plugins':
    'enabling a plugin trusts it to execute code as the gateway OS account, so only direct edits to config.yaml may configure or enable plugins (security invariant 12)',
};

/** Full config paths accepted as aliases for the short keys, so both spellings work. */
const KEY_ALIASES: Record<string, SettingId> = {
  agent: 'agent',
  'routing.default': 'agent',
  default: 'agent',
  model: 'model',
  permissions: 'permissions',
  permission: 'permissions',
  delegation: 'delegation',
  'delegation.confirm': 'delegation',
  scope: 'scope',
  'session.scope': 'scope',
  idle: 'idle',
  idletimeout: 'idle',
  'session.idletimeoutms': 'idle',
  // `schedule` alone is the task list (conversation-commands.ts).
  'keep-context': 'keep-context',
  keepcontext: 'keep-context',
  'schedule.keepcontextms': 'keep-context',
  stream: 'stream',
  streaming: 'stream',
  'stream.enabled': 'stream',
  voice: 'voice',
  'voice.confirm': 'voice',
  voiceconfirm: 'voice',
  cleanup: 'cleanup',
  'voice.cleanup': 'cleanup',
  voicecleanup: 'cleanup',
  'voice-cleanup': 'cleanup',
  // `review` alone is the reviewer: the model is the optional half, and the one a bare word would
  // surprise someone into setting ("/setting review off" must turn the feature off, not clear a
  // model that is following its agent).
  review: 'review.agent',
  'review.agent': 'review.agent',
  reviewer: 'review.agent',
  'review.model': 'review.model',
  locale: 'locale',
  'config.locale': 'locale',
  lang: 'locale',
  language: 'locale',
};

// ─────────────────────────────── reading ───────────────────────────────

/** `cc · claude`, or just the id when the harness name says nothing (custom). */
function agentLabel(cfg: Pick<Config, 'agents'>, id: string): string {
  const name = agentDisplayName(
    cfg.agents.find((a) => a.id === id),
    id
  );
  return name === id ? id : `${id} · ${name}`;
}

/** `off` / `15m` / `1h` — the same vocabulary the parser accepts, so a read value can be typed back. */
export function formatIdle(ms: number): string {
  if (ms <= 0) return 'off';
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.round(ms / 60_000)}m`;
}

/** The three tiers of `delegation.confirm`, in the words both surfaces print. */
export function delegationValue(confirm: Config['delegation']['confirm']): 'on' | 'first' | 'off' {
  if (confirm === 'first') return 'first';
  return confirm ? 'on' : 'off';
}

/** What an unset `agents[].model` means: the harness picks. */
const MODEL_UNSET = '(harness default)';

/**
 * What an unset `review.model` means: the reviewer's own `model`, or the harness default when the
 * agent has none either. Deliberately not MODEL_UNSET — a review does not fall back to the harness
 * before it falls back to the agent.
 */
const REVIEW_MODEL_UNSET = "agent's own";

/** The reviewer's row value: off, the agent, the endpoint — never a stale id dressed up as a name. */
function reviewAgentValue(cfg: Config): string {
  if (cfg.review?.api) return `api · ${cfg.review.api.model}`;
  return cfg.review?.agent ? agentLabel(cfg, cfg.review.agent) : 'off';
}

/** The review model's row value, with the inherited case said rather than left blank. */
function reviewModelValue(cfg: Config): string {
  if (!cfg.review) return 'off';
  if (cfg.review.api) return `${cfg.review.api.model} (review.api)`;
  return cfg.review.model ?? REVIEW_MODEL_UNSET;
}

/**
 * Every row of the settings screen, in a stable order.
 *
 * `model` expands to one row per configured agent — a deployment with two harnesses has two
 * defaults to set, and folding them into one row would make the screen lie about which one it
 * shows. Order is config order, so the rows (and therefore the button indices) are stable across
 * restarts.
 *
 * `modes` is what the gateway knows of each agent's session modes, for the permission rows: an
 * unset level is read off the mode a session reports, which only the daemon can answer.
 */
export function settingsRows(
  cfg: Config,
  pods?: PodModels,
  modes?: (agentId: string) => AgentModes | undefined,
  locale: Locale = localeOf(cfg)
): SettingRow[] {
  const rows: SettingRow[] = [
    {
      id: 'agent',
      label: tSettings(locale, 'row.agent.label'),
      value: agentLabel(cfg, cfg.routing.default),
      effect: 'live',
    },
  ];
  for (const agent of cfg.agents) {
    const podModel = pods?.get(agent.id);
    rows.push({
      id: 'model',
      target: agent.id,
      label: tSettings(locale, 'row.model.label', { target: agent.id }),
      value: agent.model ?? (locale === 'zh-CN' ? '宿主默认' : MODEL_UNSET),
      effect: 'next-session',
      ...(pods?.has(agent.id) ? { pod: podModel !== undefined ? { model: podModel } : {} } : {}),
    });
  }
  // One permission row per agent, after the model rows, for the reason those are one per agent.
  for (const agent of cfg.agents) rows.push(permissionRow(agent, pods, modes, locale));
  rows.push(
    {
      id: 'delegation',
      label: tSettings(locale, 'row.delegation.label'),
      value: delegationValue(cfg.delegation.confirm),
      effect: 'live',
    },
    {
      id: 'idle',
      label: tSettings(locale, 'row.idle.label'),
      value: formatIdle(cfg.session.idleTimeoutMs),
      effect: 'live',
    },
    {
      id: 'keep-context',
      label: tSettings(locale, 'row.keepContext.label'),
      value: formatIdle(cfg.schedule.keepContextMs),
      effect: 'live',
    },
    {
      id: 'scope',
      label: tSettings(locale, 'row.scope.label'),
      value: cfg.session.scope,
      effect: 'restart',
    },
    {
      id: 'stream',
      label: tSettings(locale, 'row.stream.label'),
      value: cfg.stream.enabled ? 'on' : 'off',
      effect: 'live',
    }
  );
  // Only where transcription is configured: a switch for a feature that is off is a row that can
  // be set and does nothing. Last, so the rows above keep their indices either way.
  if (cfg.voice) {
    rows.push(
      {
        id: 'voice',
        label: tSettings(locale, 'row.voice.label'),
        value: cfg.voice.confirm ? 'on' : 'off',
        effect: 'live',
      },
      {
        id: 'cleanup',
        label: tSettings(locale, 'row.cleanup.label'),
        value: cfg.voice.cleanup ? 'on' : 'off',
        effect: 'live',
      }
    );
  }
  // Last, so every row above keeps the index a menu frozen earlier may still carry. Both are shown
  // even when review is off: the model row is where "follow the reviewer's own model" is read, and
  // hiding it would leave the screen unable to say what turning review on would use.
  rows.push(
    {
      id: 'review.agent',
      label: tSettings(locale, 'row.reviewAgent.label'),
      value: reviewAgentValue(cfg),
      effect: 'live',
    },
    {
      id: 'review.model',
      label: tSettings(locale, 'row.reviewModel.label'),
      value: reviewModelValue(cfg),
      effect: 'live',
    },
    {
      id: 'locale',
      label: tSettings(locale, 'row.locale.label'),
      value: localeLabel(cfg.locale),
      effect: 'live',
    },
    ...ROLES.flatMap((role) => iterateRows(cfg, role, locale))
  );
  return rows;
}

/** One role of an iteration: its agent, and once that is chosen, the model and effort it runs at. */
function iterateRows(cfg: Config, role: Role, locale: Locale): SettingRow[] {
  const own = cfg.iterate?.[role];
  const name = tSettings(locale, `iterate.role.${role}`);
  const rows: SettingRow[] = [
    {
      id: 'iterate.agent',
      target: role,
      label: tSettings(locale, 'row.iterate.label', { role: name }),
      value: own ? agentLabel(cfg, own.agent) : iterateFallback(cfg, locale),
      raw: own?.agent ?? '-',
      // Not refused at load (config/schema.ts): a pod's agents come and go.
      ...(own && !findAgent(cfg, own.agent) ? { valueNote: tSettings(locale, 'iterate.gone') } : {}),
      effect: 'next-session',
    },
  ];
  if (!own) return rows;
  for (const field of ['model', 'effort'] as const) {
    const value = own[field];
    rows.push({
      id: `iterate.${field}`,
      target: role,
      label: tSettings(locale, 'row.iterate.fieldLabel', { role: name, field: tSettings(locale, `field.${field}`) }),
      value: value ?? tSettings(locale, 'unset.iterate'),
      raw: value ?? '-',
      ...(value === undefined ? { unset: true } : {}),
      effect: 'next-session',
    });
  }
  return rows;
}

/** What a role with no agent chosen goes to (core/iterate.ts resolveRole's `fallback`). */
function iterateFallback(cfg: Config, locale: Locale): string {
  return tSettings(locale, 'unset.iterateAgent', { agent: cfg.routing.default });
}

/**
 * One permission row. Unset approves everything the agent asks and leaves the harness's mode alone
 * (config/schema.ts says why) — but a full-access mode asks nothing at all, so that case shows
 * `full`. A session's mode outranks the pinned one, which the harness may not have taken
 * (unsetLevel), and the row says which it read.
 */
function permissionRow(
  agent: AgentDef,
  pods: PodModels | undefined,
  modes?: (agentId: string) => AgentModes | undefined,
  locale: Locale = 'en'
): SettingRow {
  const unset = agent.permissions === undefined;
  const known = modes?.(agent.id);
  const live = known?.kind === 'list' ? known.current : undefined;
  const inferred = unsetLevel(agent, live);
  return {
    id: 'permissions',
    target: agent.id,
    label: tSettings(locale, 'row.permissions.label', { target: agent.id }),
    value: agent.permissions ?? inferred.level,
    ...(unset ? { unset: true, valueNote: unsetNote(inferred.from, locale) } : {}),
    effect: 'live',
    ...(pods?.has(agent.id) ? { pod: {} } : {}),
  };
}

/**
 * Where an unset permission row's level was read from, in the words a screen puts beside the value.
 * `none` says only that nothing is stored: there is no mode to name, and claiming one would be the
 * "from its mode" a harness with no modes cannot honour.
 */
function unsetNote(from: UnsetLevelSource, locale: Locale = 'en'): string {
  switch (from) {
    case 'session':
      return tSettings(locale, 'unset.permissionSession');
    case 'pin':
      return tSettings(locale, 'unset.permissionPin');
    case 'none':
      return tSettings(locale, 'unset.permissionNone');
  }
}

/** One sentence on what a setting decides — the detail screen's subtitle. */
export function settingDescription(row: SettingRow, locale: Locale = 'en'): string {
  const { id } = row;
  if (isIterateId(id)) return tSettings(locale, `desc.${id}`);
  switch (id) {
    case 'agent':
      return tSettings(locale, 'desc.agent');
    case 'model':
      return tSettings(locale, 'desc.model', { target: row.target ?? '' });
    case 'permissions':
      return tSettings(locale, 'desc.permissions', { target: row.target ?? '' });
    case 'delegation':
      return tSettings(locale, 'desc.delegation');
    case 'idle':
      return tSettings(locale, 'desc.idle');
    case 'keep-context':
      return tSettings(locale, 'desc.keepContext');
    case 'scope':
      return tSettings(locale, 'desc.scope');
    case 'stream':
      return tSettings(locale, 'desc.stream');
    case 'voice':
      return tSettings(locale, 'desc.voice');
    case 'cleanup':
      return tSettings(locale, 'desc.cleanup');
    case 'review.agent':
      return tSettings(locale, 'desc.reviewAgent');
    case 'review.model':
      return tSettings(locale, 'desc.reviewModel');
    case 'locale':
      return tSettings(locale, 'desc.locale');
    default: {
      const _exhaustive: never = id;
      return String(_exhaustive);
    }
  }
}

/** How the ack describes when the change lands. */
function effectText(row: SettingRow, locale: Locale = 'en'): string {
  if (iterateSetting(row)) return tSettings(locale, 'effect.iterate.text');
  switch (row.effect) {
    case 'live':
      return tSettings(locale, 'effect.live.text');
    case 'next-session':
      return tSettings(locale, 'effect.nextSession.text', { target: row.target ?? 'that agent' });
    case 'restart':
      return tSettings(locale, 'effect.restart.text');
    default: {
      const _exhaustive: never = row.effect;
      return String(_exhaustive);
    }
  }
}

/** effectText as a sentence of its own, for a screen's head. */
function effectSentence(row: SettingRow, locale: Locale = 'en'): string {
  if (iterateSetting(row)) return tSettings(locale, 'effect.iterate.sentence');
  switch (row.effect) {
    case 'live':
      return tSettings(locale, 'effect.live.sentence');
    case 'next-session':
      return tSettings(locale, 'effect.nextSession.sentence', { target: row.target ?? 'that agent' });
    case 'restart':
      return tSettings(locale, 'effect.restart.sentence');
    default: {
      const _exhaustive: never = row.effect;
      return String(_exhaustive);
    }
  }
}

/**
 * The same fact as effectText, in the two or three words a settings row can carry. Live changes say
 * nothing: a badge on every row would stop meaning anything.
 */
function effectLabel(row: SettingRow, locale: Locale = 'en'): string | undefined {
  switch (row.effect) {
    case 'live':
      return undefined;
    case 'next-session':
      return tSettings(locale, 'effect.nextSession.label');
    case 'restart':
      return tSettings(locale, 'effect.restart.label');
    default: {
      const _exhaustive: never = row.effect;
      return String(_exhaustive);
    }
  }
}

/**
 * The heading a row sits under on a screen. It is presentation, but it belongs here with the rest
 * of the table: a new setting that falls through to the default is a compile error, not a row
 * stranded under the wrong heading.
 *
 * The per-agent rows are one group, headed by the default agent and then one row per agent, rather
 * than a row per agent each titled "Default model": with ten agents that was ten identical titles
 * in a column, and the switch for sub-agent confirmation lost among them (reported 2026-11-05).
 * The model and permission rows for an agent are merged into that one row (settingsListScreen), so
 * a setting added per agent later joins them instead of growing a third run of headings.
 */
function settingGroup(row: SettingRow, locale: Locale = 'en'): string {
  switch (row.id) {
    case 'agent':
    case 'model':
    case 'permissions':
      return tSettings(locale, 'group.agents');
    case 'delegation':
      return tSettings(locale, 'group.subagents');
    case 'idle':
    case 'keep-context':
    case 'scope':
      return tSettings(locale, 'group.conversations');
    case 'stream':
      return tSettings(locale, 'group.replies');
    case 'voice':
    case 'cleanup':
      return tSettings(locale, 'group.voice');
    case 'review.agent':
    case 'review.model':
      return tSettings(locale, 'group.reviews');
    case 'iterate.agent':
    case 'iterate.model':
    case 'iterate.effort':
      return tSettings(locale, 'group.iterate');
    case 'locale':
      return tSettings(locale, 'group.general');
    default: {
      const _exhaustive: never = row.id;
      return String(_exhaustive);
    }
  }
}

/** A sentence under a group heading, for what every row in it shares. */
function settingGroupNote(row: SettingRow, locale: Locale = 'en'): string | undefined {
  // The Agents group's first row is the default agent, and its note speaks for the per-agent rows
  // below: what each setting is and when it lands. The levels' meanings stay on the value screen —
  // spelling them out here ran to nine lines on a phone (2026-11-18).
  if (row.id === 'agent') {
    return tSettings(locale, 'group.note.agents');
  }
  if (row.id === 'review.agent') {
    return tSettings(locale, 'group.note.reviews');
  }
  if (row.id === 'iterate.agent') {
    return tSettings(locale, 'group.note.iterate');
  }
  return undefined;
}

/**
 * One line on what a row decides, for a screen that lists every setting at once — settingDescription
 * is the paragraph a single setting's own screen has room for. A model or permission row has none:
 * its group says it.
 */
function settingHint(row: SettingRow, locale: Locale = 'en'): string | undefined {
  const { id } = row;
  if (isIterateId(id)) return id === 'iterate.agent' ? tSettings(locale, `hint.iterate.${iterateSetting(row)!.role}`) : undefined;
  switch (id) {
    case 'agent':
      return tSettings(locale, 'hint.agent');
    case 'model':
    case 'permissions':
      return undefined;
    case 'delegation':
      return tSettings(locale, 'hint.delegation');
    case 'idle':
      return tSettings(locale, 'hint.idle');
    case 'keep-context':
      return tSettings(locale, 'desc.keepContext');
    case 'scope':
      return tSettings(locale, 'hint.scope');
    case 'stream':
      return tSettings(locale, 'hint.stream');
    case 'voice':
      return tSettings(locale, 'hint.voice');
    case 'cleanup':
      return tSettings(locale, 'hint.cleanup');
    case 'review.agent':
      return tSettings(locale, 'hint.reviewAgent');
    case 'review.model':
      return tSettings(locale, 'hint.reviewModel');
    case 'locale':
      return tSettings(locale, 'hint.locale');
    default: {
      const _exhaustive: never = id;
      return String(_exhaustive);
    }
  }
}

/**
 * How a screen lets a row be changed (`SettingsScreenControl`). The table's call rather than the
 * page's, for the reason settingGroup is here: a new setting must be given a control to compile.
 *
 * On/off settings are switches and the short closed lists are choices, both written from the row
 * itself — one tap, where the button menu needs two and a Back. The model is the one that keeps its
 * own screen: its list can run to a hundred names, has to be asked of the agent, and takes a name
 * the list does not have. A permission level is a choice whose options depend on the agent's modes:
 * until they are known it has none, so rowControl draws it as a row with its own screen, and
 * opening that screen asks for them (ConversationRegistry.settingOptionsFor).
 */
export function settingControl(row: SettingRow): 'switch' | 'choice' | 'list' {
  switch (row.id) {
    case 'stream':
    case 'voice':
    case 'cleanup':
      return 'switch';
    case 'agent':
    case 'permissions':
    case 'delegation':
    case 'idle':
    case 'keep-context':
    case 'scope':
    case 'review.agent':
    case 'iterate.agent':
    case 'locale':
      return 'choice';
    case 'model':
    case 'review.model':
    case 'iterate.model':
    // Not a choice, though its list is short: the levels are the model's, and a role may name another.
    case 'iterate.effort':
      return 'list';
    default: {
      const _exhaustive: never = row.id;
      return _exhaustive;
    }
  }
}

// ─────────────────────────────── key resolution ───────────────────────────────

/** Outcome of resolving what the user typed after `/setting`. */
export type KeyResolution =
  | { kind: 'row'; row: SettingRow }
  /** A real config field that is deliberately not editable from chat. */
  | { kind: 'refused'; text: string }
  /** Not a name this gateway knows at all. */
  | { kind: 'unknown'; key: string };

function refusalText(group: string, key: string, locale: Locale): string {
  if (locale === 'zh-CN') {
    return (
      `\`${key}\` 无法在聊天中修改 —— ${group}必须在配置文件中修改，因为 ` +
      `${REFUSAL_REASON[group] ?? '此处未提供该项'}。\n` +
      (group === NOT_EDITABLE.platforms ? '编辑 config.yaml 并重启网关守护进程。' : '编辑 config.yaml，然后发送 /reload。')
    );
  }
  return (
    `\`${key}\` is not editable from chat — ${group} stays in the file, because ` +
    `${REFUSAL_REASON[group] ?? 'it is not offered here'}.\n` +
    (group === NOT_EDITABLE.platforms ? 'Edit config.yaml and restart the daemon.' : 'Edit config.yaml, then send /reload.')
  );
}

/**
 * Resolve a typed key to a row.
 *
 * Accepts the short key (`model`), the short key with a target (`model.cc`), and the full config
 * path (`agents.cc.model`, `session.idleTimeoutMs`) — an operator who knows the file should not have
 * to learn a second vocabulary, and someone on a phone should not have to type the first one.
 *
 * A bare per-agent key targets the agent answering HERE: unqualified means here and now, which is
 * the only target a phone user can be expected to have in mind.
 */
export function resolveSettingKey(
  key: string,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = localeOf(cfg)
): KeyResolution {
  const norm = key.trim().replace(/^\//, '').toLowerCase();
  if (!norm) return { kind: 'unknown', key };

  const rows = settingsRows(cfg, ctx.pods, ctx.modes, locale);
  const perAgent = perAgentTarget(norm, cfg);
  if (perAgent !== undefined) {
    if (perAgent.target === null) {
      return {
        kind: 'refused',
        text: locale === 'zh-CN'
          ? `不存在该名称的代理。已配置的代理：${cfg.agents.map((a) => a.id).join(', ')}。`
          : `No agent named there. Configured agents: ${cfg.agents.map((a) => a.id).join(', ')}.`,
      };
    }
    const row = rows.find((r) => r.id === perAgent.id && r.target === perAgent.target);
    if (row) return { kind: 'row', row };
  }
  if (norm === 'iterate' || norm.startsWith('iterate.')) return iterateKey(norm, rows, locale);

  const id = KEY_ALIASES[norm];
  if (id === 'model' || id === 'permissions') {
    // A bare `model` / `permissions`: the agent answering this conversation.
    const row = rows.find((r) => r.id === id && r.target === ctx.boundAgent);
    if (row) return { kind: 'row', row };
  } else if (id) {
    const row = rows.find((r) => r.id === id);
    if (row) return { kind: 'row', row };
  }

  const group = NOT_EDITABLE[norm.split('.')[0] ?? ''];
  if (group) {
    return { kind: 'refused', text: refusalText(group, key, locale) };
  }
  return { kind: 'unknown', key };
}

/** `iterate.<role>.<field>`, as in config.yaml; `iterate.<role>` alone is its agent. */
function iterateKey(norm: string, rows: readonly SettingRow[], locale: Locale): KeyResolution {
  const [, role, field = 'agent', ...rest] = norm.split('.');
  const named = role !== undefined && rest.length === 0 ? iterateSetting({ id: `iterate.${field}` as SettingId, target: role }) : undefined;
  if (!named) return { kind: 'refused', text: tSettings(locale, 'iterate.keys') };
  const row = rows.find((r) => r.id === `iterate.${named.field}` && r.target === named.role);
  return row ? { kind: 'row', row } : { kind: 'refused', text: tSettings(locale, 'iterate.agentFirst', { key: `iterate.${named.role}.agent` }) };
}

/**
 * The setting and agent a per-agent key names: `model.cc` / `agents.cc.model`, and the same two
 * shapes for `permissions`. `target` is null when the key is shaped that way but names no
 * configured agent; the whole answer is undefined when it is not that shape.
 */
function perAgentTarget(
  norm: string,
  cfg: Pick<Config, 'agents'>
): { id: 'model' | 'permissions'; target: string | null } | undefined {
  const short = /^(model|permissions)\.(.+)$/.exec(norm);
  const full = /^agents\.(.+)\.(model|permissions)$/.exec(norm);
  const id = (short?.[1] ?? full?.[2]) as 'model' | 'permissions' | undefined;
  const wanted = short?.[2] ?? full?.[1];
  if (!id || wanted === undefined) return undefined;
  // Agent ids are case-sensitive in config; match case-insensitively since the key was lowercased.
  return { id, target: cfg.agents.find((a) => a.id.toLowerCase() === wanted)?.id ?? null };
}

// ─────────────────────────────── values ───────────────────────────────

/** A chat button shows the name; a screen shows the id, which is what the status line and `/model` print, with the name under it when they differ. */
function modelOption(m: { value: string; name: string }): SettingOption {
  const name = m.name.trim();
  return { raw: m.value, label: name || m.value, ...(name && name !== m.value ? { title: m.value, detail: name } : {}) };
}

function reviewModelOptions(
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale
): SettingOption[] {
  if (!cfg.review?.agent) return [];
  return [
    ...modelList(row, cfg, ctx).map(modelOption),
    ...(cfg.review.model !== undefined
      ? [{ raw: '-', label: clearedReviewModelLabel(cfg, locale) }]
      : []),
  ];
}

function iterateOptions(row: SettingRow, cfg: Config, ctx: SettingsContext, locale: Locale): SettingOption[] {
  if (row.id === 'iterate.agent') {
    return [{ raw: '-', label: iterateFallback(cfg, locale) }, ...cfg.agents.map((a) => ({ raw: a.id, label: agentLabel(cfg, a.id) }))];
  }
  const listed = row.id === 'iterate.model' ? modelList(row, cfg, ctx) : effortList(row, cfg, ctx);
  return [...listed.map(modelOption), ...(row.unset ? [] : [{ raw: '-', label: tSettings(locale, 'unset.iterate') }])];
}

function effortList(row: SettingRow, cfg: Config, ctx: SettingsContext): EffortSelector['options'] {
  const known = ctx.efforts?.(modelListAgent(row, cfg) ?? '');
  return known?.kind === 'list' ? known.options : [];
}

/** Durations as buttons; `off` alone needs saying what it means. */
function durationOptions(presets: readonly string[], offLabel: string, offDetail: string): SettingOption[] {
  return presets.map((p) => (p === 'off' ? { raw: p, label: offLabel, title: p, detail: offDetail } : { raw: p, label: p, title: p }));
}

function delegationOptions(locale: Locale): SettingOption[] {
  return [
    {
      raw: 'on',
      label: tSettings(locale, 'option.delegation.on'),
      title: 'on',
      detail: tSettings(locale, 'option.delegation.onDetail'),
    },
    {
      raw: 'first',
      label: tSettings(locale, 'option.delegation.first'),
      title: 'first',
      detail: tSettings(locale, 'option.delegation.firstDetail'),
    },
    {
      raw: 'off',
      label: tSettings(locale, 'option.delegation.off'),
      title: 'off',
      detail: tSettings(locale, 'option.delegation.offDetail'),
    },
  ];
}

/** The values a setting offers as buttons. Empty means "typed value only" (see settingDetailText). */
export function settingOptions(
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = localeOf(cfg)
): SettingOption[] {
  const { id } = row;
  if (isIterateId(id)) return iterateOptions(row, cfg, ctx, locale);
  switch (id) {
    case 'locale':
      return SUPPORTED_LOCALES.map((l) => ({
        raw: l.code,
        label: `${l.label} (${l.code})`,
        title: l.label,
        detail: l.code,
      }));
    case 'agent':
      return cfg.agents.map((a) => ({ raw: a.id, label: agentLabel(cfg, a.id) }));
    case 'model':
      // Only the bound agent has a live list to offer (see SettingsContext.models). The clear
      // option is offered whenever a value is set, list or no list.
      return [
        ...modelList(row, cfg, ctx).map(modelOption),
        ...(readSettingValue(row, cfg) !== undefined ? [{ raw: '-', label: clearedModelLabel(row, locale) }] : []),
      ];
    case 'permissions':
      return permissionOptions(row, cfg, ctx, locale);
    case 'review.agent': {
      // Every agent: the review's switches and refusals are the gateway's (daemon/review-run.ts).
      const off = {
        raw: 'off',
        label: tSettings(locale, 'option.review.off'),
        title: 'off',
        detail: tSettings(locale, 'option.review.offDetail'),
      };
      return [
        off,
        ...cfg.agents.map((a) => ({ raw: a.id, label: agentLabel(cfg, a.id) })),
      ];
    }
    case 'review.model':
      return reviewModelOptions(row, cfg, ctx, locale);
    case 'idle':
      return durationOptions(IDLE_PRESETS, tSettings(locale, 'option.idle.never'), tSettings(locale, 'option.idle.neverDetail'));
    case 'keep-context':
      return durationOptions(KEEP_CONTEXT_PRESETS, tSettings(locale, 'option.keepContext.off'), tSettings(locale, 'option.keepContext.offDetail'));
    case 'delegation':
      return delegationOptions(locale);
    case 'scope':
      return SCOPE_OPTIONS.map(([value]) => {
        const key =
          value === 'per_thread'
            ? 'option.scope.perThread'
            : value === 'per_channel'
              ? 'option.scope.perChannel'
              : value === 'per_user'
                ? 'option.scope.perUser'
                : 'option.scope.shared';
        const gloss = tSettings(locale, key);
        return {
          raw: value,
          label: `${value} — ${gloss}`,
          title: value,
          detail: gloss,
        };
      });
    case 'stream':
      return [
        {
          raw: 'off',
          label: tSettings(locale, 'option.stream.off'),
          title: 'off',
          detail: tSettings(locale, 'option.stream.offDetail'),
        },
        {
          raw: 'on',
          label: tSettings(locale, 'option.stream.on'),
          title: 'on',
          detail: tSettings(locale, 'option.stream.onDetail'),
        },
      ];
    case 'voice':
      return [
        {
          raw: 'on',
          label: tSettings(locale, 'option.voice.on'),
          title: 'on',
          detail: tSettings(locale, 'option.voice.onDetail'),
        },
        {
          raw: 'off',
          label: tSettings(locale, 'option.voice.off'),
          title: 'off',
          detail: tSettings(locale, 'option.voice.offDetail'),
        },
      ];
    case 'cleanup':
      return [
        {
          raw: 'on',
          label: tSettings(locale, 'option.cleanup.on'),
          title: 'on',
          detail: tSettings(locale, 'option.cleanup.onDetail'),
        },
        {
          raw: 'off',
          label: tSettings(locale, 'option.cleanup.off'),
          title: 'off',
          detail: tSettings(locale, 'option.cleanup.offDetail'),
        },
      ];
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

/**
 * What the agent's modes are known to be, for its permission row: the mode ids and names, or
 * undefined while they are not known (being asked, never asked, or the agent did not start). No
 * catalog to ask (`ctx.modes` absent) is unknown too, not a harness with none: only a harness that
 * reported none gets `ask` without a mode (offeredLevels).
 */
function knownModes(row: SettingRow, ctx: SettingsContext): SessionModeSelector['options'] | undefined {
  if (!ctx.modes) return undefined;
  const known = row.target ? ctx.modes(row.target) : undefined;
  if (known?.kind === 'list') return known.options;
  return known?.kind === 'none' ? [] : undefined;
}

/**
 * The levels a permission row offers: those its agent's harness has a mode for (offeredLevels),
 * each saying which of the harness's modes it means; `ask` too where it reports none, and `auto`
 * alone for the API agent (offeredLevelsFor). Empty while the modes are not known — the row then
 * opens a screen of its own, which asks for them (settingControl). The value set now is kept even
 * where it is not offered, so a screen never hides what is in force — but a value merely inferred
 * from an unset level's mode (row.unset) is not: tapping it would write something the harness
 * cannot honour.
 */
function permissionOptions(
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = 'en'
): SettingOption[] {
  const def = row.target ? findAgent(cfg, row.target) : undefined;
  // The API agent never asks, so no other level has anything to decide — and its modes need not be
  // known first, since the answer does not depend on them. A value hand-written into config.yaml is
  // not offered back; picking `auto` is how it gets put right.
  if (def && isApiAgent(def)) {
    const detail = apiAgentDetail(locale);
    return [{ raw: 'auto', label: `auto — ${detail}`, title: 'auto', detail }];
  }
  const modes = knownModes(row, ctx);
  // agy's modes are left out in code (agent-acp.ts modesLeftOut), not because the harness cannot
  // report them — so a probe that failed, its login expired, must not take `ask` off the screen.
  const ids = def && HARNESS_FACTS[def.harness].ignoresSessionModes ? [] : modes?.map((m) => m.value);
  if (!ids) return [];
  const offered = def ? offeredLevelsFor(def, ids) : offeredLevels(ids);
  const pinned = def?.options['mode'];
  // A harness with no mode the gateway can set: `ask` there is the gateway's half alone.
  const withoutMode =
    ids.length === 0 ? (def && HARNESS_FACTS[def.harness].ignoresSessionModes ? 'agy' : 'none') : undefined;
  return PERMISSION_LEVELS.filter((l) => offered.includes(l) || (!row.unset && l === row.value)).map((level) => {
    const mode = levelMode(level, ids, pinned === undefined ? undefined : String(pinned));
    const name = mode ? (modes?.find((m) => m.value === mode)?.name ?? mode) : undefined;
    const detail = `${levelDetail(level, withoutMode, locale)}${name ? ` (${name})` : ''}`;
    return { raw: level, label: `${level} — ${detail}`, title: level, detail };
  });
}

/** The configured model of an agent (undefined = unset). */
function cfgModel(cfg: Config, agentId: string | undefined): string | undefined {
  return agentId ? findAgent(cfg, agentId)?.model : undefined;
}

/**
 * The agent whose model list a row offers. A per-agent model row names it in `target`; the review
 * model is the reviewer's list, because that is the model a review would actually pass to
 * `agy --model` (and the one "follow the reviewer" means).
 *
 * Exported because the daemon has to ask the SAME agent for a cold list — see conversation.ts
 * settingOptionsFor, which warms the catalog before the screen is drawn.
 */
export function modelListAgent(row: SettingRow, cfg: Config): string | undefined {
  // A permission row's levels come from the same session as the model list — its modes.
  if (row.id === 'model' || row.id === 'permissions') return row.target;
  if (row.id === 'review.model') return cfg.review?.agent;
  const iterate = iterateSetting(row);
  return iterate && iterate.field !== 'agent' ? cfg.iterate?.[iterate.role]?.agent : undefined;
}

/**
 * What a model row offers to choose from: the bound agent's live list when there is one, else what
 * the daemon has learned of this agent's (SettingsContext.lists). Empty when neither is known.
 */
function modelList(row: SettingRow, cfg: Config, ctx: SettingsContext): readonly ModelOption[] {
  const agentId = modelListAgent(row, cfg);
  if (!agentId) return [];
  if (agentId === ctx.boundAgent && ctx.models.length > 0) return ctx.models;
  const known = ctx.lists?.(agentId);
  return known?.kind === 'list' ? known.options : [];
}

/** What a model row falls back to when the value set here is cleared. */
function clearedModelLabel(row: SettingRow, locale: Locale = 'en'): string {
  if (row.pod?.model) return `${row.pod.model} (pod.yaml)`;
  return locale === 'zh-CN' ? '宿主默认' : MODEL_UNSET;
}

/** What a review model falls back to: the reviewer's own model, named so the choice is explicit. */
function clearedReviewModelLabel(cfg: Config, locale: Locale = 'en'): string {
  if (cfg.review?.agent) {
    return locale === 'zh-CN' ? `跟随 ${cfg.review.agent} (其自身模型)` : `follow ${cfg.review.agent} (its own model)`;
  }
  return locale === 'zh-CN' ? '代理自身模型' : REVIEW_MODEL_UNSET;
}

/**
 * Where a model row's value comes from, for a screen to say: set from the gateway over a pod's,
 * the pod's own, config.yaml's, or nothing (the harness picks).
 */
export function modelSource(row: SettingRow, cfg: Config): 'gateway' | 'pod' | 'config' | 'unset' {
  if (row.pod) {
    if (row.target && cfg.podModels?.[row.target] !== undefined) return 'gateway';
    return row.pod.model !== undefined ? 'pod' : 'unset';
  }
  return cfgModel(cfg, row.target) !== undefined ? 'config' : 'unset';
}

function parseLocaleSetting(input: string, locale: Locale): ParsedSettingValue {
  const norm = normalizeLocale(input);
  if (!norm) {
    return {
      kind: 'invalid',
      reason: locale === 'zh-CN'
        ? `\`${input}\` 不是支持的语言。可选值：${SUPPORTED_LOCALES.map((l) => l.code).join(', ')}。`
        : `\`${input}\` is not a supported locale. One of: ${SUPPORTED_LOCALES.map((l) => l.code).join(', ')}.`,
    };
  }
  return { kind: 'value', value: norm, display: localeLabel(norm) };
}

function parseAgentSetting(input: string, cfg: Config): ParsedSettingValue {
  const match = cfg.agents.find((a) => a.id.toLowerCase() === input.toLowerCase());
  if (!match) {
    return {
      kind: 'invalid',
      reason: `No agent named \`${input}\`. Configured: ${cfg.agents.map((a) => a.id).join(', ')}.`,
    };
  }
  return { kind: 'value', value: match.id, display: agentLabel(cfg, match.id) };
}

function parseScopeValue(input: string): ParsedSettingValue {
  const match = SCOPE_OPTIONS.find(([value]) => value === input.toLowerCase());
  if (!match) {
    return {
      kind: 'invalid',
      reason: `\`${input}\` is not a scope. One of: ${SCOPE_OPTIONS.map(([v]) => v).join(', ')}.`,
    };
  }
  return { kind: 'value', value: match[0], display: match[0] };
}

/**
 * Read a user-supplied value for a setting: the one place both surfaces go through, so a typed
 * `/setting idle 15m` and a tapped `15m` cannot disagree about what they did.
 */
export function parseSettingValue(
  row: SettingRow,
  raw: string,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = localeOf(cfg)
): ParsedSettingValue {
  const input = raw.trim();
  if (!input) return { kind: 'invalid', reason: 'No value given.' };
  const { id } = row;
  if (isIterateId(id)) return parseIterateValue(input, row, cfg, ctx, locale);
  switch (id) {
    case 'locale':
      return parseLocaleSetting(input, locale);
    case 'agent':
      return parseAgentSetting(input, cfg);
    case 'model':
      return parseModelValue(input, row, cfg, ctx, locale);
    case 'permissions':
      return parsePermissionsValue(input, row, cfg, ctx);
    case 'review.agent':
      return parseReviewAgentValue(input, cfg);
    case 'review.model':
      return parseReviewModelValue(input, row, cfg, ctx, locale);
    case 'delegation':
      return parseDelegationValue(input);
    case 'idle':
      return parseDurationValue(input, 'never reclaim');
    case 'keep-context':
      return parseDurationValue(input, 'never ask');
    case 'scope':
      return parseScopeValue(input);
    case 'stream':
    case 'voice':
    case 'cleanup':
      return parseBooleanValue(input);
    default: {
      const _exhaustive: never = id;
      return { kind: 'invalid', reason: String(_exhaustive) };
    }
  }
}

/**
 * A model name for `agents[].model`.
 *
 * Resolved against the live list when there is one — `/setting model glm` should behave like
 * `/model glm` does, because typing a full provider-qualified id on a phone is the thing the menu
 * exists to avoid. Three outcomes, and the third is the interesting one:
 *
 * - one match (exact id wins over substring, as in matchModels): use it;
 * - several: refuse and list them, never guess — picking one silently changes what the agent runs;
 * - none: **accept the string as typed.** The selector is not the set of names a harness accepts.
 *   claude's own `/model` documents aliases the ACP config option never lists (`opusplan`, `best`,
 *   a full model id), and `agents[].model` has always been a free string for exactly that reason.
 *   Refusing here would block a legitimate value on the strength of an incomplete list, so the ack
 *   says the name was not advertised instead.
 */
function parseModelValue(
  input: string,
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = 'en'
): ParsedSettingValue {
  return parseModelName(
    input,
    modelList(row, cfg, ctx),
    row.target ?? 'the agent',
    clearedModelLabel(row, locale)
  );
}

/**
 * A model name against a list that may be empty. The third outcome is the interesting one: a name
 * the list does not have is ACCEPTED (see parseModelValue), with `unlistedNote` saying so when the
 * row's list simply could not be asked for.
 */
function parseModelName(
  input: string,
  listed: readonly ModelOption[],
  target: string,
  cleared: string,
  unlistedNote?: string
): ParsedSettingValue {
  if (CLEAR_TOKENS.has(input.toLowerCase())) {
    return { kind: 'value', value: undefined, display: cleared };
  }
  if (listed.length === 0) {
    return {
      kind: 'value',
      value: input,
      display: input,
      ...(unlistedNote ? { note: unlistedNote } : {}),
    };
  }

  const match = matchModels([...listed], input);
  if (match.kind === 'one') return { kind: 'value', value: match.option.value, display: match.option.value };
  if (match.kind === 'many') {
    const shown = match.matches.slice(0, 12).map((o) => `\`${o.value}\``).join('\n');
    return {
      kind: 'invalid',
      reason: `"${input}" matches ${match.matches.length} of ${target}'s models:\n${shown}`,
    };
  }
  return {
    kind: 'value',
    value: input,
    display: input,
    note: `${target} does not advertise that name — saved as typed, so check it is one the harness accepts.`,
  };
}

/**
 * The reviewer: `off`, or any agent. What it gives up is said in the note — a review model or an
 * endpoint set before, extra arguments the new reviewer would not read — because the writer drops
 * them with this value (daemon/settings-store.ts reviewCompanions), not silently.
 */
function parseReviewAgentValue(input: string, cfg: Config): ParsedSettingValue {
  if (REVIEW_OFF.has(input.toLowerCase())) {
    const gone = [cfg.review?.model ? 'review model' : '', cfg.review?.api ? '`review.api` endpoint' : '']
      .filter(Boolean)
      .join(' and ');
    return {
      kind: 'value',
      value: undefined,
      display: 'off',
      ...(gone ? { note: `The ${gone} set here ${gone.includes(' and ') ? 'are' : 'is'} removed with it.` } : {}),
    };
  }
  const match = cfg.agents.find((a) => a.id.toLowerCase() === input.toLowerCase());
  if (!match) {
    return {
      kind: 'invalid',
      reason: `No agent named \`${input}\`. Configured: ${cfg.agents.map((a) => a.id).join(', ')}.`,
    };
  }
  const notes = [
    cfg.review?.api ? `Reviews went to the \`review.api\` endpoint (${cfg.review.api.model}); that is removed, a review has one reviewer.` : '',
    cfg.review?.args && !REVIEW_ARGS_HARNESSES.has(match.harness)
      ? `\`review.args\` is removed: it is for a custom, gemini or dsh reviewer, and ${match.id} is ${match.harness}.`
      : '',
  ].filter(Boolean);
  return {
    kind: 'value',
    value: match.id,
    display: agentLabel(cfg, match.id),
    ...(notes.length ? { note: notes.join(' ') } : {}),
  };
}

/** A role's agent, model or effort. A new agent takes the model and effort with it (daemon/settings-store.ts). */
function parseIterateValue(
  input: string,
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale
): ParsedSettingValue {
  const iterate = iterateSetting(row);
  const own = iterate && cfg.iterate?.[iterate.role];
  const cleared = { kind: 'value', value: undefined, display: tSettings(locale, 'unset.iterate') } as const;
  if (row.id === 'iterate.agent') {
    const parsed: ParsedSettingValue = CLEAR_TOKENS.has(input.toLowerCase())
      ? { ...cleared, display: iterateFallback(cfg, locale) }
      : parseAgentSetting(input, cfg);
    const sheds = parsed.kind === 'value' && parsed.value !== own?.agent && (own?.model ?? own?.effort) !== undefined;
    return sheds ? { ...parsed, note: tSettings(locale, 'iterate.shed', { agent: own!.agent }) } : parsed;
  }
  // The row was drawn while the role had an agent; the file may have been reloaded since.
  if (!own) return { kind: 'invalid', reason: tSettings(locale, 'iterate.agentFirst', { key: `iterate.${row.target}.agent` }) };
  if (row.id === 'iterate.model') return parseModelName(input, modelList(row, cfg, ctx), own.agent, cleared.display);
  if (CLEAR_TOKENS.has(input.toLowerCase())) return cleared;
  const wanted = input.toLowerCase();
  const listed = effortList(row, cfg, ctx);
  const level = listed.find((o) => o.value.toLowerCase() === wanted) ?? listed.find((o) => o.name.toLowerCase() === wanted);
  if (level) return { kind: 'value', value: level.value, display: level.value };
  return { kind: 'value', value: input, display: input, note: tSettings(locale, 'iterate.effortTyped', { agent: own.agent }) };
}

/** Why the review model is not set here when reviews go to an endpoint. */
const REVIEW_API_MODEL =
  'Reviews go to the `review.api` endpoint, whose model is `review.api.model` in config.yaml, beside its URL and key.';

/** A review model: only meaningful with an agent reviewer, and following it until one is named. */
function parseReviewModelValue(
  input: string,
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = 'en'
): ParsedSettingValue {
  if (cfg.review?.api) return { kind: 'invalid', reason: REVIEW_API_MODEL };
  const reviewer = cfg.review?.agent;
  if (!reviewer) {
    return {
      kind: 'invalid',
      reason: 'Turn auto review on first: `/setting review.agent <agent>`.',
    };
  }
  return parseModelName(
    input,
    modelList(row, cfg, ctx),
    reviewer,
    clearedReviewModelLabel(cfg, locale),
    `${reviewer} did not offer its model list here — saved as typed, so check it is a name that agent accepts.`
  );
}

/**
 * A permission level. Refused when the agent's modes are known and its harness has none for it —
 * the same rule that keeps it off the screen, so typing cannot set what a tap could not — unless
 * it is the level already set (not one merely inferred for an unset row, which nothing stores).
 * The API agent is refused every level but `auto`, with the reason. Taken with a note while the
 * modes are not known.
 */
function parsePermissionsValue(
  input: string,
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext
): ParsedSettingValue {
  const level = parseLevel(input);
  if (!level) {
    return { kind: 'invalid', reason: `\`${input}\` is not a permission level. One of: ${PERMISSION_LEVELS.join(', ')}.` };
  }
  const def = row.target ? findAgent(cfg, row.target) : undefined;
  if (def && isApiAgent(def)) {
    if (level === 'auto') return { kind: 'value', value: level, display: level };
    return {
      kind: 'invalid',
      reason:
        `${row.target} is a fleetherd api-agent: it only calls a cloud API, runs nothing on this ` +
        'machine and never asks for permission, so there is nothing for another level to decide. ' +
        '`auto` is the only level for it.',
    };
  }
  const modes = knownModes(row, ctx);
  // agy's modes are left out whatever a probe says, so the same two levels are accepted for it
  // even while it cannot be asked (permissionOptions).
  const ids = def && HARNESS_FACTS[def.harness].ignoresSessionModes ? [] : modes?.map((m) => m.value);
  if (!ids) {
    return {
      kind: 'value',
      value: level,
      display: level,
      note: `${row.target}'s modes are not known yet. If its harness has none for \`${level}\`, its mode stays as it is and only the answer to its requests changes.`,
    };
  }
  const offered = def ? offeredLevelsFor(def, ids) : offeredLevels(ids);
  if (!offered.includes(level) && (row.unset === true || level !== row.value)) {
    return {
      kind: 'invalid',
      reason: `${row.target}'s harness has no mode for \`${level}\`, so it is not offered there. Offered: ${offered.join(', ')}.`,
    };
  }
  return { kind: 'value', value: level, display: level };
}

/** A duration in milliseconds: `off` (0), or a number with a unit. `off` says what that means for the setting. */
function parseDurationValue(input: string, off: string): ParsedSettingValue {
  const lower = input.toLowerCase();
  if (lower === 'off' || lower === 'never' || lower === '0') {
    return { kind: 'value', value: 0, display: 'off' };
  }
  const m = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/.exec(lower);
  if (!m) {
    // A bare number is rejected rather than assumed: the field is milliseconds, nobody means
    // milliseconds, and guessing minutes would silently set a window 60000× off what was asked.
    return {
      kind: 'invalid',
      reason: `\`${input}\` is not a duration. Use \`off\`, or a number with a unit: \`15m\`, \`90m\`, \`4h\`.`,
    };
  }
  const n = Number(m[1]);
  const ms = m[2]!.startsWith('h') ? n * 3_600_000 : n * 60_000;
  if (ms > MAX_DURATION_MS) {
    return { kind: 'invalid', reason: `At most 30 days (\`720h\`). Use \`off\` to ${off}.` };
  }
  return { kind: 'value', value: ms, display: formatIdle(ms) };
}

/** Where this row's value is stored. The writer resolves an agent index against the file. */
export function settingLocation(row: SettingRow): SettingLocation {
  const { id } = row;
  if (isIterateId(id)) return { kind: 'path', path: ['iterate', row.target!, id.slice('iterate.'.length)] };
  switch (id) {
    case 'agent':
      return { kind: 'path', path: ['routing', 'default'] };
    case 'model':
      // A pod's agent is not in config.yaml's `agents:`; the gateway's say over its model is.
      if (row.pod) return { kind: 'path', path: ['podModels', row.target!] };
      return { kind: 'agent', agentId: row.target!, key: 'model' };
    case 'permissions':
      // A pod's agent, like its model: the gateway's say is `podPermissions`.
      if (row.pod) return { kind: 'path', path: ['podPermissions', row.target!] };
      return { kind: 'agent', agentId: row.target!, key: 'permissions' };
    case 'delegation':
      return { kind: 'path', path: ['delegation', 'confirm'] };
    case 'idle':
      return { kind: 'path', path: ['session', 'idleTimeoutMs'] };
    case 'keep-context':
      return { kind: 'path', path: ['schedule', 'keepContextMs'] };
    case 'scope':
      return { kind: 'path', path: ['session', 'scope'] };
    case 'stream':
      return { kind: 'path', path: ['stream', 'enabled'] };
    case 'voice':
      return { kind: 'path', path: ['voice', 'confirm'] };
    case 'cleanup':
      return { kind: 'path', path: ['voice', 'cleanup'] };
    case 'review.agent':
      // Clearing this deletes the whole `review:` block — `agent` is required whenever the block
      // exists, so a lone `review.model` would be a config the next start refuses. See the
      // `emptied` substitution in daemon/settings-store.ts.
      return { kind: 'path', path: ['review', 'agent'] };
    case 'review.model':
      return { kind: 'path', path: ['review', 'model'] };
    case 'locale':
      return { kind: 'path', path: ['locale'] };
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

/**
 * `delegation.confirm`'s three tiers. `first` is its own word because the field is not a switch
 * any more; the boolean spellings are the toggle's own, so a value read from before this tier
 * existed still parses when typed back.
 */
function parseDelegationValue(input: string): ParsedSettingValue {
  if (input.toLowerCase() === 'first') return { kind: 'value', value: 'first', display: 'first' };
  const parsed = parseBooleanValue(input);
  return parsed.kind === 'invalid' ? { kind: 'invalid', reason: `\`${input}\` is not on, first or off.` } : parsed;
}

/**
 * Read an on/off answer.
 *
 * Deliberately generous about spelling — a toggle typed from a phone arrives as whatever the person
 * had in mind, and `true`/`enable`/`1` all plainly mean the same thing here. Anything else is
 * refused rather than coerced: silently reading an unrecognized word as `off` would flip a setting
 * the user believes they just turned on.
 */
function parseBooleanValue(input: string): ParsedSettingValue {
  const on = new Set(['on', 'true', 'yes', 'y', '1', 'enable', 'enabled']);
  const off = new Set(['off', 'false', 'no', 'n', '0', 'disable', 'disabled']);
  const norm = input.toLowerCase();
  if (on.has(norm)) return { kind: 'value', value: true, display: 'on' };
  if (off.has(norm)) return { kind: 'value', value: false, display: 'off' };
  return { kind: 'invalid', reason: `\`${input}\` is not on or off.` };
}

/**
 * The stored reviewer. An endpoint is a reviewer too: reading it as unset would answer "already
 * off" to `off` and keep it. Its path, not an id, so no agent's id can be mistaken for it.
 */
function storedReviewer(cfg: Config): string | undefined {
  if (cfg.review?.agent) return cfg.review.agent;
  return cfg.review?.api ? 'review.api' : undefined;
}

function storedModel(row: SettingRow, cfg: Config): string | undefined {
  if (row.pod) {
    const target = row.target;
    return target && cfg.podModels ? cfg.podModels[target] : undefined;
  }
  return cfgModel(cfg, row.target);
}

function storedIterate(row: SettingRow, cfg: Config): string | undefined {
  const at = iterateSetting(row);
  return at && cfg.iterate?.[at.role]?.[at.field];
}

function readVoiceSetting(id: 'voice' | 'cleanup', cfg: Config): boolean | undefined {
  const voice = cfg.voice;
  if (!voice) return undefined;
  return id === 'voice' ? voice.confirm : voice.cleanup;
}

/**
 * The value currently stored for a row, in the form a patch would write — as opposed to
 * `SettingRow.value`, which is formatted for a human. The writer compares against this to answer
 * "already that" without touching the file.
 */
export function readSettingValue(row: SettingRow, cfg: Config): string | number | boolean | undefined {
  const { id } = row;
  if (isIterateId(id)) return storedIterate(row, cfg);
  switch (id) {
    case 'agent':
      return cfg.routing.default;
    case 'model':
      return storedModel(row, cfg);
    case 'permissions':
      return storedPermissions(row, cfg);
    case 'delegation':
      return cfg.delegation.confirm;
    case 'idle':
      return cfg.session.idleTimeoutMs;
    case 'keep-context':
      return cfg.schedule.keepContextMs;
    case 'scope':
      return cfg.session.scope;
    case 'stream':
      return cfg.stream.enabled;
    case 'voice':
    case 'cleanup':
      return readVoiceSetting(id, cfg);
    case 'review.agent':
      return storedReviewer(cfg);
    case 'review.model':
      return cfg.review ? cfg.review.model : undefined;
    case 'locale':
      return cfg.locale ?? 'en';
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

/**
 * The level a permission row writes, not the merged one: unset shows whatever level its mode adds
 * up to (`full` or `auto`), and picking one there is a write (from then on the gateway sets the
 * harness's mode), not "already".
 */
function storedPermissions(row: SettingRow, cfg: Config): PermissionLevel | undefined {
  if (!row.target) return undefined;
  if (row.pod) return cfg.podPermissions?.[row.target];
  return findAgent(cfg, row.target)?.permissions;
}

// ─────────────────────────────── the outcome ───────────────────────────────

/**
 * Everything that can come of setting a value, as data rather than as a message.
 *
 * A union rather than a boolean because a click handler has no user to re-prompt: each of these has
 * to become a specific sentence, and the exhaustive switch in settingAckText makes a new outcome
 * fail to compile rather than fall through to a generic failure — which, on a button, is
 * indistinguishable from a dead one.
 */
export type SettingApplyResult =
  /** Written to the file; `row.effect` says when it lands. */
  | { kind: 'saved'; row: SettingRow; display: string; note?: string; overridden?: boolean }
  /** Already that value: nothing was written (the file's mtime is information too). */
  | { kind: 'unchanged'; row: SettingRow }
  /** The value was refused; nothing was written. */
  | { kind: 'invalid'; row: SettingRow; reason: string }
  /** The write itself failed (permissions, a file that changed shape under us). */
  | { kind: 'failed'; row: SettingRow; reason: string };

/**
 * An outcome as the banner a screen shows (`SettingsScreenNotice`): the same words as the ack, and
 * whether they are good news. Exhaustive like settingAckText.
 */
export function settingNotice(result: SettingApplyResult): SettingsScreenNotice {
  switch (result.kind) {
    case 'saved':
      return { tone: 'ok', text: settingAckText(result) };
    case 'unchanged':
      return { tone: 'info', text: settingAckText(result) };
    case 'invalid':
    case 'failed':
      return { tone: 'error', text: settingAckText(result) };
    default: {
      const _exhaustive: never = result;
      return { tone: 'error', text: String(_exhaustive) };
    }
  }
}

/** Render an outcome. Exhaustive: a new arm must be given words here. */
export function settingAckText(result: SettingApplyResult): string {
  switch (result.kind) {
    case 'saved': {
      const lines = [
        `✓ ${result.row.label} → ${result.display}`,
        `Saved to config.yaml · ${effectText(result.row)}.`,
      ];
      if (result.note) lines.push(result.note);
      // The runtime override wins over what was just written, so an ack that stopped at "saved"
      // would be followed by a conversation that visibly ignores it.
      if (result.overridden) {
        lines.push(
          'Note: this conversation has a `/model` override, which outranks the default until `/new`.'
        );
      }
      return lines.join('\n');
    }
    case 'unchanged':
      return `${result.row.label} is already \`${result.row.value}\` — nothing written.`;
    case 'invalid':
      return result.reason;
    case 'failed':
      return `Could not save ${result.row.label}: ${result.reason}`;
    default: {
      const _exhaustive: never = result;
      return String(_exhaustive);
    }
  }
}

// ─────────────────────────────── text surface ───────────────────────────────

/**
 * The bare `/setting` answer for a platform that cannot carry a menu. `modes` is settingsRows':
 * what a permission row's unset level is read off.
 */
export function settingsListText(cfg: Config, modes?: (agentId: string) => AgentModes | undefined): string {
  const rows = settingsRows(cfg, undefined, modes);
  // A value that is not stored says so here too: `full` read off a mode would otherwise look
  // like a level someone chose.
  const lines = rows.map(
    (row) =>
      `\`${settingKeyOf(row)}\` — ${row.label}: \`${row.value}\`${row.valueNote ? ` (${row.valueNote})` : ''}`
  );
  return [
    'Settings saved in config.yaml:',
    ...lines,
    '',
    'Change one with `/setting <key> <value>` (e.g. `/setting idle 4h`).',
    '`/setting <key>` alone lists what that key accepts.',
  ].join('\n');
}

/** The key to type for a row (what settingsListText prints and resolveSettingKey accepts back). */
export function settingKeyOf(row: SettingRow): string {
  const iterate = iterateSetting(row);
  if (iterate) return `iterate.${iterate.role}.${iterate.field}`;
  return row.target ? `${row.id}.${row.target}` : row.id;
}

/**
 * Why a setting cannot be set from buttons alone, and what to type instead — or undefined when its
 * button list is complete.
 *
 * One sentence, shared by the text surface and the menu, so a user who hits this gets the same
 * explanation either way. Only `model` can reach it, and the two branches are different problems:
 * the list is merely late for the bound agent, and unavailable in principle for any other.
 *
 * Keyed on the MODEL LIST rather than on "are there any options at all", which is the distinction a
 * first version got wrong: an agent that already has a model set still has one option (clear it),
 * so a value screen offering nothing but `(harness default)` looked complete while being the exact
 * case where the user needs to be told they can type a name.
 */
export function settingTypedOnlyHint(
  row: SettingRow,
  cfg: Config,
  ctx: SettingsContext,
  locale: Locale = 'en'
): string | undefined {
  if (row.id === 'model' || row.id === 'iterate.model') return modelListHint(row, cfg, ctx);
  if (row.id === 'iterate.effort') return effortHint(row, cfg, ctx, locale);
  if (row.id === 'permissions') return permissionsHint(row, cfg, ctx);
  if (row.id === 'review.model') {
    if (cfg.review?.api) return REVIEW_API_MODEL;
    return cfg.review
      ? modelListHint(row, cfg, ctx)
      : 'Turn auto review on first: `/setting review.agent <agent>`.';
  }
  return settingOptions(row, cfg, ctx).length > 0 ? undefined : 'Type a value instead.';
}

/**
 * The model row's sentence: nothing when there is a list, else why there is none and what to type.
 * Each reason is its own sentence because each is a different problem: one is a moment's wait, one
 * is the harness, one is an agent that would not start. The agent is the row's list owner
 * (modelListAgent), so the review model speaks about the reviewer rather than about itself.
 */
function modelListHint(row: SettingRow, cfg: Config, ctx: SettingsContext): string | undefined {
  if (modelList(row, cfg, ctx).length > 0) return undefined;
  const agentId = modelListAgent(row, cfg);
  const typed = `\`/setting ${settingKeyOf(row)} <name>\``;
  const known = agentId ? ctx.lists?.(agentId) : undefined;
  switch (known?.kind) {
    case 'loading':
      return `Asking ${agentId} for its models… A name can be typed meanwhile: ${typed}.`;
    case 'none':
      return `${agentId} does not offer a model list: its harness reports no model choice. Type a name it accepts: ${typed}.`;
    case 'error':
      return `${agentId} did not start, so it could not be asked for its models (${known.reason}). Type a name: ${typed}.`;
    case 'list':
    case undefined:
      return agentId === ctx.boundAgent
        ? `No model list from ${agentId} yet — it arrives with the agent's first reply. Any name still works: ${typed}.`
        : `${agentId} is not answering this conversation, so its model list is not available here. Type a name: ${typed}.`;
    default: {
      const _exhaustive: never = known;
      return String(_exhaustive);
    }
  }
}

/** What an effort row's list leaves unsaid: the levels are the ones of the agent's own model. */
function effortHint(row: SettingRow, cfg: Config, ctx: SettingsContext, locale: Locale): string | undefined {
  const agent = modelListAgent(row, cfg);
  if (!agent) return undefined;
  const known = ctx.efforts?.(agent);
  switch (known?.kind) {
    case 'list':
      return tSettings(locale, 'hint.effort.list', { agent });
    case 'loading':
      return tSettings(locale, 'hint.effort.loading', { agent });
    case 'error':
      return tSettings(locale, 'hint.effort.error', { agent, reason: known.reason });
    case 'none':
    case undefined:
      return tSettings(locale, 'hint.effort.none', { agent });
    default: {
      const _exhaustive: never = known;
      return String(_exhaustive);
    }
  }
}

/** The permission row's sentence: nothing when its levels are known, else why not and what to type. */
function permissionsHint(row: SettingRow, cfg: Config, ctx: SettingsContext): string | undefined {
  const agentId = row.target;
  if (!agentId) return undefined;
  const def = findAgent(cfg, agentId);
  // Before the catalog: the API agent's answer does not depend on any mode being known.
  if (def && isApiAgent(def)) {
    return `${agentId} is a fleetherd api-agent: it calls a cloud API and never asks for permission, so \`auto\` is the only level it has.`;
  }
  if (!ctx.modes) return undefined;
  const typed = `\`/setting ${settingKeyOf(row)} <level>\``;
  const known = ctx.modes(agentId);
  switch (known?.kind) {
    case 'list':
      return undefined;
    case 'none':
      // `ask` is offered here because the gateway's half still holds — it says what that half can
      // promise, which for agy is narrower still (measured: commands ask, writes do not).
      return def && HARNESS_FACTS[def.harness].ignoresSessionModes
        ? `${agentId}'s modes are not used, so \`ask\` puts the requests it does make to you — it asks before a command and writes files without asking. \`auto\` approves everything.`
        : `${agentId}'s harness reports no session mode, so the gateway cannot make it ask: \`ask\` puts only the requests it does make to you, and what it does without asking is not stopped.`;
    case 'loading':
      return `Asking ${agentId} for its modes… A level can be typed meanwhile: ${typed}.`;
    case 'error':
      return `${agentId} did not start, so it could not be asked for its modes (${known.reason}). Type a level: ${typed}.`;
    case undefined:
      return `${agentId}'s modes are not known yet. Type a level: ${typed}.`;
    default: {
      const _exhaustive: never = known;
      return String(_exhaustive);
    }
  }
}

/**
 * Whether this platform can carry a settings MENU, or must fall back to the text surface.
 *
 * Both flags, for the reason modelMenuSurface records: buttons that can never be edited could not be
 * paged, could not go back a level, and — worse — could never be retired, so they would keep
 * answering for values the user has already changed.
 */
export function settingsMenuSurface(caps: {
  buttons?: boolean;
  editButtons?: boolean;
}): 'menu' | 'text' {
  return caps.buttons && caps.editButtons ? 'menu' : 'text';
}

/** `/setting <key>`: the current value, what it accepts, and when a change lands. */
export function settingDetailText(row: SettingRow, cfg: Config, ctx: SettingsContext): string {
  const options = settingOptions(row, cfg, ctx);
  const key = settingKeyOf(row);
  // A value that is not stored says so, as on the screen: `full` read off a mode is not a
  // level someone chose here.
  const note = row.valueNote ? ` (${row.valueNote})` : '';
  const lines = [`**${row.label}** — \`${row.value}\`${note}`, settingDescription(row), ''];
  if (options.length > 0) {
    const shown = options.slice(0, DETAIL_OPTION_MAX);
    lines.push('Accepts:', ...shown.map((o) => `\`/setting ${key} ${o.raw}\` — ${o.label}`));
    if (options.length > shown.length) lines.push(`…and ${options.length - shown.length} more`);
  }
  // Shown ALONGSIDE the options, not instead of them: a model row with a value already set offers
  // "clear" and nothing else, and that list is complete-looking but not complete.
  const hint = settingTypedOnlyHint(row, cfg, ctx);
  if (hint) {
    if (options.length > 0) lines.push('');
    lines.push(hint);
  }
  lines.push('', `Changes ${effectText(row)}.`);
  return lines.join('\n');
}

/** Nothing this gateway knows by that name. Points at the list rather than guessing. */
export function settingUnknownKeyText(key: string): string {
  return (
    `No setting called \`${key}\`. \`/setting\` alone lists the ones this gateway can change; ` +
    'everything else in config.yaml is edited in the file.'
  );
}

// ─────────────────────────────── button menu ───────────────────────────────

/** Open-a-setting button: `stg:<reqId>:<index into the menu's frozen row list>`. */
export const SETTING_ROW_PREFIX = 'stg:';
/** Choose-a-value button: `stv:<reqId>:<index into the open setting's frozen option list>`. */
export const SETTING_VALUE_PREFIX = 'stv:';
/** Turn-the-page button (value level): `stp:<reqId>:<absolute page number>`. */
export const SETTING_PAGE_PREFIX = 'stp:';
/** Back-to-the-list button: `stb:<reqId>:0`. */
export const SETTING_BACK_PREFIX = 'stb:';
/**
 * Set-from-the-list control: `sts:<reqId>:<index into the list's frozen choices>`. Only a screen
 * carries one (a switch, or a choice in a row): a chat app's list is buttons that open a setting,
 * and never sees this prefix.
 */
export const SETTING_SET_PREFIX = 'sts:';
/**
 * Typed-value control on a value screen: `stt:<reqId>:0`, its text in the click's `value`
 * (ButtonInteraction.value). Only a screen carries one, for a setting whose list is not the whole
 * answer — a model, which a harness takes by names it never lists.
 */
export const SETTING_TYPE_PREFIX = 'stt:';

/** A click on a settings menu, once its id has been decoded. */
export type SettingButtonClick =
  | { kind: 'open'; reqId: string; index: number }
  | { kind: 'choose'; reqId: string; index: number }
  | { kind: 'set'; reqId: string; index: number }
  | { kind: 'type'; reqId: string }
  | { kind: 'page'; reqId: string; page: number }
  | { kind: 'back'; reqId: string };

/**
 * Max rows offered as buttons. Discord allows 25 components per message; the remainder is listed as
 * text rather than dropped, and stays settable by typing (same trade as the harness picker).
 */
export const SETTING_ROW_MAX = 20;

/** One rendered menu: what to say, and what to offer. */
export interface SettingsMenuView {
  text: string;
  buttons: Array<{ id: string; label: string }>;
  /** The page actually rendered (value level only; 0 for the row list). */
  page: number;
  pageCount: number;
  /**
   * The same screen as data, for a platform that draws its own (see `SettingsScreen`). Built only
   * when the caller asks for it, so every chat platform's view is exactly the text and buttons it
   * always was.
   */
  screen?: SettingsScreen;
  /**
   * What each `sts:` id on the list screen writes, by its index — the list the daemon keeps and a
   * click is resolved against. Present only with a list screen.
   */
  choices?: SettingChoice[];
}

/** One value a list screen can write without opening the setting: which row, and what to write. */
export interface SettingChoice {
  /** Index into the menu's frozen row list (the one `stg:` indices point into). */
  row: number;
  /** What parseSettingValue is handed, as if the value had been tapped on the setting's own screen. */
  raw: string;
}

/** What a list screen needs that the rows do not carry. */
export interface SettingsScreenInput {
  /** The live config: what each agent is (agentKindOf), and where each model comes from. */
  cfg: Config;
  /** What a switch or choice row can be set to — settingOptions for that row, as the daemon reads it. */
  options(row: SettingRow): SettingOption[];
  /** The agent answering the conversation the screen opens in. */
  here?: string;
  /** The outcome of the action that led here, shown above the list. */
  notice?: SettingsScreenNotice;
  /** Locale to use for visible strings on the screen, falling back to localeOf(cfg). */
  locale?: Locale;
}

export function settingRowButtonId(reqId: string, index: number): string {
  return formatButtonId(SETTING_ROW_PREFIX, reqId, index);
}
export function settingValueButtonId(reqId: string, index: number): string {
  return formatButtonId(SETTING_VALUE_PREFIX, reqId, index);
}
export function settingPageButtonId(reqId: string, page: number): string {
  return formatButtonId(SETTING_PAGE_PREFIX, reqId, page);
}
export function settingBackButtonId(reqId: string): string {
  return formatButtonId(SETTING_BACK_PREFIX, reqId, 0);
}
export function settingSetButtonId(reqId: string, index: number): string {
  return formatButtonId(SETTING_SET_PREFIX, reqId, index);
}
export function settingTypeButtonId(reqId: string): string {
  return formatButtonId(SETTING_TYPE_PREFIX, reqId, 0);
}

/** Decode a settings-menu button id, or null when it is some other menu's (or malformed). */
export function parseSettingButtonId(buttonId: string): SettingButtonClick | null {
  const open = parseButtonId(buttonId, SETTING_ROW_PREFIX);
  if (open) return { kind: 'open', reqId: open.reqId, index: open.n };
  const choose = parseButtonId(buttonId, SETTING_VALUE_PREFIX);
  if (choose) return { kind: 'choose', reqId: choose.reqId, index: choose.n };
  const set = parseButtonId(buttonId, SETTING_SET_PREFIX);
  if (set) return { kind: 'set', reqId: set.reqId, index: set.n };
  const type = parseButtonId(buttonId, SETTING_TYPE_PREFIX);
  if (type) return { kind: 'type', reqId: type.reqId };
  const page = parseButtonId(buttonId, SETTING_PAGE_PREFIX);
  if (page) return { kind: 'page', reqId: page.reqId, page: page.n };
  const back = parseButtonId(buttonId, SETTING_BACK_PREFIX);
  if (back) return { kind: 'back', reqId: back.reqId };
  return null;
}

/**
 * The list level: one button per setting, labelled with its current value — plus, when given, one
 * `extra` entry after them that leads somewhere other than a value (the scheduled-task list, whose
 * menu is core/schedule-menu.ts).
 *
 * `screen` asks for the structured form as well (the web UI). It is not built otherwise: a chat
 * platform would only throw it away, and keeping its construction out of the default path means
 * this table cannot change what a chat app shows.
 */
export function buildSettingsMenu(menu: {
  reqId: string;
  rows: SettingRow[];
  extra?: { id: string; label: string };
  screen?: SettingsScreenInput;
  locale?: Locale;
}): SettingsMenuView {
  const shown = menu.rows.slice(0, SETTING_ROW_MAX);
  const overflow = menu.rows.slice(SETTING_ROW_MAX);
  const locale = menu.locale ?? menu.screen?.locale ?? 'en';
  const buttons = shown.map((row, i) => ({
    id: settingRowButtonId(menu.reqId, i),
    label: truncateLabel(`${row.label} · ${row.value}`),
  }));
  if (menu.extra) buttons.push(menu.extra);
  let text = tSettings(locale, 'menu.head');
  if (overflow.length > 0) {
    text += `\n\n${tSettings(locale, 'menu.overflow', {
      count: overflow.length,
      keys: overflow.map((r) => `\`/setting ${settingKeyOf(r)}\``).join(', '),
    })}`;
  }
  if (!menu.screen) return { text, buttons, page: 0, pageCount: 1 };
  // Every row, not the first SETTING_ROW_MAX: that cap is Discord's 25 components per message, and
  // a screen is not a message's buttons. The `stg:` index of a row past it still resolves, since
  // the daemon freezes the whole list.
  const { screen, choices } = settingsListScreen(menu.reqId, menu.rows, menu.screen, menu.extra);
  return { text, buttons, page: 0, pageCount: 1, screen, choices };
}

/**
 * The list level as rows for a screen: the same rows and the same `stg:` ids as the buttons above,
 * with the value split out of the label, and a control per row (settingControl). The `sts:` ids a
 * switch or a choice carries index `choices`, which the daemon keeps with the menu — the same
 * freeze-the-list rule `stv:` follows, so an id means the value it meant when it was drawn.
 *
 * A per-agent setting is not a row of its own: every row with the same `target` becomes one field
 * inside that agent's row (control `agent`), under the one Agents heading. The fields keep the
 * `stg:` ids their rows had, so a tap opens the same value screen it opened before the merge, and
 * the chat menu's own buttons — built from the same row list — are untouched.
 */
function settingsListScreen(
  reqId: string,
  rows: SettingRow[],
  input: SettingsScreenInput,
  extra?: { id: string; label: string }
): { screen: SettingsScreen; choices: SettingChoice[] } {
  const choices: SettingChoice[] = [];
  const choose = (row: number, raw: string): string => {
    choices.push({ row, raw });
    return settingSetButtonId(reqId, choices.length - 1);
  };
  const locale = input.locale ?? localeOf(input.cfg);
  // Draw every row of the frozen list first, in its own order: `choose` numbers an `sts:` id by
  // the order it is called in, and a click resolves that number against the list the daemon kept.
  // Merging as we go would put a permissions field before the next agent's model row and renumber
  // every choice after the first agent.
  const drawn = rows.map((row, i) =>
    settingsScreenRow(reqId, row, i, settingGroup(row, locale), input, choose, locale)
  );
  const agentRows: SettingsScreenRow[] = [];
  const byTarget = new Map<string, SettingsScreenRow>();
  const tail: Placed[] = [];
  // Last on a chat menu, whose buttons run out; above General on a screen.
  const roles: Placed[] = [];
  const general: Placed[] = [];
  let defaultAgent: Placed | undefined;
  for (const [i, row] of rows.entries()) {
    const screen = drawn[i]!;
    // The per-agent settings there are today. A new one is added here and given a name in
    // FIELD_LABEL, whose Record is over exactly these two ids so no chat label can stand in.
    const id = row.id;
    if ((id === 'model' || id === 'permissions') && row.target) {
      const fieldLabel = id === 'model' ? tSettings(locale, 'field.model') : tSettings(locale, 'field.permissions');
      const field = settingsScreenField(fieldLabel, screen);
      const merged = byTarget.get(row.target);
      if (merged?.control.kind === 'agent') merged.control.fields.push(field);
      else {
        const def = findAgent(input.cfg, row.target);
        const agentRow = agentScreenRow(screen, field, def, row.target === input.cfg.routing.default, locale);
        byTarget.set(row.target, agentRow);
        agentRows.push(agentRow);
      }
      continue;
    }
    if (isIterateId(id)) {
      placeRole(roles, row, screen, locale);
      continue;
    }
    const placed = { screen, note: settingGroupNote(row, locale) };
    if (row.id === 'agent') defaultAgent = placed;
    else if (row.id === 'locale') general.push(placed);
    else tail.push(placed);
  }
  const groups: SettingsScreenGroup[] = [];
  const screenRows: SettingsScreenRow[] = [];
  const place = (screen: SettingsScreenRow, note?: string): void => {
    screenRows.push(screen);
    if (groups.at(-1)?.name !== screen.group) groups.push({ name: screen.group, ...(note ? { note } : {}) });
  };
  // The default agent heads the group; the agents follow in the order their model rows had, so
  // the row a person learned to find does not move when a setting is added to it.
  if (defaultAgent) place(defaultAgent.screen, defaultAgent.note);
  for (const agentRow of agentRows) place(agentRow);
  for (const placed of [...tail, ...roles, ...general]) place(placed.screen, placed.note);
  if (extra) {
    const moreGroup = tSettings(locale, 'group.more');
    groups.push({ name: moreGroup });
    screenRows.push({ buttonId: extra.id, label: extra.label, group: moreGroup, control: { kind: 'link' } });
  }
  return {
    screen: {
      level: 'list',
      about: tSettings(locale, 'screen.about'),
      groups,
      rows: screenRows,
      ...(input.notice ? { notice: input.notice } : {}),
    },
    choices,
  };
}

type Placed = { screen: SettingsScreenRow; note?: string };

/**
 * One role of an iteration as a row, its three settings side by side. The rows of a role come agent
 * first; until it has one, its model and effort are drawn without a control, so the row says they exist.
 */
function placeRole(roles: Placed[], row: SettingRow, screen: SettingsScreenRow, locale: Locale): void {
  const { role, field } = iterateSetting(row)!;
  const drawn = settingsScreenField(tSettings(locale, `field.${field}`), screen);
  if (field !== 'agent') {
    const control = roles.at(-1)?.screen.control;
    if (control?.kind === 'fields') control.fields = control.fields.map((f) => (f.label === drawn.label ? drawn : f));
    return;
  }
  const fixed = (other: 'model' | 'effort'): SettingsScreenField => ({
    label: tSettings(locale, `field.${other}`),
    buttonId: screen.buttonId,
    value: tSettings(locale, 'unset.iterate'),
    unset: true,
    control: { kind: 'fixed' },
  });
  roles.push({
    note: settingGroupNote(row, locale),
    screen: {
      buttonId: screen.buttonId,
      label: tSettings(locale, `iterate.role.${role}`),
      ...(screen.hint ? { hint: screen.hint } : {}),
      group: screen.group,
      control: { kind: 'fields', fields: [drawn, fixed('model'), fixed('effort')] },
    },
  });
}

/** The field a per-agent row becomes inside its agent's row. */
function settingsScreenField(label: SettingsScreenField['label'], screen: SettingsScreenRow): SettingsScreenField {
  return {
    label,
    buttonId: screen.buttonId,
    ...(screen.value !== undefined ? { value: screen.value } : {}),
    ...(screen.unset ? { unset: true } : {}),
    ...(screen.valueNote ? { valueNote: screen.valueNote } : {}),
    ...(screen.effectLabel ? { effectLabel: screen.effectLabel, effectDetail: screen.effectDetail } : {}),
    control: fieldControl(screen.control),
  };
}

/**
 * One agent's row, from the first of its setting rows and the first field inside it. Where it runs
 * comes along, named as the `/agent` menu names it, so the page can sort a dozen agents by machine
 * the way a person picking one already does.
 */
function agentScreenRow(
  screen: SettingsScreenRow,
  field: SettingsScreenField,
  def: AgentDef | undefined,
  isDefault: boolean,
  locale: Locale = 'en'
): SettingsScreenRow {
  return {
    buttonId: field.buttonId,
    label: screen.label,
    ...(screen.target ? { target: screen.target } : {}),
    ...(screen.targetKind ? { targetKind: screen.targetKind } : {}),
    ...(def ? { place: agentGroupOf(def) } : {}),
    ...(screen.here ? { here: true } : {}),
    ...(isDefault ? { defaultAgent: true } : {}),
    group: tSettings(locale, 'group.agents'),
    control: { kind: 'agent', fields: [field] },
  };
}

/** A field is changed by a choice or by its own value screen; nothing else fits in a row of several. */
function fieldControl(control: SettingsScreenControl): SettingsScreenFieldControl {
  switch (control.kind) {
    case 'choice':
    case 'list':
      return control;
    default:
      throw new Error(`a ${control.kind} control cannot be drawn as a field of a row`);
  }
}

/** One row of the list screen. */
function settingsScreenRow(
  reqId: string,
  row: SettingRow,
  index: number,
  group: string,
  input: SettingsScreenInput,
  choose: (row: number, raw: string) => string,
  locale: Locale = 'en'
): SettingsScreenRow {
  const hint = settingHint(row, locale);
  // A model row's "next session" is said once, in its group's note, rather than on every row; so is a role's.
  const role = iterateSetting(row) !== undefined;
  const effect = row.id === 'model' || role ? undefined : effectLabel(row, locale);
  const target = role ? undefined : row.target;
  const def = target ? findAgent(input.cfg, target) : undefined;
  const unset = rowUnset(row);
  const note = rowValueNote(row, input.cfg, locale);
  return {
    buttonId: settingRowButtonId(reqId, index),
    // `Default model · cc` is two facts in one chat label. On a screen the group heading is the
    // first, so the row is named by the second.
    label: target ?? row.label,
    ...(target ? { target } : {}),
    ...(def ? { targetKind: agentKindOf(def) } : {}),
    ...(target && target === input.here ? { here: true } : {}),
    // `harness default`, not `(harness default)`: the parentheses were a chat label's way of saying
    // "not a model name", which a screen says by drawing it as a placeholder. A permission row's
    // unset value is a real level (`full` / `auto`) and keeps its own words.
    value: unset && row.id === 'model' ? tSettings(locale, 'unset.model') : row.value,
    ...(unset ? { unset: true } : {}),
    ...(note ? { valueNote: note } : {}),
    ...(hint ? { hint } : {}),
    ...(effect ? { effectLabel: effect, effectDetail: effectText(row, locale) } : {}),
    group,
    control: rowControl(row, index, input, choose),
  };
}

/**
 * Whether a screen draws a row as unset: a model with no value, or a permission row whose level
 * was read off a mode rather than stored. `row.unset` is the table's own answer; a model's is the
 * placeholder its value carries.
 */
function rowUnset(row: SettingRow): boolean {
  return row.unset ?? (row.id === 'model' && row.value === MODEL_UNSET);
}

/**
 * The few words beside a list row's value: a permission row's own note (`not set · …`), or a pod
 * agent's model saying whose it is. Undefined where there is nothing to say.
 */
function rowValueNote(row: SettingRow, cfg: Config, locale: Locale = 'en'): string | undefined {
  return row.valueNote ?? (row.id === 'model' ? modelValueNote(row, cfg, locale) : undefined);
}

/** Where a value screen's head says its value came from: the row's note, else a model's own source. */
function valueSource(row: SettingRow, cfg: Config, locale: Locale = 'en'): string | undefined {
  return row.valueNote ?? (row.id === 'model' ? modelSourceSentence(row, cfg, locale) : undefined);
}

/**
 * The few words beside a pod agent's model saying whose it is. Only for a pod's agent: an agent
 * config.yaml defines has one source, and the page already says config.yaml.
 */
function modelValueNote(row: SettingRow, cfg: Config, locale: Locale = 'en'): string | undefined {
  switch (modelSource(row, cfg)) {
    case 'gateway':
      return tSettings(locale, 'source.gateway');
    case 'pod':
      return tSettings(locale, 'source.pod');
    case 'config':
    case 'unset':
      return undefined;
  }
}

/** Where a model row's value comes from, as the sentence its own screen carries. */
function modelSourceSentence(row: SettingRow, cfg: Config, locale: Locale = 'en'): string | undefined {
  if (!row.pod) return undefined;
  const host = row.target ? findAgent(cfg, row.target)?.host : undefined;
  if (locale === 'zh-CN') {
    const pod = host ? `${host} 的 pod.yaml` : '其 pod.yaml';
    switch (modelSource(row, cfg)) {
      case 'gateway':
        return row.pod.model
          ? `由网关设定，覆盖了 ${pod}（\`${row.pod.model}\`）。清除此项可恢复使用该模型。`
          : `由网关设定；${pod} 未指定。清除此项将由宿主自行选择。`;
      case 'pod':
        return `来自 ${pod}。在此选择的模型保存在网关的 config.yaml 中，并优先于 pod 中的设定。`;
      case 'unset':
        return `网关与 ${pod} 均未指定，由宿主自行选择。在此选择的模型将保存在网关的 config.yaml 中。`;
      case 'config':
        return undefined;
    }
  }
  const pod = host ? `${host}'s pod.yaml` : 'its pod.yaml';
  switch (modelSource(row, cfg)) {
    case 'gateway':
      return row.pod.model
        ? `Set here, over ${pod} (\`${row.pod.model}\`). Clear it to go back to that.`
        : `Set here; ${pod} names none. Clear it to let the harness pick.`;
    case 'pod':
      return `From ${pod}. A model chosen here is kept in the gateway's config.yaml and wins over the pod's.`;
    case 'unset':
      return `Neither the gateway nor ${pod} names one, so the harness picks. A model chosen here is kept in the gateway's config.yaml.`;
    case 'config':
      return undefined;
  }
}

/** The control a row is drawn with, falling back to its own screen when the options do not fit. */
function rowControl(
  row: SettingRow,
  index: number,
  input: SettingsScreenInput,
  choose: (row: number, raw: string) => string
): SettingsScreenControl {
  const kind = settingControl(row);
  if (kind === 'list') return { kind: 'list' };
  const options = input.options(row);
  if (kind === 'switch') {
    const on = row.value === 'on';
    const other = options.find((o) => o.raw === (on ? 'off' : 'on'));
    // A switch whose other side is not on offer would be a control that cannot move.
    return other ? { kind: 'switch', on, set: choose(index, other.raw) } : { kind: 'list' };
  }
  if (options.length === 0) return { kind: 'list' };
  const current = settingCurrentRaw(row);
  return {
    kind: 'choice',
    options: options.map((o) => ({
      buttonId: choose(index, o.raw),
      label: o.title ?? o.label,
      ...(o.detail ? { detail: o.detail } : {}),
      current: o.raw === current,
    })),
  };
}

/**
 * The value level: one page of what this setting accepts, plus a way back.
 *
 * Indices are absolute, never page-relative — a pick id names a position in the frozen list the
 * menu was opened with, so paging cannot make a button mean a different value than it did when it
 * was drawn. Page navigation wraps, for the reasons buildModelMenu records.
 */
export function buildSettingValueMenu(menu: {
  reqId: string;
  row: SettingRow;
  options: SettingOption[];
  page: number;
  /** Items per page; omitted means this platform declared none (core/paging.ts PAGE_SIZE). */
  pageSize?: number;
  /** Typed-only hint shown when the setting offers no options (a model with no live list). */
  hint?: string;
  /**
   * Build the structured form too — see buildSettingsMenu. `loading`: the list is being asked for
   * and will arrive as an edit.
   */
  screen?: { cfg: Config; notice?: SettingsScreenNotice; loading?: boolean; locale?: Locale };
  locale?: Locale;
}): SettingsMenuView {
  const { reqId, row, options } = menu;
  const locale = menu.locale ?? menu.screen?.locale ?? 'en';
  const total = pageCount(options.length, menu.pageSize);
  const page = wrapPage(menu.page, total);
  const { start, items } = pageSlice(options, page, menu.pageSize);

  const buttons = items.map((o, i) => ({
    id: settingValueButtonId(reqId, start + i),
    label: truncateLabel((o.raw === settingCurrentRaw(row) ? '● ' : '') + o.label),
  }));
  if (total > 1) {
    buttons.push(
      { id: settingPageButtonId(reqId, (page - 1 + total) % total), label: tSettings(locale, 'menu.prev') },
      { id: settingPageButtonId(reqId, (page + 1) % total), label: tSettings(locale, 'menu.next') }
    );
  }
  buttons.push({ id: settingBackButtonId(reqId), label: tSettings(locale, 'menu.back') });

  // The note rides along here too: a platform without a screen reads the same value the screen does.
  const head = `**${row.label}** — \`${row.value}\`${row.valueNote ? ` (${row.valueNote})` : ''}\n${settingDescription(row, locale)}`;
  // The hint rides along with the options rather than replacing them, for the reason
  // settingTypedOnlyHint records: "clear it" alone is a complete-looking list that is not complete.
  const parts = [
    menu.hint,
    // The screen's own nav row says which page this is; only the button menu needs it in the text.
    total > 1 && !menu.screen ? tSettings(locale, 'menu.pageNav', { page: page + 1, total }) : undefined,
  ].filter((p): p is string => p !== undefined);
  const screen = menu.screen
    ? settingsValueScreen(reqId, row, items, { start, page, total }, { ...menu.screen, hint: menu.hint, locale })
    : undefined;
  return {
    text: parts.length > 0 ? `${head}\n\n${parts.join('\n')}` : head,
    buttons,
    page,
    pageCount: total,
    ...(screen ? { screen } : {}),
  };
}

/** A model is taken by any name the harness accepts, listed or not (parseModelValue), and an effort by any level. */
function typedControl(reqId: string, row: SettingRow, locale: Locale): { typed?: SettingsScreenTyped } {
  const effort = row.id === 'iterate.effort';
  if (!effort && row.id !== 'model' && row.id !== 'review.model' && row.id !== 'iterate.model') return {};
  const placeholder = tSettings(locale, effort ? 'menu.typeEffortPlaceholder' : 'menu.typeModelPlaceholder');
  return { typed: { buttonId: settingTypeButtonId(reqId), placeholder } };
}

/** A per-agent row's screen is titled by its group; the agent is named beside it (`target`). */
function valueScreenLabel(id: SettingId, locale: Locale): string | undefined {
  if (id === 'model') return locale === 'zh-CN' ? '默认模型' : 'Default model';
  if (id === 'permissions') return tSettings(locale, 'field.permissions');
  return undefined;
}

/**
 * The value level as rows for a screen. `start` is the absolute index of the first item, so a
 * pick's button id means the same value it meant when the page was drawn — the same rule the
 * buttons follow. The head says which setting this is and what it holds now, as data, so the
 * screen draws it as a header rather than as the chat text's bold line.
 */
function settingsValueScreen(
  reqId: string,
  row: SettingRow,
  items: SettingOption[],
  at: { start: number; page: number; total: number },
  extra: { cfg: Config; notice?: SettingsScreenNotice; loading?: boolean; hint?: string; locale?: Locale }
): SettingsScreen {
  const { start, page, total } = at;
  const locale = extra.locale ?? localeOf(extra.cfg);
  const current = settingCurrentRaw(row);
  const options: SettingsScreenOption[] = items.map((o, i) => ({
    buttonId: settingValueButtonId(reqId, start + i),
    label: o.title ?? o.label,
    ...(o.detail ? { detail: o.detail } : {}),
    current: o.raw === current,
  }));
  const def = row.target && !iterateSetting(row) ? findAgent(extra.cfg, row.target) : undefined;
  const unset = rowUnset(row);
  const source = valueSource(row, extra.cfg, locale);
  // The review model's list is the reviewer's, so the header names that agent the way a per-agent
  // row names its own — otherwise "Now: agent's own" would leave the agent implicit.
  const listAgent = modelListAgent(row, extra.cfg);
  const listDef = listAgent && listAgent !== row.target ? findAgent(extra.cfg, listAgent) : def;
  return {
    level: 'values',
    ...(extra.loading ? { loading: true } : {}),
    ...typedControl(reqId, row, locale),
    head: {
      label: valueScreenLabel(row.id, locale) ?? row.label,
      ...(listAgent ? { target: listAgent } : {}),
      ...(listDef ? { targetKind: agentKindOf(listDef) } : {}),
      value: unset && row.id === 'model' ? tSettings(locale, 'unset.model') : row.value,
      ...(unset ? { unset: true } : {}),
      description: settingDescription(row, locale),
      ...(extra.hint ? { hint: extra.hint } : {}),
      effect: effectSentence(row, locale),
      ...(source ? { source } : {}),
    },
    options,
    nav: {
      page: page + 1,
      pageCount: total,
      ...(total > 1
        ? {
            prev: settingPageButtonId(reqId, (page - 1 + total) % total),
            next: settingPageButtonId(reqId, (page + 1) % total),
          }
        : {}),
      back: settingBackButtonId(reqId),
    },
    ...(extra.notice ? { notice: extra.notice } : {}),
  };
}

/**
 * The page a setting's value menu should OPEN on: the one holding its current value.
 *
 * Same reasoning as the model menu — the question behind `/setting model.cc` is usually "what is it
 * now, and what else is there", and answering the first half by making the user page to it is a
 * poor trade for one line of arithmetic. Page 0 when the current value is not in the list (a model
 * the harness no longer offers, or an alias it never advertised).
 */
export function settingValuePage(
  row: SettingRow,
  options: SettingOption[],
  size?: number
): number {
  const current = settingCurrentRaw(row);
  const index = options.findIndex((o) => o.raw === current);
  return index >= 0 ? pageOf(index, size) : 0;
}

/**
 * The raw form of a row's CURRENT value, for the ● marker and the screen's current-option mark.
 *
 * Compared against `SettingOption.raw`, which is why it cannot just be `row.value`: a row's value is
 * formatted for display (`cc · claude`, `(harness default)`) while an option's raw form is what the
 * parser takes (`cc`, `-`).
 */
export function settingCurrentRaw(row: SettingRow): string {
  if (row.raw !== undefined) return row.raw;
  switch (row.id) {
    case 'agent':
      return row.value.split(' · ')[0] ?? row.value;
    case 'review.agent':
      // `off` has no harness suffix to strip; an agent's label does (`ag · agy`).
      return row.value === 'off' ? 'off' : (row.value.split(' · ')[0] ?? row.value);
    case 'model':
      return row.value === MODEL_UNSET || row.value === '宿主默认' ? '-' : row.value;
    case 'review.model':
      return row.value === REVIEW_MODEL_UNSET || row.value === '代理自身模型' ? '-' : row.value;
    case 'locale': {
      const match = SUPPORTED_LOCALES.find((l) => l.label === row.value || l.code === row.value);
      return match ? match.code : row.value;
    }
    default:
      return row.value;
  }
}

/** A click on a menu this daemon no longer knows about (superseded, or it restarted). */
export function settingsMenuExpiredText(locale: Locale = 'en'): string {
  return tSettings(locale, 'menu.expired');
}

/** What the previous menu becomes when a newer one is opened in the same conversation. */
export function settingsMenuSupersededText(locale: Locale = 'en'): string {
  return tSettings(locale, 'menu.superseded');
}
