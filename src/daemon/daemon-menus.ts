import { randomUUID } from 'node:crypto';
import type { Config } from '../config/schema.js';
import { agentDisplayName, findAgent } from '../config/schema.js';
import {
  agentGroups,
  buildAgentMenu,
  flatAgents,
  parseAgentButtonId,
  type AgentButtonClick,
  type AgentGroup,
} from '../core/agent-menu.js';
import {
  buildRewindMenu,
  parseRewindButtonId,
  type RewindButtonClick,
  type RewindMenuTurn,
} from '../core/rewind-menu.js';
import { parseButtonId, PICK_PREFIX, parsePickButtonId } from '../core/button-id.js';
import {
  genericNativeNames,
  harnessCommandName,
  SLASH_DESC_MAX,
  SLASH_NAME_RE,
} from '../core/command-translate.js';
import { addressOf, type ConversationAddress, type ConversationRef } from '../core/conversation.js';
import { normalizeLocale, localeOf, type Locale } from '../core/i18n/index.js';
import {
  buildEffortMenu,
  effortChoiceText,
  effortMenuExpiredText,
  effortMenuSupersededText,
  parseEffortButtonId,
  type EffortButtonClick,
  type EffortOption,
} from '../core/effort-menu.js';
import {
  buildModelMenu,
  modelChoiceText,
  modelIndexOf,
  modelMenuExpiredText,
  modelMenuSupersededText,
  modelPageOf,
  parseModelButtonId,
  type ModelButtonClick,
  type ModelOption,
} from '../core/model-menu.js';
import { resolvePageSize, WORKDIR_PAGE_SIZE_MAX } from '../core/paging.js';
import { taskListText } from '../core/schedule.js';
import {
  buildScheduleDeleteConfirm,
  buildScheduleListMenu,
  buildScheduleTaskMenu,
  parseScheduleButtonId,
  scheduleEntryLabel,
  scheduleMenuExpiredText,
  scheduleOpenButtonId,
  type ScheduleMenuAction,
  type ScheduleMenuClick,
} from '../core/schedule-menu.js';
import {
  buildSettingValueMenu,
  buildSettingsMenu,
  modelListAgent,
  parseSettingButtonId,
  settingNotice,
  settingValuePage,
  settingsMenuExpiredText,
  settingsMenuSupersededText,
  type SettingButtonClick,
  type SettingChoice,
  type SettingOption,
  type SettingRow,
  type SettingsScreenInput,
} from '../core/settings.js';
import { parseRetryButtonId, type RetryButtonClick } from '../core/turn-retry.js';
import {
  buildWorkdirMenu,
  buildWorkdirScreen,
  parseWorkdirButtonId,
  workdirBreadcrumbs,
  workdirChoiceText,
  workdirIndexOf,
  workdirMenuExpiredText,
  workdirMenuLockedText,
  workdirMenuSupersededText,
  workdirPageOf,
  workdirParentOf,
  workdirUnreadableText,
  type WorkdirButtonClick,
  type WorkdirOption,
} from '../core/workdir-menu.js';
import {
  DEFAULT_ASK_TIMEOUT_MS as PROTOCOL_DEFAULT_ASK_TIMEOUT_MS,
  DEFAULT_ASK_REMINDER_MS,
} from '../ipc/protocol.js';
import { tMenus, type MenusMessageKey } from '../core/i18n/menus.js';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type {
  AgentCommand,
  AgentElicitation,
  AgentPermissionRequest,
  AskCard,
  ButtonInteraction,
  ConversationId,
  EffortSelector,
  ElicitAnswer,
  ElicitField,
  ElicitQuestion,
  FormValues,
  InboundMessage,
  MessageRef,
  ModelSelector,
  PermissionAnswer,
  SettingsScreen,
  SlashCommandSpec,
  WorkdirScreen,
} from '../types.js';
import type { CallOffReason } from './conversation-context.js';
import { GatewayStopping, type AskButtonsOptions, type AskOutcome, type DaemonContext } from './daemon-context.js';
import {
  checkForm,
  composeFieldPrompt,
  composeFormPrompt,
  fieldButtons,
  formCard,
  isTyped,
  problemText,
  readTyped,
  submittedText,
  type FormPick,
  type FormProblem,
} from './elicit-form.js';

const DEFAULT_ASK_TIMEOUT_MS = PROTOCOL_DEFAULT_ASK_TIMEOUT_MS;
// Discord caps messages at 25 components (5×5); commands past this cap are listed as text rather than dropped.
const PICKER_BUTTON_MAX = 25;
// Format `ask:<reqId>:<index>` (≤100 chars; must not start with `input`).
const ASK_PREFIX = 'ask:';
const ASK_ECHO_MAX = 300;
const PERMISSION_TITLE_MAX = 600;

const SCHEDULE_TYPED_OPS: Record<string, 'pause' | 'resume' | 'remove' | 'run'> = {
  pause: 'pause',
  resume: 'resume',
  delete: 'remove',
  remove: 'remove',
  rm: 'remove',
  run: 'run',
};

export function parseAskButtonId(buttonId: string): { reqId: string; index: number } | null {
  const parsed = parseButtonId(buttonId, ASK_PREFIX);
  return parsed && { reqId: parsed.reqId, index: parsed.n };
}

export function agentCommandToSpec(cmd: AgentCommand): SlashCommandSpec | null {
  if (!SLASH_NAME_RE.test(cmd.name)) return null;
  const description = (cmd.description || cmd.name).slice(0, SLASH_DESC_MAX);
  const spec: SlashCommandSpec = { name: cmd.name, description };
  if (cmd.hint) {
    spec.options = [
      { name: 'input', description: cmd.hint.slice(0, SLASH_DESC_MAX), type: 'string', required: false },
    ];
  }
  return spec;
}

export function composeElicitPrompt(
  q: ElicitQuestion,
  index: number,
  total: number,
  note?: string
): string {
  const heading = total > 1 ? `(${index + 1}/${total}) ${q.prompt}` : q.prompt;
  const detail = q.options
    .filter((o) => o.description)
    .map((o) => `**${o.label}** — ${o.description}`)
    .join('\n');
  const body = detail ? `${heading}\n\n${detail}` : heading;
  return note ? `${body}\n\n${note}` : body;
}

// Neutralize runs of 3+ backticks so a tool preview cannot break out of the fenced block.
function fenceSafe(s: string): string {
  return s.replace(/`{3,}/g, '``');
}

function permissionTitle(title: string): string {
  return fenceSafe(title.length > PERMISSION_TITLE_MAX ? `${title.slice(0, PERMISSION_TITLE_MAX)}…` : title);
}

export function composePermissionPrompt(
  title: string,
  timeoutMs: number,
  detail?: string,
  locale: Locale = 'en'
): string {
  const shown = permissionTitle(title);
  const change = detail ? `\n\n\`\`\`\n${fenceSafe(detail)}\n\`\`\`` : '';
  const minutes = Math.round(timeoutMs / 60_000);
  return tMenus(locale, 'permission_prompt', { shown, change, minutes });
}

export function permissionCard(request: AgentPermissionRequest, timeoutMs: number): AskCard {
  return {
    variant: 'permission',
    prompt: permissionTitle(request.title),
    ...(request.detail ? { detail: fenceSafe(request.detail) } : {}),
    options: request.options.map((o) => ({
      label: o.label,
      ...(o.allows === undefined ? {} : { allows: o.allows }),
      ...(o.always ? { always: true } : {}),
    })),
    multi: false,
    acceptsText: false,
    timeoutMin: Math.round(timeoutMs / 60_000),
    state: 'open',
  };
}

export function elicitCard(q: ElicitQuestion, index: number, total: number, multi: boolean): AskCard {
  return {
    variant: 'question',
    prompt: q.prompt,
    ...(total > 1 ? { step: { n: index + 1, of: total } } : {}),
    options: q.options.map((o) => (o.description ? { label: o.label, description: o.description } : { label: o.label })),
    multi,
    acceptsText: q.customKey !== undefined,
    state: 'open',
    ...(multi ? { picked: [] } : {}),
  };
}

export function questionCard(prompt: string, labels: string[]): AskCard {
  return { variant: 'question', prompt, options: labels.map((label) => ({ label })), multi: false, acceptsText: true, state: 'open' };
}

/** How a question that got no answer ended, for its card. */
export type AskClose = { state: 'replaced' | 'withdrawn' } | { state: 'cancelled'; reason?: string };

const SIGNAL_NOTES = {
  replaced: 'ask_outcome_replaced',
  withdrawn: 'ask_outcome_withdrawn',
  stopped: 'ask_outcome_stopped',
} as const satisfies Record<NonNullable<AskButtonsOptions['signalMeans']>, MenusMessageKey>;

/** What a card closed by its signal says under the question, and how it is shown to have ended. */
function closeOf(means: keyof typeof SIGNAL_NOTES, locale: Locale): { note: string; close: AskClose } {
  const said = tMenus(locale, SIGNAL_NOTES[means]);
  return means === 'stopped' ? { note: `(${said})`, close: { state: 'cancelled', reason: said } } : { note: said, close: { state: means } };
}

const CALL_OFF_NOTES = {
  stopped: 'ask_off_stopped',
  interrupted: 'ask_off_interrupted',
  rewound: 'ask_off_rewound',
  'agent process ended': 'ask_off_process_ended',
  'context cleared': 'ask_off_cleared',
  'stopped from the topic that opened it': 'ask_off_opener',
  'stopped from the iteration page': 'ask_off_iteration',
  'its job is over': 'ask_off_job_over',
  'its conversation is cleared': 'ask_off_cleared',
  'its check is called off': 'ask_off_check',
  'the iteration moved on': 'ask_off_moved_on',
  'its iteration is deleted': 'ask_off_iteration_gone',
} as const satisfies Record<CallOffReason, MenusMessageKey>;

/** What ends a posted question: an answer to one, or a form submitted whole. */
type AskSettled = AskOutcome | { kind: 'form'; values: FormValues };

export function settledCard(card: AskCard, outcome: AskSettled | null, labels: string[], close: AskClose): AskCard {
  const { picked: _picked, emptyDone: _empty, problem: _problem, ...base } = card;
  if (outcome === null) return { ...base, ...close };
  switch (outcome.kind) {
    case 'option':
      return { ...base, state: 'answered', picked: outcome.labels.map((l) => labels.indexOf(l)).filter((i) => i >= 0) };
    case 'text':
      return { ...base, state: 'answered', typed: echoOf(outcome.text) };
    case 'form':
      return { ...base, state: 'answered', submitted: outcome.values };
    case 'timeout':
      return { ...base, state: 'timeout' };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function echoOf(text: string): string {
  return text.length > ASK_ECHO_MAX ? `${text.slice(0, ASK_ECHO_MAX)}…` : text;
}

function canMultiSelect(platform: PlatformAdapter, q: ElicitQuestion): boolean {
  return q.multi && platform.capabilities.editButtons;
}

export function buildAskButtons(
  reqId: string,
  labels: string[],
  selected?: ReadonlySet<number>,
  locale: Locale = 'en'
): ButtonSpec[] {
  const buttons: ButtonSpec[] = labels.map((label, i) => ({
    // custom_id: `ask:` prefix + index (≤100 chars; must not start with `input`).
    id: `${ASK_PREFIX}${reqId}:${i}`,
    label: selected ? `${selected.has(i) ? '☑' : '☐'} ${label}` : label,
  }));
  if (selected) {
    buttons.push({
      id: `${ASK_PREFIX}${reqId}:${labels.length}`,
      label: selected.size > 0
        ? tMenus(locale, 'elicit_done_count_btn', { count: selected.size })
        : tMenus(locale, 'elicit_done_btn'),
      style: 'primary',
    });
  }
  return buttons;
}

interface ElicitGap {
  acceptsText: boolean;
  parked?: { text: string; asMessage?: () => void };
  cancelled?: CallOffReason;
  withdrawn?: AbortSignal;
}

/** Where a question is put. */
interface AskPlace {
  conversationId: ConversationId;
  platform: PlatformAdapter;
  address: ConversationAddress;
  /** Aborts when the agent takes it back, wherever its rounds are. */
  withdrawn: AbortSignal | undefined;
}

/** The options of a question its agent can take back. */
const takenBackBy = (withdrawn: AbortSignal | undefined): Pick<AskButtonsOptions, 'signal' | 'signalMeans'> =>
  withdrawn ? { signal: withdrawn, signalMeans: 'withdrawn' } : {};

interface PendingAsk {
  resolve: (outcome: AskSettled | null) => void;
  timer: NodeJS.Timeout;
  reminderTimer?: NodeJS.Timeout;
  ref: MessageRef;
  labels: string[];
  prompt: string;
  adapter: PlatformAdapter;
  acceptsText: boolean;
  conversationId?: ConversationId;
  selected?: Set<number>;
  card?: AskCard;
  /** The buttons are a form's, submit and cancel: what a submit is checked against. */
  form?: ElicitField[];
}

// Stores command names by index: Telegram caps callback_data at 64 bytes and hashes longer ids lossily.
interface PendingPick {
  conversationId: ConversationId;
  names: string[];
  conversation: ConversationRef;
  // Edit the menu's own captured ref, never the click event's messageId (Telegram reports callback_query id there).
  ref?: MessageRef;
}

interface PendingModelMenu {
  conversationId: ConversationId;
  agentId: string;
  conversation: ConversationRef;
  options: ModelOption[];
  current?: string;
  pageSize: number;
  ref?: MessageRef;
}

interface PendingEffortMenu {
  conversationId: ConversationId;
  agentId: string;
  conversation: ConversationRef;
  options: EffortOption[];
  current?: string;
  ref?: MessageRef;
}

type SettingsAck = { tone: 'ok' | 'info' | 'error'; text: string };

function expiredAck(): SettingsAck {
  return { tone: 'error', text: settingsMenuExpiredText() };
}

interface PendingSettingsMenu {
  conversationId: ConversationId;
  conversation: ConversationRef;
  rows: SettingRow[];
  open?: { row: SettingRow; options: SettingOption[]; hint?: string };
  choices?: SettingChoice[];
  pageSize: number;
  ref?: MessageRef;
  locale?: Locale;
}

interface PendingScheduleMenu {
  conversationId: ConversationId;
  conversation: ConversationRef;
  ref?: MessageRef;
  ids: string[];
  open?: { id: string; confirm: boolean };
  pageSize: number;
}

interface PendingWorkdirMenu {
  conversationId: ConversationId;
  agentId: string;
  conversation: ConversationRef;
  options: WorkdirOption[];
  current: string;
  root: string;
  browsing: string;
  host?: string;
  truncated: number;
  posixPaths: boolean;
  supportsScreen: boolean;
  pageSize: number;
  ref?: MessageRef;
  /** Set when retired before `sendButtons` resolved, so `.then` closes the menu immediately on arrival. */
  retiredText?: string;
}

interface PendingAgentMenu {
  conversationId: ConversationId;
  conversation: ConversationRef;
  groups: AgentGroup[];
  current: string | undefined;
  pageSize: number;
  ref?: MessageRef;
  retry?: string;
}

interface PendingRewindMenu {
  conversationId: ConversationId;
  conversation: ConversationRef;
  turns: RewindMenuTurn[];
  ref?: MessageRef;
}

/** Subset of DaemonContext used by DaemonMenus (narrow consumer port). */
export type MenuDeps = Pick<
  DaemonContext,
  'config' | 'platforms' | 'registry' | 'voice' | 'schedules' | 'delegation' | 'offlineNames'
>;

/** Owns all eight pending menu/ask tables, their expiry/retirement, and button click handling. */
export class DaemonMenus {
  private pendingAsks = new Map<string, PendingAsk>();
  private readonly commandAsks = new AbortController();
  private commandsAsking = 0;
  // Holds answers or /stop arriving in the network gap between multi-round elicitations so they don't abort the form.
  private elicitGaps = new Map<ConversationId, ElicitGap>();
  private agentCommands = new Map<string, AgentCommand[]>();
  readonly pendingPicks = new Map<string, PendingPick>();
  private pendingModelMenus = new Map<string, PendingModelMenu>();
  private pendingEffortMenus = new Map<string, PendingEffortMenu>();
  private pendingSettingsMenus = new Map<string, PendingSettingsMenu>();
  private pendingScheduleMenus = new Map<string, PendingScheduleMenu>();
  private pendingWorkdirMenus = new Map<string, PendingWorkdirMenu>();
  private pendingAgentMenus = new Map<string, PendingAgentMenu>();
  private pendingRewindMenus = new Map<string, PendingRewindMenu>();

  constructor(private readonly ctx: MenuDeps) {}

  setAgentCommands(agentId: string, cmds: AgentCommand[]): void {
    if (cmds.length === 0) this.agentCommands.delete(agentId);
    else this.agentCommands.set(agentId, cmds);
  }

  hasPendingWork(id: ConversationId): boolean {
    for (const pending of this.pendingAsks.values()) {
      if (pending.conversationId === id) return true;
    }
    return false;
  }

  questionOf(conversationId: ConversationId): string | undefined {
    for (const pending of this.pendingAsks.values()) {
      if (pending.conversationId !== conversationId) continue;
      return pending.prompt.trim() || undefined;
    }
    return undefined;
  }

  clearMenus(): void {
    this.pendingPicks.clear();
    this.pendingModelMenus.clear();
    this.pendingEffortMenus.clear();
    this.pendingSettingsMenus.clear();
    this.pendingScheduleMenus.clear();
    this.pendingAgentMenus.clear();
  }

  clearAsks(): void {
    for (const pending of this.pendingAsks.values()) {
      try {
        clearTimeout(pending.timer);
        if (pending.reminderTimer) clearTimeout(pending.reminderTimer);
        pending.resolve(null);
      } catch {
        // Cleanup must not block exit.
      }
    }
    this.pendingAsks.clear();
  }

  /**
   * End what commands wait on over IPC, which stop() has to do before it waits for their connections. The questions of the
   * agents themselves are left alone: a restart hands those over unanswered (clearAsks ends what is left). True: some waited.
   */
  stopCommandAsks(): boolean {
    this.commandAsks.abort();
    return this.commandsAsking > 0;
  }

  /** askButtons for a command: at the stop it is let go at once, a card still on its way to a slow chat or not. */
  async askForCommand(...[platform, address, prompt, labels, timeoutMs, conversationId, opts]: Parameters<DaemonContext['askButtons']>): Promise<AskOutcome | null> {
    const stopSignal = this.commandAsks.signal;
    if (stopSignal.aborted) throw new GatewayStopping();
    let letGo = (): void => {};
    const stopping = new Promise<never>((_, reject) => (letGo = () => reject(new GatewayStopping())));
    stopSignal.addEventListener('abort', letGo, { once: true });
    this.commandsAsking++;
    try {
      return await Promise.race([
        this.postAsk(platform, address, prompt, labels, timeoutMs, conversationId, {
          ...opts,
          ...(opts?.signal ? { stopSignal } : { signal: stopSignal, signalMeans: 'stopped' }),
        }).then((o) => (o?.kind === 'form' ? null : o)),
        stopping,
      ]);
    } finally {
      this.commandsAsking--;
      stopSignal.removeEventListener('abort', letGo);
    }
  }

  askButtons(
    platform: PlatformAdapter,
    address: ConversationAddress,
    prompt: string,
    labels: string[],
    timeoutMs: number,
    conversationId?: ConversationId,
    opts: AskButtonsOptions = {}
  ): Promise<AskOutcome | null> {
    // Only a form's own ask (askForm) ends as one.
    return this.postAsk(platform, address, prompt, labels, timeoutMs, conversationId, opts).then((o) => (o?.kind === 'form' ? null : o));
  }

  private postAsk(
    platform: PlatformAdapter,
    address: ConversationAddress,
    prompt: string,
    labels: string[],
    timeoutMs: number,
    conversationId: ConversationId | undefined,
    opts: AskButtonsOptions & {
      form?: ElicitField[];
      stopSignal?: AbortSignal;
      onExternalSettler?: (settle: (label: string, note: string) => boolean) => void;
    }
  ): Promise<AskSettled | null> {
    const signalMeans = opts.signalMeans ?? 'replaced';
    if (signalMeans === 'withdrawn' && opts.signal?.aborted) return Promise.resolve(null);
    const locale = localeOf(this.ctx.config);
    const reqId = randomUUID().slice(0, 8);
    let earlyExternal: { label: string; note: string } | undefined;
    let postedResolved = false;
    opts.onExternalSettler?.((label, note) => {
      if (!postedResolved) {
        if (earlyExternal) return false;
        earlyExternal = { label, note };
        return true;
      }
      return this.settleAsk(reqId, { kind: 'option', labels: [label] }, note);
    });
    const acceptsText = opts.acceptsText ?? true;
    const selected = opts.multi ? new Set<number>() : undefined;
    const buttons = buildAskButtons(reqId, labels, selected, locale);
    // Append elicit_multi_hint here rather than in `prompt`, because retireAsk reprints `prompt` under the final outcome.
    const hint = tMenus(locale, 'elicit_multi_hint');
    const card = opts.card;
    const sendOpts: SendOptions | undefined =
      opts.kind || card || !acceptsText
        ? {
            ...(opts.kind ? { kind: opts.kind } : {}),
            ...(card ? { ask: card } : {}),
            ...(!acceptsText ? { acceptsText: false } : {}),
          }
        : undefined;
    const body = selected ? `${prompt}\n\n${hint}` : prompt;
    const posted =
      opts.existingRef && platform.capabilities.editButtons
        ? platform
            .editButtons(opts.existingRef, body, buttons, undefined, sendOpts)
            .then(() => opts.existingRef!)
            .catch(() => platform.sendButtons(address, body, buttons, undefined, sendOpts))
        : platform.sendButtons(address, body, buttons, undefined, sendOpts);
    return posted.then((ref) => {
      opts.onPosted?.(ref);
      return new Promise<AskSettled | null>((resolve) => {
          const timeoutNote = opts.timeoutNote ?? tMenus(locale, 'ask_outcome_timeout');
          const timer = setTimeout(() => {
            if (this.settleAsk(reqId, { kind: 'timeout' }, timeoutNote)) {
              if (conversationId !== undefined && timeoutMs >= DEFAULT_ASK_TIMEOUT_MS) {
                this.ctx.registry.reclaimAfterAskTimeout(conversationId);
              }
            }
          }, timeoutMs);
          const reminderTimer =
            timeoutMs > DEFAULT_ASK_REMINDER_MS
              ? setTimeout(() => {
                  void platform
                    .sendMessage(address, opts.reminderNote ?? tMenus(locale, 'elicit_reminder_text'))
                    .catch((err) =>
                      console.warn(
                        `[ask] ${conversationId ?? reqId}: failed to send reminder notice:`,
                        err instanceof Error ? err.message : err
                      )
                    );
                }, DEFAULT_ASK_REMINDER_MS)
              : undefined;
          const { note, close } = closeOf(signalMeans, locale);
          const closeBySignal = (): void => void this.settleAsk(reqId, null, note, close);
          const closeByStop = opts.stopSignal
            ? (): void => {
                const stopped = closeOf('stopped', locale);
                void this.settleAsk(reqId, null, stopped.note, stopped.close);
              }
            : undefined;
          this.pendingAsks.set(reqId, {
            resolve: (outcome) => {
              opts.signal?.removeEventListener('abort', closeBySignal);
              if (closeByStop) opts.stopSignal?.removeEventListener('abort', closeByStop);
              resolve(outcome);
            },
            timer,
            reminderTimer,
            ref,
            labels,
            prompt,
            adapter: platform,
            acceptsText,
            conversationId,
            ...(selected ? { selected } : {}),
            ...(card ? { card } : {}),
            ...(opts.form ? { form: opts.form } : {}),
          });
          opts.signal?.addEventListener('abort', closeBySignal, { once: true });
          if (closeByStop) opts.stopSignal?.addEventListener('abort', closeByStop, { once: true });
          if (opts.stopSignal?.aborted) closeByStop?.();
          else if (opts.signal?.aborted) closeBySignal();
          postedResolved = true;
          this.finalizePostedAsk(reqId, conversationId, acceptsText, earlyExternal);
        });
    });
  }

  private finalizePostedAsk(
    reqId: string,
    conversationId: ConversationId | undefined,
    acceptsText: boolean,
    earlyExternal: { label: string; note: string } | undefined
  ): void {
    if (earlyExternal && this.pendingAsks.has(reqId)) {
      this.settleAsk(reqId, { kind: 'option', labels: [earlyExternal.label] }, earlyExternal.note);
    }
    if (conversationId !== undefined && this.pendingAsks.has(reqId)) {
      this.settleFromGap(reqId, conversationId, acceptsText);
      if (this.pendingAsks.has(reqId)) this.ctx.delegation.childChanged(conversationId);
    }
  }

  private settleAsk(
    reqId: string,
    outcome: AskSettled | null,
    shown: string,
    close: AskClose = { state: 'cancelled' }
  ): boolean {
    const pending = this.pendingAsks.get(reqId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    if (pending.reminderTimer) clearTimeout(pending.reminderTimer);
    this.pendingAsks.delete(reqId);
    const card = pending.card && settledCard(pending.card, outcome, pending.labels, close);
    const redrawn = card !== undefined && pending.adapter.capabilities.editButtons;
    pending.resolve(
      redrawn && outcome?.kind === 'option' ? { ...outcome, redraw: (change) => this.retireAsk(pending, shown, { ...card, ...change }) } : outcome
    );
    this.retireAsk(pending, shown, card);
    return true;
  }

  private callOff(reqId: string, reason: CallOffReason): boolean {
    const why = tMenus(localeOf(this.ctx.config), CALL_OFF_NOTES[reason]);
    return this.settleAsk(reqId, null, `(${why})`, { state: 'cancelled', reason: why });
  }

  // Replay any answer or cancellation that arrived while the next elicitation round was in flight (see elicitGaps).
  private settleFromGap(reqId: string, conversationId: ConversationId, acceptsText: boolean): void {
    const gap = this.elicitGaps.get(conversationId);
    if (!gap) return;
    if (gap.cancelled !== undefined) {
      this.callOff(reqId, gap.cancelled);
      return;
    }
    if (acceptsText && gap.parked !== undefined) {
      const parked = gap.parked;
      gap.parked = undefined;
      this.answerPendingAskWithText(conversationId, parked.text, parked.asMessage);
    }
  }

  private retireAsk(pending: PendingAsk, outcome: string, card?: AskCard): void {
    const text = `${pending.prompt}\n\n${outcome}`;
    // Use editButtons([]) where supported; text-only editMessage leaves buttons live on Slack/Lark.
    const edit = pending.adapter.capabilities.editButtons
      ? pending.adapter.editButtons(pending.ref, text, [], undefined, card ? { ask: card } : undefined)
      : pending.adapter.editMessage(pending.ref, text);
    void edit.catch(() => undefined);
  }

  answerPendingAskWithText(conversationId: ConversationId, text: string, asMessage?: () => void): boolean {
    let match: string | undefined;
    for (const [reqId, pending] of this.pendingAsks) {
      if (pending.conversationId === conversationId && pending.acceptsText) match = reqId;
    }
    if (match === undefined) {
      // Park at most one typed answer during a between-rounds gap; a second message is not parked.
      const gap = this.elicitGaps.get(conversationId);
      if (!gap?.acceptsText || gap.parked !== undefined || gap.cancelled !== undefined || gap.withdrawn?.aborted) return false;
      gap.parked = { text, ...(asMessage ? { asMessage } : {}) };
      console.log(`[ask] ${conversationId}: answer parked for the question being posted`);
      return true;
    }
    const locale = localeOf(this.ctx.config);
    this.settleAsk(match, { kind: 'text', text }, tMenus(locale, 'ask_outcome_answered', { echo: echoOf(text) }));
    console.log(`[ask] ${conversationId}: question answered by a typed reply`);
    return true;
  }

  cancelPendingAsks(conversationId: ConversationId, reason: CallOffReason): number {
    const gap = this.elicitGaps.get(conversationId);
    if (gap && gap.cancelled === undefined) {
      gap.cancelled = reason;
      gap.parked = undefined;
    }
    let cancelled = 0;
    for (const [reqId, pending] of [...this.pendingAsks]) {
      if (pending.conversationId !== conversationId) continue;
      if (this.callOff(reqId, reason)) cancelled++;
    }
    if (cancelled > 0) console.log(`[ask] ${conversationId}: ${cancelled} question(s) called off (${reason})`);
    return cancelled;
  }

  // Buttons only (security invariant 1): typed replies never approve permissions; platforms without buttons decline.
  async onPermissionRequest(
    conversationId: ConversationId,
    platform: PlatformAdapter,
    address: ConversationAddress,
    request: AgentPermissionRequest,
    withdrawn?: AbortSignal,
    onExternalSettler?: (settle: (optionId: string, note: string) => boolean) => void
  ): Promise<PermissionAnswer> {
    const locale = localeOf(this.ctx.config);
    if (!platform.capabilities.buttons) {
      return { kind: 'unavailable', why: tMenus(locale, 'permission_no_buttons', { platform: platform.platformType }) };
    }
    const answer = await this.postAsk(
      platform,
      address,
      composePermissionPrompt(request.title, DEFAULT_ASK_TIMEOUT_MS, request.detail, locale),
      request.options.map((o) => o.label),
      DEFAULT_ASK_TIMEOUT_MS,
      conversationId,
      {
        acceptsText: false,
        timeoutNote: tMenus(locale, 'permission_timeout_note'),
        card: permissionCard(request, DEFAULT_ASK_TIMEOUT_MS),
        ...takenBackBy(withdrawn),
        ...(onExternalSettler
          ? {
              onExternalSettler: (settleLabel) => {
                onExternalSettler((optionId, note) => {
                  const picked = request.options.find((o) => o.optionId === optionId);
                  if (!picked) return false;
                  return settleLabel(picked.label, note);
                });
              },
            }
          : {}),
      }
    );
    if (answer === null) return { kind: 'cancelled' };
    if (answer.kind === 'timeout') return { kind: 'unanswered', waitedMs: DEFAULT_ASK_TIMEOUT_MS };
    if (answer.kind !== 'option') return { kind: 'cancelled' };
    const picked = request.options.find((o) => o.label === answer.labels[0]);
    return picked ? { kind: 'selected', optionId: picked.optionId } : { kind: 'cancelled' };
  }

  async onElicitRequest(
    conversationId: ConversationId,
    platform: PlatformAdapter,
    address: ConversationAddress,
    request: AgentElicitation,
    withdrawn?: AbortSignal
  ): Promise<ElicitAnswer> {
    const { fields } = request;
    // A form has no questions, and `every` of none is true: what is typed beside one is a message.
    const gap: ElicitGap = {
      acceptsText: !fields && request.questions.every((q) => q.customKey !== undefined),
      withdrawn,
    };
    this.elicitGaps.set(conversationId, gap);
    try {
      const place: AskPlace = { conversationId, platform, address, withdrawn };
      if (!fields) return await this.askRounds(place, request);
      const values = platform.capabilities.forms
        ? await this.askForm(place, request.message, fields)
        : await this.askFields(place, request.message, fields, gap);
      console.log(`[elicit] ${conversationId}: form ${values ? `answered, ${Object.keys(values).length} of ${fields.length} fields filled in` : 'not answered; cancelling'}`);
      return values ? { action: 'accept', content: values } : { action: 'cancel' };
    } finally {
      // An agent that takes a question back may have asked its next one already: that gap is its own.
      if (this.elicitGaps.get(conversationId) === gap) this.elicitGaps.delete(conversationId);
      if (gap.parked !== undefined) {
        if (withdrawn?.aborted && gap.parked.asMessage) gap.parked.asMessage();
        else console.warn(`[ask] ${conversationId}: a parked answer was never delivered (${gap.parked.text.length} chars)`);
      }
    }
  }

  /** The whole form in one card; null when it was called off or nobody answered. */
  private async askForm({ conversationId, platform, address, withdrawn }: AskPlace, message: string, fields: ElicitField[]): Promise<FormValues | null> {
    const locale = localeOf(this.ctx.config);
    const outcome = await this.postAsk(
      platform,
      address,
      composeFormPrompt(message, fields, locale),
      [tMenus(locale, 'form_submit_btn'), tMenus(locale, 'form_cancel_btn')],
      DEFAULT_ASK_TIMEOUT_MS,
      conversationId,
      { acceptsText: false, card: formCard(message, fields), form: fields, reminderNote: tMenus(locale, 'form_reminder'), ...takenBackBy(withdrawn) }
    );
    return outcome?.kind === 'form' ? outcome.values : null;
  }

  /** The form a field at a time, where the platform draws none; null as in askForm. */
  private async askFields(place: AskPlace, message: string, fields: ElicitField[], gap: ElicitGap): Promise<FormValues | null> {
    const values: Array<[string, FormValues[string]]> = [];
    for (const [i, field] of fields.entries()) {
      const pick = await this.askField(place, message, fields, i, gap);
      if (pick === 'cancel') return null;
      if (pick !== 'skip') values.push([field.key, pick.value]);
    }
    return Object.fromEntries(values);
  }

  /** One field's question, put again for as long as what is typed cannot be its answer. */
  private async askField(
    { conversationId, platform, address, withdrawn }: AskPlace,
    message: string,
    fields: ElicitField[],
    index: number,
    gap: ElicitGap
  ): Promise<FormPick> {
    const locale = localeOf(this.ctx.config);
    const field = fields[index]!;
    const buttons = fieldButtons(field, locale);
    const labels = buttons.map((b) => b.label);
    const acceptsText = isTyped(field);
    let problem: FormProblem | undefined;
    for (;;) {
      // Words typed while this question is on its way are its answer only if it takes any.
      gap.acceptsText = acceptsText;
      const prompt = composeFieldPrompt(message, fields, index, locale, problem);
      const card = { ...questionCard(prompt, labels), acceptsText };
      const answer = await this.askButtons(platform, address, prompt, labels, DEFAULT_ASK_TIMEOUT_MS, conversationId, { acceptsText, card, ...takenBackBy(withdrawn) });
      if (answer === null || answer.kind === 'timeout') return 'cancel';
      if (answer.kind === 'option') return buttons.find((b) => b.label === answer.labels[0])?.pick ?? 'cancel';
      const read = readTyped(field, answer.text);
      if ('value' in read) return read;
      problem = read.problem;
    }
  }

  private async askRounds({ conversationId, platform, address, withdrawn }: AskPlace, request: AgentElicitation): Promise<ElicitAnswer> {
    const locale = localeOf(this.ctx.config);
    const content: Record<string, string | string[]> = {};
    for (const [i, q] of request.questions.entries()) {
      const multi = canMultiSelect(platform, q);
      const answer = await this.askButtons(
        platform,
        address,
        composeElicitPrompt(
          q,
          i,
          request.questions.length,
          q.multi && !multi ? tMenus(locale, 'elicit_multi_degraded') : undefined
        ),
        q.options.map((o) => o.label),
        DEFAULT_ASK_TIMEOUT_MS,
        conversationId,
        { acceptsText: q.customKey !== undefined, multi, card: elicitCard(q, i, request.questions.length, multi), ...takenBackBy(withdrawn) }
      );
      if (answer === null || answer.kind === 'timeout') {
        console.log(`[elicit] ${conversationId}: question ${i + 1} went unanswered; cancelling`);
        return { action: 'cancel' };
      }
      if (answer.kind === 'text') {
        // Leave the enum key unset when answering via customKey so the harness does not see two competing answers.
        content[q.customKey!] = answer.text;
        continue;
      }
      // Return each option's `value`, not its button `label` (ACP separates display text from answer value).
      const picked = answer.labels.map((l) => q.options.find((o) => o.label === l)?.value);
      if (picked.some((v) => v === undefined)) return { action: 'cancel' };
      const values = picked as string[];
      // Multi-select schema expects string[] even when a single option was ticked.
      content[q.key] = q.multi ? values : values[0]!;
    }
    return { action: 'accept', content };
  }

  onButton(ev: ButtonInteraction): void {
    // Prefixes (`vtx:`/`mdl:`/`mpg:`/`eff:`/`wdr:`/`wdp:`/`stg:`/`stv:`/`stp:`/`stb:`/`cmd:`/`ask:`/`rty:`)
    // are pairwise non-prefixing, so this order is for readability, not correctness.
    if (this.ctx.voice.onClick(ev)) return;
    const model = parseModelButtonId(ev.buttonId);
    if (model) {
      this.onModelClick(ev, model);
      return;
    }
    const effort = parseEffortButtonId(ev.buttonId);
    if (effort) {
      void this.onEffortClick(ev, effort);
      return;
    }
    const workdir = parseWorkdirButtonId(ev.buttonId);
    if (workdir) {
      this.onWorkdirClick(ev, workdir);
      return;
    }
    const agentClick = parseAgentButtonId(ev.buttonId);
    if (agentClick) {
      this.onAgentClick(ev, agentClick);
      return;
    }
    const rewindClick = parseRewindButtonId(ev.buttonId);
    if (rewindClick) {
      this.onRewindClick(ev, rewindClick);
      return;
    }
    const retry = parseRetryButtonId(ev.buttonId);
    if (retry) {
      this.onRetryClick(ev, retry);
      return;
    }
    const setting = parseSettingButtonId(ev.buttonId);
    if (setting) {
      if (ev.locale) {
        const parsed = normalizeLocale(ev.locale);
        if (parsed) {
          const menu = this.pendingSettingsMenus.get(setting.reqId);
          if (menu) menu.locale = parsed;
        }
      }
      this.onSettingClick(ev, setting);
      return;
    }
    const schedule = parseScheduleButtonId(ev.buttonId);
    if (schedule) {
      this.onScheduleClick(ev, schedule);
      return;
    }
    const pick = parsePickButtonId(ev.buttonId);
    if (pick) {
      this.onPickClick(ev, pick);
      return;
    }
    const parsed = parseAskButtonId(ev.buttonId);
    if (!parsed) return;
    const pending = this.pendingAsks.get(parsed.reqId);
    if (!pending) return;
    if (pending.form) this.onFormClick(parsed.reqId, parsed.index, pending, pending.form, ev.form);
    else this.onAskClick(parsed.reqId, parsed.index, pending);
  }

  /** A form's two buttons: submit, which ends it only when every value holds, and cancel. */
  private onFormClick(reqId: string, index: number, pending: PendingAsk, fields: ElicitField[], form: FormValues | undefined): void {
    const locale = localeOf(this.ctx.config);
    if (index === 1) this.settleAsk(reqId, null, tMenus(locale, 'ask_outcome_cancelled'));
    if (index !== 0) return;
    const checked = form ? checkForm(fields, form) : { problem: { key: 'form_problem_nothing' as const } };
    if ('values' in checked) {
      this.settleAsk(reqId, { kind: 'form', values: checked.values }, submittedText(fields, checked.values, locale, echoOf));
      return;
    }
    const problem = problemText(locale, checked.problem);
    console.log(`[elicit] ${pending.conversationId ?? reqId}: form not taken: ${problem}`);
    this.repaintAsk(reqId, pending, `${pending.prompt}\n\n⚠️ ${problem}`, pending.card && { ...pending.card, problem });
  }

  private onAskClick(reqId: string, index: number, pending: PendingAsk): void {
    const locale = localeOf(this.ctx.config);
    const { labels, selected } = pending;
    if (!selected) {
      if (index >= labels.length) return;
      const label = labels[index]!;
      this.settleAsk(reqId, { kind: 'option', labels: [label] }, tMenus(locale, 'ask_outcome_selected', { selection: label }));
      return;
    }
    if (index > labels.length) return;
    if (index < labels.length) {
      if (selected.has(index)) selected.delete(index);
      else selected.add(index);
      this.redrawAsk(reqId, pending);
      return;
    }
    if (selected.size === 0) {
      this.redrawAsk(reqId, pending, true);
      return;
    }
    const chosen = [...selected].sort((a, b) => a - b).map((i) => labels[i]!);
    this.settleAsk(reqId, { kind: 'option', labels: chosen }, tMenus(locale, 'ask_outcome_selected', { selection: chosen.join(', ') }));
  }

  private redrawAsk(reqId: string, pending: PendingAsk, empty = false): void {
    const locale = localeOf(this.ctx.config);
    const note = empty ? `\n${tMenus(locale, 'elicit_multi_empty')}` : '';
    const body = `${pending.prompt}\n\n${tMenus(locale, 'elicit_multi_hint')}${note}`;
    const card = pending.card && {
      ...pending.card,
      picked: [...(pending.selected ?? [])].sort((a, b) => a - b),
      ...(empty ? { emptyDone: true } : {}),
    };
    this.repaintAsk(reqId, pending, body, card);
  }

  /** Draw an open question again, with its buttons. */
  private repaintAsk(reqId: string, pending: PendingAsk, body: string, card: AskCard | undefined): void {
    const locale = localeOf(this.ctx.config);
    void pending.adapter
      .editButtons(pending.ref, body, buildAskButtons(reqId, pending.labels, pending.selected, locale), undefined, card ? { ask: card } : undefined)
      .catch((err) =>
        console.warn(
          `[ask] ${pending.conversationId ?? reqId}: failed to repaint the question:`,
          err instanceof Error ? err.message : err
        )
      );
  }

  // ───────────────────── harness picker ─────────────────────

  onPickerRequest(conversationId: ConversationId, agentId: string, msg: InboundMessage): void {
    const adapter = this.ctx.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    const address = addressOf(msg.conversation);
    const send = (text: string): void => {
      void adapter
        .sendMessage(address, text)
        .catch((e) => console.error('[picker] reply failed:', e instanceof Error ? e.message : e));
    };

    const locale = localeOf(this.ctx.config);
    const def = findAgent(this.ctx.config, agentId);
    const label = agentDisplayName(def, agentId);
    const cmd = harnessCommandName(def?.harness) ?? label;
    const reported = this.agentCommands.get(agentId);
    if (!reported || reported.length === 0) {
      send(tMenus(locale, 'picker_no_commands', { label, cmd }));
      return;
    }

    const generic = genericNativeNames(def?.harness);
    const offered = reported.filter((c) => !generic.has(c.name) && agentCommandToSpec(c) !== null);
    if (offered.length === 0) {
      send(tMenus(locale, 'picker_none_beyond_menu', { label }));
      return;
    }

    const shown = offered.slice(0, PICKER_BUTTON_MAX);
    const overflow = offered.slice(PICKER_BUTTON_MAX);
    this.retirePicksFor(conversationId);
    const reqId = randomUUID().slice(0, 8);
    this.pendingPicks.set(reqId, {
      conversationId,
      names: shown.map((c) => c.name),
      conversation: msg.conversation,
    });

    let prompt = tMenus(locale, 'picker_prompt', { label });
    if (overflow.length > 0) {
      prompt += tMenus(locale, 'picker_overflow', { count: overflow.length, list: overflow.map((c) => `/${c.name}`).join(', ') });
    }
    const buttons = shown.map((c, i) => ({ id: `${PICK_PREFIX}${reqId}:${i}`, label: `/${c.name}` }));
    void adapter
      .sendButtons(address, prompt, buttons)
      .then((ref) => {
        const pending = this.pendingPicks.get(reqId);
        if (pending) pending.ref = ref;
      })
      .catch((e) => {
        this.pendingPicks.delete(reqId);
        console.error('[picker] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private retirePicksFor(conversationId: ConversationId): void {
    const locale = localeOf(this.ctx.config);
    for (const [reqId, pick] of this.pendingPicks) {
      if (pick.conversationId !== conversationId) continue;
      this.pendingPicks.delete(reqId);
      const adapter = this.ctx.platforms.get(pick.conversation.platform);
      if (!adapter || !pick.ref) continue;
      void adapter
        .editButtons(pick.ref, tMenus(locale, 'picker_replaced'), [])
        .catch((e) => console.warn('[picker] menu edit failed:', e instanceof Error ? e.message : e));
    }
  }

  private onPickClick(ev: ButtonInteraction, parsed: { reqId: string; index: number }): void {
    const locale = localeOf(this.ctx.config);
    const pick = this.pendingPicks.get(parsed.reqId);
    if (!pick) {
      console.log(`[picker] click on an expired menu (${parsed.reqId})`);
      void this.ctx.platforms
        .get(ev.conversation.platform)
        ?.sendMessage(
          addressOf(ev.conversation),
          tMenus(locale, 'picker_expired')
        )
        .catch(() => undefined);
      return;
    }
    const name = pick.names[parsed.index];
    if (name === undefined) return;

    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied picker click from ${clicker.platform}:${clicker.user}`);
      return;
    }

    this.pendingPicks.delete(parsed.reqId);
    const platformId = pick.conversation.platform;
    const address = addressOf(pick.conversation);
    // Deliver straight to the menu's recorded conversation — re-routing a bare `/cmd` would hit routing.default.
    const delivered = this.ctx.registry.dispatchTo(pick.conversationId, {
      conversation: { ...pick.conversation, user: clicker.user },
      messageId: ev.messageId,
      content: `/${name}`,
      timestamp: Date.now(),
      mentionedSelf: true,
    });
    if (!delivered) {
      void this.ctx.platforms
        .get(platformId)
        ?.sendMessage(address, tMenus(locale, 'picker_conv_gone', { name }))
        .catch(() => undefined);
      return;
    }
    const ackRef = pick.ref ?? { address, messageId: ev.messageId };
    void this.ctx.platforms
      .get(platformId)
      ?.editMessage(ackRef, `→ /${name}`)
      .catch((e) => console.warn('[picker] click ack edit failed:', e instanceof Error ? e.message : e));
  }

  // ───────────────────── /model menu ─────────────────────

  onModelMenuRequest(
    conversationId: ConversationId,
    agentId: string,
    msg: InboundMessage,
    selector: ModelSelector
  ): void {
    const adapter = this.ctx.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    this.retireModelMenusFor(conversationId);

    const reqId = randomUUID().slice(0, 8);
    // Copied, not referenced: the harness owns this array and may rebuild it mid-session (same for effort/workdir/settings).
    const options = [...selector.options];
    const pageSize = resolvePageSize(adapter.capabilities.menuPageSize);
    const pending: PendingModelMenu = {
      conversationId,
      agentId,
      conversation: msg.conversation,
      options,
      current: selector.current,
      pageSize,
    };
    this.pendingModelMenus.set(reqId, pending);

    const locale = localeOf(this.ctx.config);
    const index = modelIndexOf(options, selector.current);
    const view = buildModelMenu({
      reqId,
      options,
      current: selector.current,
      page: index >= 0 ? modelPageOf(index, pageSize) : 0,
      pageSize,
      locale,
    });
    void adapter
      .sendButtons(addressOf(msg.conversation), view.text, view.buttons)
      .then((ref) => {
        // Keep the menu's own ref for edits (see PendingPick.ref; same for effort/workdir/settings menus).
        pending.ref = ref;
      })
      .catch((e) => {
        this.pendingModelMenus.delete(reqId);
        console.error('[model] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private retireModelMenusFor(conversationId: ConversationId): void {
    const locale = localeOf(this.ctx.config);
    for (const [reqId, menu] of this.pendingModelMenus) {
      if (menu.conversationId !== conversationId) continue;
      this.pendingModelMenus.delete(reqId);
      this.editModelMenu(menu, modelMenuSupersededText(menu.current, locale), []);
    }
  }

  private editModelMenu(
    menu: PendingModelMenu,
    text: string,
    buttons: Array<{ id: string; label: string }>
  ): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter) return;
    if (!menu.ref) {
      console.warn('[model] menu has no message ref yet; skipping the edit');
      return;
    }
    void adapter
      .editButtons(menu.ref, text, buttons)
      .catch((e) => console.warn('[model] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private onModelClick(ev: ButtonInteraction, click: ModelButtonClick): void {
    // Re-check clicker against allowlist: anyone in a shared channel can tap a menu button.
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied model-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }

    const locale = localeOf(this.ctx.config);
    const menu = this.pendingModelMenus.get(click.reqId);
    if (!menu) {
      console.log(`[model] click on an expired menu (${click.reqId})`);
      this.replyToClick(ev, modelMenuExpiredText(locale));
      return;
    }

    if (click.kind === 'page') {
      const view = buildModelMenu({
        reqId: click.reqId,
        options: menu.options,
        current: menu.current,
        page: click.page,
        pageSize: menu.pageSize,
        locale,
      });
      this.editModelMenu(menu, view.text, view.buttons);
      return;
    }
    void this.onModelPickClick(ev, click.reqId, menu, click.index);
  }

  private async onModelPickClick(
    ev: ButtonInteraction,
    reqId: string,
    menu: PendingModelMenu,
    index: number
  ): Promise<void> {
    const locale = localeOf(this.ctx.config);
    const option = menu.options[index];
    if (!option) {
      // Only reachable from a mangled/hashed callback id (e.g. Telegram >64B); still reply (same for workdir/settings).
      console.warn(`[model] click index ${index} is outside the menu's ${menu.options.length} options`);
      this.replyToClick(ev, modelMenuExpiredText(locale));
      return;
    }

    const result = await this.ctx.registry.applyModelChoice(menu.conversationId, menu.agentId, option.value);
    const text = modelChoiceText(result, locale);
    console.log(`[model] ${menu.conversationId}: ${option.value} → ${result.kind}`);

    const retire =
      result.kind === 'applied' ||
      result.kind === 'gone' ||
      result.kind === 'rebound' ||
      result.kind === 'missing';
    if (retire) {
      this.pendingModelMenus.delete(reqId);
      this.editModelMenu(menu, text, []);
      return;
    }
    const view = buildModelMenu({
      reqId,
      options: menu.options,
      current: menu.current,
      page: modelPageOf(index, menu.pageSize),
      pageSize: menu.pageSize,
      locale,
    });
    this.editModelMenu(menu, `${view.text}\n\n${text}`, view.buttons);
  }

  private replyToClick(ev: ButtonInteraction, text: string): void {
    void this.ctx.platforms
      .get(ev.conversation.platform)
      ?.sendMessage(addressOf(ev.conversation), text)
      .catch((e) => console.warn('[menu] failed to answer a click:', e instanceof Error ? e.message : e));
  }

  // ───────────────────── /effort menu ─────────────────────

  onEffortMenuRequest(
    conversationId: ConversationId,
    agentId: string,
    msg: InboundMessage,
    selector: EffortSelector
  ): void {
    const adapter = this.ctx.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    this.retireEffortMenusFor(conversationId);

    const locale = localeOf(this.ctx.config);
    const reqId = randomUUID().slice(0, 8);
    const options = [...selector.options];
    const pending: PendingEffortMenu = {
      conversationId,
      agentId,
      conversation: msg.conversation,
      options,
      current: selector.current,
    };
    this.pendingEffortMenus.set(reqId, pending);

    const view = buildEffortMenu({ reqId, options, current: selector.current, locale });
    void adapter
      .sendButtons(addressOf(msg.conversation), view.text, view.buttons)
      .then((ref) => {
        pending.ref = ref;
      })
      .catch((e) => {
        this.pendingEffortMenus.delete(reqId);
        console.error('[effort] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private retireEffortMenusFor(conversationId: ConversationId): void {
    const locale = localeOf(this.ctx.config);
    for (const [reqId, menu] of this.pendingEffortMenus) {
      if (menu.conversationId !== conversationId) continue;
      this.pendingEffortMenus.delete(reqId);
      this.editEffortMenu(menu, effortMenuSupersededText(menu.current, locale), []);
    }
  }

  private editEffortMenu(
    menu: PendingEffortMenu,
    text: string,
    buttons: Array<{ id: string; label: string }>
  ): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter) return;
    if (!menu.ref) {
      console.warn('[effort] menu has no message ref yet; skipping the edit');
      return;
    }
    void adapter
      .editButtons(menu.ref, text, buttons)
      .catch((e) => console.warn('[effort] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private async onEffortClick(ev: ButtonInteraction, click: EffortButtonClick): Promise<void> {
    // Re-check clicker against allowlist (shared channel menu).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied effort-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }

    const locale = localeOf(this.ctx.config);
    const menu = this.pendingEffortMenus.get(click.reqId);
    const option = menu?.options[click.index];
    if (!menu || !option) {
      console.log(`[effort] click on an expired menu (${click.reqId}:${click.index})`);
      this.replyToClick(ev, effortMenuExpiredText(locale));
      return;
    }

    const result = await this.ctx.registry.applyEffortChoice(menu.conversationId, menu.agentId, option.value);
    const text = effortChoiceText(result, locale);
    console.log(`[effort] ${menu.conversationId}: ${option.value} → ${result.kind}`);

    if (result.kind !== 'failed') {
      this.pendingEffortMenus.delete(click.reqId);
      this.editEffortMenu(menu, text, []);
      return;
    }
    const view = buildEffortMenu({ reqId: click.reqId, options: menu.options, current: menu.current, locale });
    this.editEffortMenu(menu, `${view.text}\n\n${text}`, view.buttons);
  }

  // ───────────────────── /cd workdir menu ─────────────────────

  onWorkdirMenuRequest(
    conversationId: ConversationId,
    agentId: string,
    conv: ConversationRef,
    menu: {
      options: WorkdirOption[];
      current: string;
      truncated: number;
      root?: string;
      browsing?: string;
      host?: string;
      posixPaths?: boolean;
    }
  ): void {
    const adapter = this.ctx.platforms.get(conv.platform);
    if (!adapter) return;
    this.retireWorkdirMenusFor(conversationId);

    const reqId = randomUUID().slice(0, 8);
    const options = [...menu.options];
    const pageSize = resolvePageSize(
      adapter.capabilities.workdirPageSize ?? adapter.capabilities.menuPageSize,
      WORKDIR_PAGE_SIZE_MAX
    );
    const root = menu.root ?? options[0]?.path ?? menu.current;
    const browsing = menu.browsing ?? root;
    const pending: PendingWorkdirMenu = {
      conversationId,
      agentId,
      conversation: conv,
      options,
      current: menu.current,
      root,
      browsing,
      ...(menu.host ? { host: menu.host } : {}),
      truncated: menu.truncated,
      posixPaths: Boolean(menu.posixPaths),
      supportsScreen: Boolean(adapter.capabilities.workdirScreen),
      pageSize,
    };
    this.pendingWorkdirMenus.set(reqId, pending);

    const locale = localeOf(this.ctx.config);
    const index = workdirIndexOf(options, menu.current);
    const rendered = this.renderWorkdirView(
      reqId,
      pending,
      index >= 0 ? workdirPageOf(index, pageSize) : 0,
      locale
    );
    void adapter
      .sendButtons(
        addressOf(conv),
        rendered.text,
        rendered.buttons,
        undefined,
        rendered.screen ? { workdir: rendered.screen } : undefined
      )
      .then((ref) => {
        pending.ref = ref;
        if (pending.retiredText !== undefined) {
          this.editWorkdirMenu(pending, pending.retiredText, []);
        }
      })
      .catch((e) => {
        this.pendingWorkdirMenus.delete(reqId);
        console.error('[workdir] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private renderWorkdirView(
    reqId: string,
    menu: PendingWorkdirMenu,
    page: number,
    locale: Locale,
    error?: string
  ): { text: string; buttons: Array<{ id: string; label: string }>; screen?: WorkdirScreen } {
    const view = buildWorkdirMenu({
      reqId,
      options: menu.options,
      current: menu.current,
      page,
      pageSize: menu.pageSize,
      locale,
    });
    const baseText =
      menu.truncated > 0
        ? `${view.text}\n${tMenus(locale, 'workdir_summary_more', { truncated: menu.truncated })}`
        : view.text;
    const text = error ? `${baseText}\n\n${error}` : baseText;
    const screen = menu.supportsScreen
      ? buildWorkdirScreen({
          reqId,
          agentId: menu.agentId,
          ...(menu.host ? { host: menu.host } : {}),
          root: menu.root,
          current: menu.current,
          browsing: menu.browsing,
          options: menu.options,
          truncated: menu.truncated,
          posixPaths: menu.posixPaths,
          ...(error ? { error } : {}),
          ...(this.ctx.config.workdir?.sort === 'frecency' ? { order: 'frecency' as const } : {}),
        })
      : undefined;
    return { text, buttons: view.buttons, ...(screen ? { screen } : {}) };
  }

  private resolveBrowseTarget(menu: PendingWorkdirMenu, click: WorkdirButtonClick): string | undefined {
    if (click.kind === 'up') return workdirParentOf(menu.browsing, menu.posixPaths);
    if (click.kind === 'home') return menu.root;
    if (click.kind === 'crumb') return workdirBreadcrumbs(menu.browsing, menu.posixPaths)[click.index]?.path;
    if (click.kind === 'enter') return menu.options[click.index]?.path;
    if (click.kind === 'refresh') return menu.browsing;
    return undefined;
  }

  private async browseWorkdir(
    menu: PendingWorkdirMenu,
    reqId: string,
    targetDir: string,
    opts?: { readonly refresh?: boolean }
  ): Promise<void> {
    const locale = localeOf(this.ctx.config);
    const scan = await this.ctx.registry.scanWorkdirAt(
      menu.agentId,
      targetDir,
      opts?.refresh ? { refresh: true } : undefined
    );
    if (this.pendingWorkdirMenus.get(reqId) !== menu) return;
    if (!scan.ok) {
      const errText = workdirUnreadableText(targetDir, scan.reason, locale);
      const rendered = this.renderWorkdirView(reqId, menu, 0, locale, errText);
      this.editWorkdirMenu(menu, rendered.text, rendered.buttons, rendered.screen);
      return;
    }
    menu.browsing = targetDir;
    menu.options = [...scan.options];
    menu.truncated = scan.truncated;
    const rendered = this.renderWorkdirView(reqId, menu, 0, locale);
    this.editWorkdirMenu(menu, rendered.text, rendered.buttons, rendered.screen);
  }

  retireWorkdirMenusFor(
    conversationId: ConversationId,
    reason: 'superseded' | 'session-started' = 'superseded'
  ): void {
    const locale = localeOf(this.ctx.config);
    for (const [reqId, menu] of this.pendingWorkdirMenus) {
      if (menu.conversationId !== conversationId) continue;
      this.pendingWorkdirMenus.delete(reqId);
      const text =
        reason === 'session-started'
          ? workdirMenuLockedText(menu.current, locale)
          : workdirMenuSupersededText(menu.current, locale);
      menu.retiredText = text;
      if (menu.ref) this.editWorkdirMenu(menu, text, []);
    }
  }

  private editWorkdirMenu(
    menu: PendingWorkdirMenu,
    text: string,
    buttons: Array<{ id: string; label: string }>,
    screen?: WorkdirScreen
  ): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter) return;
    if (!menu.ref) {
      console.warn('[workdir] menu has no message ref yet; skipping the edit');
      return;
    }
    void adapter
      .editButtons(menu.ref, text, buttons, undefined, screen ? { workdir: screen } : undefined)
      .catch((e) => console.warn('[workdir] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private onWorkdirClick(ev: ButtonInteraction, click: WorkdirButtonClick): void {
    // Re-check clicker against allowlist (shared channel menu; ends the active session).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied workdir-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }

    const locale = localeOf(this.ctx.config);
    const menu = this.pendingWorkdirMenus.get(click.reqId);
    if (!menu) {
      console.log(`[workdir] click on an expired menu (${click.reqId})`);
      this.replyToClick(ev, workdirMenuExpiredText(locale));
      return;
    }

    if (click.kind === 'page') {
      const rendered = this.renderWorkdirView(click.reqId, menu, click.page, locale);
      this.editWorkdirMenu(menu, rendered.text, rendered.buttons, rendered.screen);
      return;
    }

    if (click.kind !== 'pick') {
      const target = this.resolveBrowseTarget(menu, click);
      if (target) {
        void this.browseWorkdir(menu, click.reqId, target, click.kind === 'refresh' ? { refresh: true } : undefined);
      }
      return;
    }

    const option = menu.options[click.index];
    if (!option) {
      console.warn(`[workdir] click index ${click.index} is outside the menu's ${menu.options.length} options`);
      this.replyToClick(ev, workdirMenuExpiredText(locale));
      return;
    }

    const result = this.ctx.registry.applyWorkdirChoice(menu.conversationId, menu.agentId, option.path);
    const text = workdirChoiceText(result, locale);
    console.log(`[workdir] ${menu.conversationId}: ${option.path} → ${result.kind}`);

    if (result.kind === 'failed') {
      const rendered = this.renderWorkdirView(
        click.reqId,
        menu,
        workdirPageOf(click.index, menu.pageSize),
        locale,
        text
      );
      this.editWorkdirMenu(menu, rendered.text, rendered.buttons, rendered.screen);
      return;
    }
    this.pendingWorkdirMenus.delete(click.reqId);
    this.editWorkdirMenu(menu, text, []);
  }

  // ───────────────────── Retry & /agent menu ─────────────────────

  private onRetryClick(ev: ButtonInteraction, click: RetryButtonClick): void {
    // Re-check clicker against allowlist (shared channel button sending input to an agent).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied retry click from ${clicker.platform}:${clicker.user}`);
      return;
    }
    if (click.mode === 'same') {
      this.runRetry(click.retryId, clicker.user, undefined, (text) => this.replyToClick(ev, text));
      return;
    }
    if (click.mode === 'reconnect') {
      const at = this.ctx.registry.conversationAt(clicker.platform, addressOf(clicker))?.key;
      this.runRetry(click.retryId, clicker.user, undefined, (text) => this.replyToClick(ev, text), { at });
      return;
    }
    const record = this.ctx.registry.retryRecord(click.retryId);
    if (!record) {
      this.replyToClick(ev, 'Nothing to retry any more — a later turn has run since, or this one was already retried.');
      return;
    }
    const groups = agentGroups(this.ctx.config.agents, this.ctx.offlineNames());
    this.onAgentMenuRequest(record.conversation, clicker, { groups, current: record.agentId }, click.retryId);
  }

  private runRetry(retryId: string, user: string, agentId: string | undefined, say: (text: string) => void, reconnect?: { at?: ConversationId }): void {
    this.ctx.registry
      .retryTurn({ retryId, user, ...(agentId ? { agentId } : {}), ...(reconnect ? { reconnect: true, at: reconnect.at } : {}) })
      .then((r) => say(r.text))
      .catch((e) => {
        console.error('[retry] failed:', e instanceof Error ? e.message : e);
        say(`Could not retry: ${e instanceof Error ? e.message : String(e)}`);
      });
  }

  onAgentMenuRequest(
    conversationId: ConversationId,
    conversation: ConversationRef,
    menu: { groups: AgentGroup[]; current: string | undefined },
    retry?: string
  ): void {
    const adapter = this.ctx.platforms.get(conversation.platform);
    if (!adapter) return;
    const locale = localeOf(this.ctx.config);
    for (const [reqId, old] of this.pendingAgentMenus) {
      if (old.conversationId !== conversationId) continue;
      this.pendingAgentMenus.delete(reqId);
      this.editAgentMenu(old, tMenus(locale, 'picker_replaced'), []);
    }
    const reqId = randomUUID().slice(0, 8);
    const pending: PendingAgentMenu = {
      conversationId,
      conversation,
      groups: menu.groups.map((g) => ({ ...g, agents: [...g.agents] })),
      current: menu.current,
      pageSize: resolvePageSize(adapter.capabilities.menuPageSize),
      ...(retry ? { retry } : {}),
    };
    this.pendingAgentMenus.set(reqId, pending);
    const view = buildAgentMenu({
      reqId,
      groups: pending.groups,
      current: pending.current,
      pageSize: pending.pageSize,
      ...(retry ? { purpose: 'retry' as const } : {}),
      locale,
    });
    void adapter
      .sendButtons(addressOf(conversation), view.text, view.buttons)
      .then((ref) => {
        pending.ref = ref;
      })
      .catch((e) => {
        this.pendingAgentMenus.delete(reqId);
        console.error('[agent] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private editAgentMenu(
    menu: PendingAgentMenu,
    text: string,
    buttons: Array<{ id: string; label: string }>,
    opts?: SendOptions
  ): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter || !menu.ref) return;
    void adapter
      .editButtons(menu.ref, text, buttons, undefined, opts)
      .catch((e) => console.warn('[agent] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private onAgentClick(ev: ButtonInteraction, click: AgentButtonClick): void {
    // Re-check clicker against allowlist (shared channel menu; changes who answers).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied agent-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }
    const locale = localeOf(this.ctx.config);
    const menu = this.pendingAgentMenus.get(click.reqId);
    if (!menu) {
      this.replyToClick(ev, 'That menu has expired — send /agent again.');
      return;
    }
    const render = (group?: number, page?: number): void => {
      const view = buildAgentMenu({
        reqId: click.reqId,
        groups: menu.groups,
        current: menu.current,
        group,
        page,
        pageSize: menu.pageSize,
        ...(menu.retry ? { purpose: 'retry' as const } : {}),
        locale,
      });
      this.editAgentMenu(menu, view.text, view.buttons);
    };
    if (click.kind === 'group') return render(click.group);
    if (click.kind === 'back') return render();
    if (click.kind === 'page') return render(click.group, click.page);
    const def = flatAgents(menu.groups)[click.index];
    this.pendingAgentMenus.delete(click.reqId);
    if (menu.retry) {
      if (!def) return this.editAgentMenu(menu, 'That agent is no longer configured.', []);
      this.runRetry(menu.retry, clicker.user, def.id, (text) => this.editAgentMenu(menu, text, []));
      return;
    }
    const result = def
      ? this.ctx.registry.chooseAgent(menu.conversationId, def.id, menu.conversation)
      : { text: 'That agent is no longer configured.' };
    this.editAgentMenu(menu, result.text, [], result.handoff ? { handoff: result.handoff } : undefined);
    if (def) this.ctx.registry.offerPlacement(menu.conversationId, def.id, menu.conversation);
  }

  onRewindMenuRequest(conversationId: ConversationId, conversation: ConversationRef, turns: RewindMenuTurn[]): void {
    const adapter = this.ctx.platforms.get(conversation.platform);
    if (!adapter) return;
    const locale = localeOf(this.ctx.config);
    for (const [reqId, old] of this.pendingRewindMenus) {
      if (old.conversationId !== conversationId) continue;
      this.pendingRewindMenus.delete(reqId);
      this.editRewindMenu(old, tMenus(locale, 'picker_replaced'), []);
    }
    const reqId = randomUUID().slice(0, 8);
    const pending: PendingRewindMenu = { conversationId, conversation, turns: [...turns] };
    this.pendingRewindMenus.set(reqId, pending);
    const view = buildRewindMenu({ reqId, turns: pending.turns, locale });
    void adapter
      .sendButtons(addressOf(conversation), view.text, view.buttons)
      .then((ref) => {
        pending.ref = ref;
      })
      .catch((e) => {
        this.pendingRewindMenus.delete(reqId);
        console.error('[rewind] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private editRewindMenu(menu: PendingRewindMenu, text: string, buttons: Array<{ id: string; label: string }>): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter || !menu.ref) return;
    void adapter
      .editButtons(menu.ref, text, buttons)
      .catch((e) => console.warn('[rewind] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private onRewindClick(ev: ButtonInteraction, click: RewindButtonClick): void {
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied rewind-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }
    const locale = localeOf(this.ctx.config);
    const menu = this.pendingRewindMenus.get(click.reqId);
    if (!menu) {
      this.replyToClick(ev, tMenus(locale, 'rewind_menu_expired'));
      return;
    }
    this.pendingRewindMenus.delete(click.reqId);
    if (click.kind === 'cancel') {
      this.editRewindMenu(menu, tMenus(locale, 'rewind_menu_cancelled'), []);
      return;
    }
    void this.ctx.registry
      .rewindTurn(menu.conversationId, menu.conversation, click.turn)
      .then((body) => {
        if (body !== undefined) this.editRewindMenu(menu, body, []);
      })
      .catch((e) => {
        console.error('[rewind] menu click failed:', e instanceof Error ? e.message : e);
        this.editRewindMenu(menu, tMenus(locale, 'rewind_failed', { reason: e instanceof Error ? e.message : String(e) }), []);
      });
  }

  // ───────────────────── /setting menu ─────────────────────

  onSettingMenuRequest(
    conversationId: ConversationId,
    msg: InboundMessage,
    menu: {
      rows: SettingRow[];
      open?: { row: SettingRow; options: SettingOption[]; hint?: string };
      asking?: Promise<unknown>;
    }
  ): void {
    const adapter = this.ctx.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    this.retireSettingsMenusFor(conversationId);

    const reqId = randomUUID().slice(0, 8);
    const clientLocale = (msg.locale ? normalizeLocale(msg.locale) : undefined) ?? localeOf(this.ctx.config);
    const pending: PendingSettingsMenu = {
      conversationId,
      conversation: msg.conversation,
      rows: [...menu.rows],
      pageSize: resolvePageSize(adapter.capabilities.menuPageSize),
      locale: clientLocale,
      ...(menu.open ? { open: { ...menu.open, options: [...menu.open.options] } } : {}),
    };
    this.pendingSettingsMenus.set(reqId, pending);

    const view = this.renderSettingsMenu(reqId, pending);
    void adapter
      .sendButtons(addressOf(msg.conversation), view.text, view.buttons, view.screen)
      .then((ref) => {
        pending.ref = ref;
        if (menu.asking) this.whenModelsArrive(reqId, pending, menu.asking);
      })
      .catch((e) => {
        this.pendingSettingsMenus.delete(reqId);
        console.error('[setting] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private renderSettingsMenu(
    reqId: string,
    menu: PendingSettingsMenu,
    page = 0,
    ack?: SettingsAck
  ): { text: string; buttons: Array<{ id: string; label: string }>; screen?: SettingsScreen } {
    const wantsScreen =
      this.ctx.platforms.get(menu.conversation.platform)?.capabilities.settingsScreen === true;
    const notice = ack ? { tone: ack.tone, text: ack.text } : undefined;
    const open = menu.open;
    const locale = menu.locale ?? localeOf(this.ctx.config);
    const view = open
      ? buildSettingValueMenu({
          reqId,
          row: open.row,
          options: open.options,
          page: wantsScreen ? 0 : page,
          pageSize: wantsScreen ? Math.max(1, open.options.length) : menu.pageSize,
          locale,
          ...(open.hint ? { hint: open.hint } : {}),
          ...(wantsScreen ? { screen: this.valueScreenInput(open.row, notice, locale) } : {}),
        })
      : buildSettingsMenu({
          reqId,
          rows: menu.rows,
          locale,
          ...(this.ctx.schedules
            ? { extra: { id: scheduleOpenButtonId(reqId), label: scheduleEntryLabel(this.ctx.schedules.tasks()) } }
            : {}),
          ...(wantsScreen ? { screen: this.listScreenInput(menu, notice, locale) } : {}),
        });
    if (!menu.open) {
      if (view.choices) menu.choices = view.choices;
      else delete menu.choices;
    }
    return {
      text: ack ? `${ack.text}\n\n${view.text}` : view.text,
      buttons: view.buttons,
      ...(view.screen ? { screen: view.screen } : {}),
    };
  }

  private listScreenInput(menu: PendingSettingsMenu, notice?: SettingsAck, locale?: Locale): SettingsScreenInput {
    const loc = locale ?? menu.locale ?? localeOf(this.ctx.config);
    return {
      cfg: this.ctx.config,
      options: (row: SettingRow) => this.ctx.registry.settingOptionsFor(menu.conversationId, row, false, loc).options,
      here: this.ctx.registry.settingsBoundAgent(menu.conversationId),
      locale: loc,
      ...(notice ? { notice } : {}),
    };
  }

  private valueScreenInput(row: SettingRow, notice?: SettingsAck, locale?: Locale): { cfg: Config; notice?: SettingsAck; loading?: boolean; locale?: Locale } {
    const listAgent = modelListAgent(row, this.ctx.config);
    const loading = listAgent !== undefined && this.ctx.registry.modelListLoading(listAgent);
    return {
      cfg: this.ctx.config,
      locale: locale ?? localeOf(this.ctx.config),
      ...(notice ? { notice } : {}),
      ...(loading ? { loading } : {}),
    };
  }

  private retireSettingsMenusFor(conversationId: ConversationId): void {
    for (const [reqId, menu] of this.pendingSettingsMenus) {
      if (menu.conversationId !== conversationId) continue;
      this.pendingSettingsMenus.delete(reqId);
      this.editSettingsMenu(menu, settingsMenuSupersededText(), []);
    }
    for (const [reqId, menu] of this.pendingScheduleMenus) {
      if (menu.conversationId !== conversationId) continue;
      this.pendingScheduleMenus.delete(reqId);
      this.editMenuMessage(menu, settingsMenuSupersededText(), []);
    }
  }

  private editSettingsMenu(
    menu: PendingSettingsMenu,
    text: string,
    buttons: Array<{ id: string; label: string }>,
    screen?: SettingsScreen
  ): void {
    this.editMenuMessage(menu, text, buttons, screen);
  }

  private editMenuMessage(
    menu: { conversation: ConversationRef; ref?: MessageRef },
    text: string,
    buttons: Array<{ id: string; label: string }>,
    screen?: SettingsScreen
  ): void {
    const adapter = this.ctx.platforms.get(menu.conversation.platform);
    if (!adapter) return;
    if (!menu.ref) {
      console.warn('[setting] menu has no message ref yet; skipping the edit');
      return;
    }
    void adapter
      .editButtons(menu.ref, text, buttons, screen)
      .catch((e) => console.warn('[setting] menu edit failed:', e instanceof Error ? e.message : e));
  }

  private onSettingClick(ev: ButtonInteraction, click: SettingButtonClick): void {
    // Re-check clicker against allowlist (shared channel menu; edits config.yaml, security invariant 1).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied settings-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }

    const menu = this.pendingSettingsMenus.get(click.reqId);
    if (!menu) {
      console.log(`[setting] click on an expired menu (${click.reqId})`);
      this.replyToClick(ev, settingsMenuExpiredText());
      return;
    }

    switch (click.kind) {
      case 'open':
        this.openSettingLevel(click.reqId, menu, click.index);
        return;
      case 'choose':
        this.chooseSettingValue(click.reqId, menu, click.index);
        return;
      case 'set':
        this.setSettingFromList(click.reqId, menu, click.index);
        return;
      case 'type':
        this.typeSettingValue(click.reqId, menu, ev.value);
        return;
      case 'page':
        this.editSettingsMenu(menu, ...this.viewParts(click.reqId, menu, click.page));
        return;
      case 'back':
        delete menu.open;
        menu.rows = this.ctx.registry.settingRows(menu.locale);
        this.editSettingsMenu(menu, ...this.viewParts(click.reqId, menu));
        return;
      default: {
        const _exhaustive: never = click;
        throw new Error(`unknown settings click: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private viewParts(
    reqId: string,
    menu: PendingSettingsMenu,
    page = 0,
    ack?: SettingsAck
  ): [string, Array<{ id: string; label: string }>, SettingsScreen?] {
    const view = this.renderSettingsMenu(reqId, menu, page, ack);
    return [view.text, view.buttons, view.screen];
  }

  private openSettingLevel(reqId: string, menu: PendingSettingsMenu, index: number): void {
    const frozen = menu.rows[index];
    if (!frozen) {
      console.warn(`[setting] click index ${index} is outside the menu's ${menu.rows.length} rows`);
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu));
      return;
    }
    const rows = this.ctx.registry.settingRows(menu.locale);
    const row = rows.find((r) => r.id === frozen.id && r.target === frozen.target) ?? frozen;
    const { options, hint, asking } = this.ctx.registry.settingOptionsFor(menu.conversationId, row, true, menu.locale);
    menu.rows = rows;
    menu.open = { row, options, ...(hint ? { hint } : {}) };
    this.editSettingsMenu(
      menu,
      ...this.viewParts(reqId, menu, settingValuePage(row, options, menu.pageSize))
    );
    if (asking) this.whenModelsArrive(reqId, menu, asking);
  }

  private whenModelsArrive(reqId: string, menu: PendingSettingsMenu, asking: Promise<unknown>): void {
    const row = menu.open?.row;
    void asking.then(() => {
      const open = menu.open;
      if (this.pendingSettingsMenus.get(reqId) !== menu || !open || !row) return;
      if (open.row.id !== row.id || open.row.target !== row.target) return;
      const { options, hint } = this.ctx.registry.settingOptionsFor(menu.conversationId, open.row, false, menu.locale);
      menu.open = { row: open.row, options, ...(hint ? { hint } : {}) };
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, settingValuePage(open.row, options, menu.pageSize)));
    });
  }

  private typeSettingValue(reqId: string, menu: PendingSettingsMenu, value: string | undefined): void {
    const open = menu.open;
    if (!open) {
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, expiredAck()));
      return;
    }
    const typed = value?.trim();
    if (!typed) {
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, { tone: 'error', text: 'Type a value first.' }));
      return;
    }
    const result = this.ctx.registry.applySetting(menu.conversationId, open.row, typed);
    console.log(`[setting] ${menu.conversationId}: ${open.row.label} ← typed "${typed}" → ${result.kind}`);
    if (result.kind !== 'saved') {
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, settingNotice(result)));
      return;
    }
    delete menu.open;
    menu.rows = this.ctx.registry.settingRows(menu.locale);
    this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, settingNotice(result)));
  }

  private chooseSettingValue(reqId: string, menu: PendingSettingsMenu, index: number): void {
    const open = menu.open;
    if (!open) {
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu));
      return;
    }
    const option = open.options[index];
    if (!option) {
      console.warn(`[setting] value index ${index} is outside ${open.options.length} options`);
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, expiredAck()));
      return;
    }

    const result = this.ctx.registry.applySetting(menu.conversationId, open.row, option.raw);
    const ack = settingNotice(result);
    console.log(`[setting] ${menu.conversationId}: ${open.row.label} ← ${option.raw} → ${result.kind}`);

    if (result.kind !== 'saved') {
      this.editSettingsMenu(
        menu,
        ...this.viewParts(reqId, menu, settingValuePage(open.row, open.options, menu.pageSize), ack)
      );
      return;
    }
    delete menu.open;
    menu.rows = this.ctx.registry.settingRows(menu.locale);
    this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, ack));
  }

  private setSettingFromList(reqId: string, menu: PendingSettingsMenu, index: number): void {
    const choice = menu.open ? undefined : menu.choices?.[index];
    const frozen = choice ? menu.rows[choice.row] : undefined;
    if (!choice || !frozen) {
      console.warn(`[setting] list choice ${index} does not match the screen on this menu`);
      delete menu.open;
      this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, expiredAck()));
      return;
    }
    const row =
      this.ctx.registry.settingRows(menu.locale).find((r) => r.id === frozen.id && r.target === frozen.target) ?? frozen;
    const result = this.ctx.registry.applySetting(menu.conversationId, row, choice.raw);
    console.log(`[setting] ${menu.conversationId}: ${row.label} ← ${choice.raw} → ${result.kind}`);
    menu.rows = this.ctx.registry.settingRows(menu.locale);
    this.editSettingsMenu(menu, ...this.viewParts(reqId, menu, 0, settingNotice(result)));
  }

  // ───────────────────── scheduled tasks under /setting ─────────────────────

  onScheduleSetting(id: ConversationId, msg: InboundMessage, args: string[], canMenu: boolean): void {
    const adapter = this.ctx.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    const reply = (text: string): void =>
      void adapter
        .sendMessage(addressOf(msg.conversation), text)
        .catch((e) => console.warn('[schedule] reply failed:', e instanceof Error ? e.message : e));
    if (!this.ctx.schedules) {
      reply('Scheduled tasks are not enabled in this gateway.');
      return;
    }
    const [verb, rawId] = args;
    if (!verb) {
      if (canMenu) this.postScheduleMenu(id, msg, adapter);
      else
        reply(
          `${taskListText(this.ctx.schedules.tasks(), this.ctx.schedules.now())}\n\nManage one with \`/setting schedule pause|resume|delete|run <id>\`.`
        );
      return;
    }
    const op = SCHEDULE_TYPED_OPS[verb.toLowerCase()];
    if (!op || !rawId) {
      reply('Usage: `/setting schedule` to list, or `/setting schedule pause|resume|delete|run <id>`.');
      return;
    }
    try {
      const view = this.ctx.schedules.op(rawId.replace(/^#/, ''), op, id);
      if (op === 'run') reply(`⏰ Running \`#${view.id}\` **${view.name}** now.`);
    } catch (e) {
      reply(e instanceof Error ? e.message : String(e));
    }
  }

  private postScheduleMenu(conversationId: ConversationId, msg: InboundMessage, adapter: PlatformAdapter): void {
    this.retireSettingsMenusFor(conversationId);
    const reqId = randomUUID().slice(0, 8);
    const menu: PendingScheduleMenu = {
      conversationId,
      conversation: msg.conversation,
      ids: [],
      pageSize: resolvePageSize(adapter.capabilities.menuPageSize),
    };
    this.pendingScheduleMenus.set(reqId, menu);
    const view = this.renderScheduleMenu(reqId, menu);
    void adapter
      .sendButtons(addressOf(msg.conversation), view.text, view.buttons)
      .then((ref) => {
        menu.ref = ref;
      })
      .catch((e) => {
        this.pendingScheduleMenus.delete(reqId);
        console.error('[schedule] failed to post the menu:', e instanceof Error ? e.message : e);
      });
  }

  private renderScheduleMenu(
    reqId: string,
    menu: PendingScheduleMenu,
    prefix?: string
  ): { text: string; buttons: Array<{ id: string; label: string }> } {
    const schedules = this.ctx.schedules!;
    const now = schedules.now();
    const withPrefix = (v: { text: string; buttons: Array<{ id: string; label: string }> }) => ({
      text: prefix ? `${prefix}\n\n${v.text}` : v.text,
      buttons: v.buttons,
    });
    if (menu.open) {
      const task = schedules.get(menu.open.id);
      if (task) {
        return withPrefix(
          menu.open.confirm ? buildScheduleDeleteConfirm(reqId, task) : buildScheduleTaskMenu(reqId, task, now)
        );
      }
      prefix = `\`#${menu.open.id}\` no longer exists.${prefix ? ` ${prefix}` : ''}`;
      delete menu.open;
    }
    const list = buildScheduleListMenu(reqId, schedules.tasks(), now);
    menu.ids = list.ids;
    return withPrefix(list);
  }

  private onScheduleClick(ev: ButtonInteraction, click: ScheduleMenuClick): void {
    // Re-check clicker against allowlist (shared channel menu).
    const clicker = ev.conversation;
    const allow = this.ctx.config.access.allowFrom;
    if (allow.length > 0 && !allow.includes(`${clicker.platform}:${clicker.user}`)) {
      console.log(`[access] denied schedule-menu click from ${clicker.platform}:${clicker.user}`);
      return;
    }
    if (!this.ctx.schedules) return;

    if (click.kind === 'open') {
      const settings = this.pendingSettingsMenus.get(click.reqId);
      if (!settings) {
        this.replyToClick(ev, scheduleMenuExpiredText());
        return;
      }
      this.pendingSettingsMenus.delete(click.reqId);
      const menu: PendingScheduleMenu = {
        conversationId: settings.conversationId,
        conversation: settings.conversation,
        ids: [],
        pageSize: settings.pageSize,
        ...(settings.ref ? { ref: settings.ref } : {}),
      };
      this.pendingScheduleMenus.set(click.reqId, menu);
      this.editMenuMessage(menu, ...this.scheduleParts(click.reqId, menu));
      return;
    }

    const menu = this.pendingScheduleMenus.get(click.reqId);
    if (!menu) {
      this.replyToClick(ev, scheduleMenuExpiredText());
      return;
    }
    if (click.kind === 'task') {
      const id = menu.ids[click.index];
      if (id) menu.open = { id, confirm: false };
      this.editMenuMessage(menu, ...this.scheduleParts(click.reqId, menu));
      return;
    }
    this.onScheduleAction(click.reqId, menu, click.action);
  }

  private onScheduleAction(reqId: string, menu: PendingScheduleMenu, action: ScheduleMenuAction): void {
    const schedules = this.ctx.schedules!;
    const open = menu.open;
    let ack: string | undefined;
    switch (action) {
      case 'settings': {
        this.pendingScheduleMenus.delete(reqId);
        const settings: PendingSettingsMenu = {
          conversationId: menu.conversationId,
          conversation: menu.conversation,
          rows: this.ctx.registry.settingRows(),
          pageSize: menu.pageSize,
          ...(menu.ref ? { ref: menu.ref } : {}),
        };
        this.pendingSettingsMenus.set(reqId, settings);
        this.editSettingsMenu(settings, ...this.viewParts(reqId, settings));
        return;
      }
      case 'back':
        if (open?.confirm) open.confirm = false;
        else delete menu.open;
        break;
      case 'delete':
        if (open) open.confirm = true;
        break;
      case 'pause':
      case 'resume':
      case 'confirm-delete': {
        if (!open) break;
        const op = action === 'confirm-delete' ? 'remove' : action;
        try {
          const view = schedules.op(open.id, op, menu.conversationId, false);
          ack = `${op === 'remove' ? '🗑 Deleted' : op === 'pause' ? '⏸ Paused' : '▶ Resumed'} \`#${view.id}\` **${view.name}**.`;
          if (op === 'remove') delete menu.open;
        } catch (e) {
          ack = e instanceof Error ? e.message : String(e);
          open.confirm = false;
        }
        console.log(`[schedule] ${menu.conversationId}: ${op} #${open.id} from the menu`);
        break;
      }
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown schedule action: ${JSON.stringify(_exhaustive)}`);
      }
    }
    this.editMenuMessage(menu, ...this.scheduleParts(reqId, menu, ack));
  }

  private scheduleParts(
    reqId: string,
    menu: PendingScheduleMenu,
    prefix?: string
  ): [string, Array<{ id: string; label: string }>] {
    const view = this.renderScheduleMenu(reqId, menu, prefix);
    return [view.text, view.buttons];
  }
}
