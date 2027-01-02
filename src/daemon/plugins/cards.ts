import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { normalizeLocale, type Locale } from '../../core/i18n/index.js';
import { defaultLocalizedText, isLocalizedText } from '../../core/localized-text.js';
import type { ConversationAddress } from '../../core/conversation.js';
import type { ButtonSpec, PlatformAdapter } from '../../platform/adapter.js';
import { StateFile } from '../../platform/state-file.js';
import {
  PLUGIN_CARD_ICONS,
  type ButtonInteraction,
  type ElicitField,
  type FormValues,
  type PluginCard,
  type PluginCardAction,
  type PluginCardForm,
  type PluginCardIcon,
  type PluginCardRow,
  type PluginCardState,
  type PluginCardTone,
} from '../../types.js';
import type { ConversationStore } from '../conversation-store.js';
import { checkForm, problemText } from '../elicit-form.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEventBus } from './events.js';
import { localizedTextSchema } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const UI_CARDS_CAPABILITY = 'ui.cards' as const;
export const CARDS_EVENT_SOURCE = 'gateway.cards' as const;

export const CARDS_METHODS = {
  post: 'cards.post',
  update: 'cards.update',
  close: 'cards.close',
  get: 'cards.get',
  list: 'cards.list',
} as const;

export const CARD_EVENT_TYPES = {
  action: 'card.action',
  submitted: 'card.submitted',
  cancelled: 'card.cancelled',
} as const;

export const CARD_BUTTON_PREFIX = 'pcd:';

const STORE_VERSION = 1;
export const MAX_CARDS_PER_PLUGIN = 200;
const ACTION_TOKEN_TTL_MS = 5 * 60 * 1_000;
const MAX_ACTION_TOKENS = 256;
const MAX_TITLE_CHARS = 200;
const MAX_SUBTITLE_CHARS = 200;
const MAX_BODY_CHARS = 8_000;
const MAX_BADGE_CHARS = 40;
const MAX_STATUS_CHARS = 300;
const MAX_LABEL_CHARS = 120;
const MAX_VALUE_CHARS = 500;
const MAX_ROWS = 20;
const MAX_ACTIONS = 8;
export const MAX_OPEN_VIEW_PARAMS_BYTES = 4 * 1024;
const MAX_FIELDS = 16;
const MAX_OPTIONS = 50;
const ACTION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIELD_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CARD_KEY_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
// Rejects script tags, javascript: URIs, and inline HTML event handlers at the RPC boundary.
const SCRIPT_INJECTION_RE = /<\s*\/?\s*script\b|javascript\s*:|\bon[a-z]+\s*=/i;

function safeString(max: number, min = 0) {
  return z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !SCRIPT_INJECTION_RE.test(value), {
      message: 'script tags, javascript: URIs, and inline event handlers are not allowed',
    });
}

function safeLocalizedText(max: number) {
  return localizedTextSchema({ min: 1, max }).refine(
    (value) => !(typeof value === 'string' ? [value] : Object.values(value)).some((text) => SCRIPT_INJECTION_RE.test(text)),
    { message: 'script tags, javascript: URIs, and inline event handlers are not allowed' },
  );
}

const CardRowSchema = z
  .object({
    label: safeString(MAX_LABEL_CHARS, 1),
    value: safeString(MAX_VALUE_CHARS, 0),
  })
  .strict();

const CardOpenViewSchema = z
  .object({
    view: z.string().min(1).max(64),
    params: z
      .record(z.string(), z.unknown())
      .refine((value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_OPEN_VIEW_PARAMS_BYTES, {
        message: `openView params must be at most ${MAX_OPEN_VIEW_PARAMS_BYTES} bytes of JSON`,
      })
      .optional(),
    key: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const CardActionSchema = z
  .object({
    id: z.string().regex(ACTION_ID_RE, 'action id must match ^[a-z0-9][a-z0-9._-]{0,63}$'),
    label: safeLocalizedText(MAX_LABEL_CHARS),
    style: z.enum(['primary', 'secondary', 'danger']).optional(),
    disabled: z.boolean().optional(),
    openView: CardOpenViewSchema.optional(),
  })
  .strict();

const CardOptionSchema = z
  .object({
    label: safeString(MAX_LABEL_CHARS, 1),
    value: safeString(MAX_VALUE_CHARS, 0),
    description: safeString(MAX_SUBTITLE_CHARS, 1).optional(),
  })
  .strict();

const CardFieldBase = {
  key: z.string().regex(FIELD_KEY_RE, 'field key must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'),
  label: safeString(MAX_LABEL_CHARS, 1),
  description: safeString(MAX_SUBTITLE_CHARS, 1).optional(),
  required: z.boolean().default(false),
};

const CardFieldSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...CardFieldBase,
      kind: z.literal('text'),
      default: safeString(MAX_VALUE_CHARS, 0).optional(),
      minLength: z.number().int().min(0).max(MAX_VALUE_CHARS).optional(),
      maxLength: z.number().int().min(1).max(MAX_VALUE_CHARS).optional(),
      secret: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...CardFieldBase,
      kind: z.literal('number'),
      integer: z.boolean().default(false),
      default: z.number().finite().optional(),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
    })
    .strict(),
  z
    .object({
      ...CardFieldBase,
      kind: z.literal('boolean'),
      default: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...CardFieldBase,
      kind: z.literal('choice'),
      options: z.array(CardOptionSchema).min(1).max(MAX_OPTIONS),
      default: safeString(MAX_VALUE_CHARS, 0).optional(),
    })
    .strict(),
]);

const CardFormSchema = z
  .object({
    fields: z.array(CardFieldSchema).min(1).max(MAX_FIELDS),
    submitLabel: safeString(MAX_LABEL_CHARS, 1).optional(),
    cancelLabel: safeString(MAX_LABEL_CHARS, 1).optional(),
  })
  .strict()
  .refine((form) => new Set(form.fields.map((f) => f.key)).size === form.fields.length, {
    message: 'form field keys must be unique',
  });

const FormValuesSchema = z.record(z.string().max(128), z.union([safeString(MAX_VALUE_CHARS, 0), z.number().finite(), z.boolean()]));

const ActionsListSchema = z
  .array(CardActionSchema)
  .max(MAX_ACTIONS)
  .refine((actions) => new Set(actions.map((a) => a.id)).size === actions.length, {
    message: 'action ids must be unique',
  });

const CardPostParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256),
    cardKey: z.string().regex(CARD_KEY_RE).optional(),
    title: safeLocalizedText(MAX_TITLE_CHARS),
    subtitle: safeString(MAX_SUBTITLE_CHARS, 1).optional(),
    body: safeString(MAX_BODY_CHARS, 0).optional(),
    icon: z.enum(PLUGIN_CARD_ICONS).optional(),
    tone: z.enum(['neutral', 'info', 'warning', 'danger', 'success']).optional(),
    badge: safeString(MAX_BADGE_CHARS, 1).optional(),
    rows: z.array(CardRowSchema).max(MAX_ROWS).optional(),
    actions: ActionsListSchema.optional(),
    form: CardFormSchema.optional(),
    statusText: safeLocalizedText(MAX_STATUS_CHARS).optional(),
    persistent: z.boolean().optional(),
    closeOnAction: z.boolean().optional(),
  })
  .strict();

const CardUpdateParamsSchema = z
  .object({
    cardId: z.string().min(1).max(128),
    title: safeLocalizedText(MAX_TITLE_CHARS).optional(),
    subtitle: safeString(MAX_SUBTITLE_CHARS, 1).nullable().optional(),
    body: safeString(MAX_BODY_CHARS, 0).nullable().optional(),
    icon: z.enum(PLUGIN_CARD_ICONS).nullable().optional(),
    tone: z.enum(['neutral', 'info', 'warning', 'danger', 'success']).optional(),
    badge: safeString(MAX_BADGE_CHARS, 1).nullable().optional(),
    rows: z.array(CardRowSchema).max(MAX_ROWS).nullable().optional(),
    actions: ActionsListSchema.nullable().optional(),
    form: CardFormSchema.nullable().optional(),
    problem: safeString(MAX_STATUS_CHARS, 1).nullable().optional(),
    submitted: FormValuesSchema.nullable().optional(),
    statusText: safeLocalizedText(MAX_STATUS_CHARS).nullable().optional(),
    state: z.enum(['open', 'resolved', 'dismissed', 'expired']).optional(),
    closeOnAction: z.boolean().optional(),
  })
  .strict();

const CardCloseParamsSchema = z
  .object({
    cardId: z.string().min(1).max(128),
    state: z.enum(['resolved', 'dismissed', 'expired']).optional(),
    statusText: safeLocalizedText(MAX_STATUS_CHARS).optional(),
    badge: safeString(MAX_BADGE_CHARS, 1).optional(),
    submitted: FormValuesSchema.optional(),
  })
  .strict();

const CardGetParamsSchema = z.object({ cardId: z.string().min(1).max(128) }).strict();

const CardListParamsSchema = z
  .object({
    topicId: z.string().min(1).max(256).optional(),
    state: z.enum(['open', 'resolved', 'dismissed', 'expired', 'unavailable']).optional(),
  })
  .strict();

export type CardPostParams = z.infer<typeof CardPostParamsSchema>;
export type CardUpdateParams = z.infer<typeof CardUpdateParamsSchema>;
export type CardCloseParams = z.infer<typeof CardCloseParamsSchema>;
export type CardListParams = z.infer<typeof CardListParamsSchema>;

export interface StoredPluginCard {
  readonly cardId: string;
  readonly pluginId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly platform: string;
  readonly channel: string;
  readonly thread?: string;
  readonly messageId: string;
  readonly card: PluginCard;
  readonly persistent: boolean;
  readonly closeOnAction: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PluginCardSummary {
  readonly cardId: string;
  readonly pluginId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly messageId: string;
  readonly title: string;
  readonly state: PluginCardState;
  readonly version: number;
  readonly persistent: boolean;
  readonly closeOnAction: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PluginCardManagerOptions {
  readonly stateFile: string;
  readonly store: ConversationStore;
  readonly platforms: ReadonlyMap<string, PlatformAdapter>;
  readonly eventBus: PluginEventBus;
  readonly isPluginEnabled?: (pluginId: string) => boolean;
  readonly isPluginReady?: (pluginId: string) => boolean;
  readonly pluginDisplayName?: (pluginId: string) => string | undefined;
  /** Whether an agent in this conversation has called the plugin: it may then post there, as with `ui.set-entries`. */
  readonly hasCalledPlugin?: (pluginId: string, conversation: string) => boolean;
  readonly declaresView?: (pluginId: string, viewId: string) => boolean;
  readonly isUserAllowed?: (platform: string, userId: string) => boolean;
  readonly clock?: { readonly now: () => number };
  readonly onLog?: (message: string) => void;
}

interface PersistedCardStore {
  readonly version: number;
  readonly cards: StoredPluginCard[];
}

function deny(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, data);
}

function notFound(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message, { reason: 'not_found', ...data });
}

function unavailable(message: string, data?: Record<string, unknown>): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE, message, data);
}

export function cardActionButtonId(cardId: string, actionId: string): string {
  return `${CARD_BUTTON_PREFIX}${cardId}:btn:${actionId}`;
}

export function cardSubmitButtonId(cardId: string): string {
  return `${CARD_BUTTON_PREFIX}${cardId}:submit`;
}

export function cardCancelButtonId(cardId: string): string {
  return `${CARD_BUTTON_PREFIX}${cardId}:cancel`;
}

type ParsedCardButton =
  | { readonly kind: 'btn'; readonly cardId: string; readonly actionId: string }
  | { readonly kind: 'submit'; readonly cardId: string }
  | { readonly kind: 'cancel'; readonly cardId: string };

export function parseCardButtonId(buttonId: string): ParsedCardButton | null {
  if (!buttonId.startsWith(CARD_BUTTON_PREFIX)) return null;
  const rest = buttonId.slice(CARD_BUTTON_PREFIX.length);
  const firstColon = rest.indexOf(':');
  if (firstColon <= 0) return null;
  const cardId = rest.slice(0, firstColon);
  const tail = rest.slice(firstColon + 1);
  if (tail === 'submit') return { kind: 'submit', cardId };
  if (tail === 'cancel') return { kind: 'cancel', cardId };
  if (tail.startsWith('btn:')) {
    const actionId = tail.slice(4);
    if (actionId.length > 0) return { kind: 'btn', cardId, actionId };
  }
  return null;
}

function buildButtonsForCard(card: PluginCard): ButtonSpec[] {
  if (card.state !== 'open') return [];
  const out: ButtonSpec[] = [];
  if (card.form) {
    out.push({
      id: cardSubmitButtonId(card.cardId),
      label: card.form.submitLabel ?? 'Submit',
      style: 'primary',
    });
    out.push({
      id: cardCancelButtonId(card.cardId),
      label: card.form.cancelLabel ?? 'Cancel',
      style: 'secondary',
    });
  }
  for (const action of card.actions ?? []) {
    if (action.disabled || action.openView) continue;
    out.push({
      id: cardActionButtonId(card.cardId, action.id),
      label: defaultLocalizedText(action.label),
      ...(action.style ? { style: action.style } : {}),
    });
  }
  return out;
}

function webOnlyActions(card: PluginCard): string[] {
  if (card.state !== 'open') return [];
  const labels = (card.actions ?? []).filter((a) => a.openView && !a.disabled).map((a) => defaultLocalizedText(a.label));
  return labels.length > 0 ? ['', `Open this topic in the web UI for: ${labels.join(', ')}`] : [];
}

function formatFallbackText(card: PluginCard, platformType: string): string {
  const lines: string[] = [];
  const prefix = card.pluginName ? `[${card.pluginName}] ` : `[${card.pluginId}] `;
  lines.push(`${prefix}**${defaultLocalizedText(card.title)}**${card.badge ? ` (${card.badge})` : ''}`);
  if (card.subtitle) lines.push(card.subtitle);
  if (card.body) lines.push('', card.body);
  if (card.rows?.length) {
    lines.push('');
    for (const row of card.rows) lines.push(`- ${row.label}: ${row.value}`);
  }
  if (card.form?.submitted) {
    lines.push('');
    for (const field of card.form.fields) {
      const val = card.form.submitted[field.key];
      if (val !== undefined) lines.push(`- ${field.label}: ${String(val)}`);
    }
  }
  if (card.form?.problem) lines.push('', `! ${card.form.problem}`);
  if (card.statusText) lines.push('', defaultLocalizedText(card.statusText));
  if (platformType !== 'webui') lines.push(...webOnlyActions(card));
  return lines.join('\n');
}

function toSummary(rec: StoredPluginCard): PluginCardSummary {
  return {
    cardId: rec.cardId,
    pluginId: rec.pluginId,
    ...(rec.cardKey ? { cardKey: rec.cardKey } : {}),
    topicId: rec.topicId,
    messageId: rec.messageId,
    title: defaultLocalizedText(rec.card.title),
    state: rec.card.state,
    version: rec.card.version,
    persistent: rec.persistent,
    closeOnAction: rec.closeOnAction,
    createdAt: new Date(rec.createdAt).toISOString(),
    updatedAt: new Date(rec.updatedAt).toISOString(),
  };
}

function toElicitFields(fields: NonNullable<CardPostParams['form']>['fields']): ElicitField[] {
  return fields.map((f): ElicitField => {
    const base = {
      key: f.key,
      label: f.label,
      ...(f.description !== undefined ? { description: f.description } : {}),
      required: f.required,
    };
    switch (f.kind) {
      case 'text':
        return {
          ...base,
          kind: 'text',
          ...(f.default !== undefined ? { default: f.default } : {}),
          ...(f.minLength !== undefined ? { minLength: f.minLength } : {}),
          ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
          ...(f.secret ? { secret: true } : {}),
        };
      case 'number':
        return {
          ...base,
          kind: 'number',
          integer: f.integer,
          ...(f.default !== undefined ? { default: f.default } : {}),
          ...(f.min !== undefined ? { min: f.min } : {}),
          ...(f.max !== undefined ? { max: f.max } : {}),
        };
      case 'boolean':
        return {
          ...base,
          kind: 'boolean',
          ...(f.default !== undefined ? { default: f.default } : {}),
        };
      case 'choice':
        return {
          ...base,
          kind: 'choice',
          options: f.options.map((o) => ({
            label: o.label,
            value: o.value,
            ...(o.description !== undefined ? { description: o.description } : {}),
          })),
          ...(f.default !== undefined ? { default: f.default } : {}),
        };
      default: {
        const _exhaustive: never = f;
        return _exhaustive;
      }
    }
  });
}

function buildCardForm(input: NonNullable<CardPostParams['form']>): PluginCardForm {
  return {
    fields: toElicitFields(input.fields),
    ...(input.submitLabel ? { submitLabel: input.submitLabel } : {}),
    ...(input.cancelLabel ? { cancelLabel: input.cancelLabel } : {}),
  };
}

function mapActions(actions: readonly PluginCardAction[] | undefined): PluginCardAction[] | undefined {
  if (!actions?.length) return undefined;
  return actions.map((a) => ({
    id: a.id,
    label: a.label,
    ...(a.style ? { style: a.style } : {}),
    ...(a.disabled ? { disabled: true } : {}),
    ...(a.openView ? { openView: a.openView } : {}),
  }));
}

function mapRows(rows: readonly PluginCardRow[] | undefined): PluginCardRow[] | undefined {
  if (!rows?.length) return undefined;
  return rows.map((r) => ({ label: r.label, value: r.value }));
}

function applyOptionalPatch<T>(
  current: T | undefined,
  patch: T | null | undefined
): T | undefined {
  if (patch === undefined) return current;
  return patch === null ? undefined : patch;
}

function buildUpsertParams(cardId: string, params: CardPostParams): CardUpdateParams {
  return {
    cardId,
    title: params.title,
    subtitle: params.subtitle ?? null,
    body: params.body ?? null,
    icon: params.icon ?? null,
    ...(params.tone ? { tone: params.tone } : {}),
    badge: params.badge ?? null,
    rows: params.rows ?? null,
    actions: params.actions ?? null,
    form: params.form ?? null,
    statusText: params.statusText ?? null,
    ...(params.closeOnAction !== undefined ? { closeOnAction: params.closeOnAction } : {}),
  };
}

function buildNewCard(cardId: string, pluginId: string, pluginName: string | undefined, params: CardPostParams): PluginCard {
  const card: PluginCard = { cardId, pluginId, title: params.title, state: 'open', version: 1 };
  if (pluginName) card.pluginName = pluginName;
  if (params.subtitle !== undefined) card.subtitle = params.subtitle;
  if (params.body !== undefined) card.body = params.body;
  if (params.icon !== undefined) card.icon = params.icon as PluginCardIcon;
  if (params.tone !== undefined) card.tone = params.tone as PluginCardTone;
  if (params.badge !== undefined) card.badge = params.badge;
  if (params.rows?.length) card.rows = mapRows(params.rows);
  if (params.actions?.length) card.actions = mapActions(params.actions);
  if (params.form) card.form = buildCardForm(params.form);
  if (params.statusText !== undefined) card.statusText = params.statusText;
  return card;
}

function mergeCardForm(prevForm: PluginCardForm | undefined, params: CardUpdateParams): PluginCardForm | undefined {
  const base = params.form === undefined ? prevForm : params.form === null ? undefined : buildCardForm(params.form);
  if (!base) return undefined;
  const problem = applyOptionalPatch(base.problem, params.problem);
  const submitted = applyOptionalPatch(base.submitted, params.submitted);
  return {
    ...base,
    ...(problem !== undefined ? { problem } : {}),
    ...(submitted !== undefined ? { submitted } : {}),
  };
}

function mergeCardUpdate(prev: PluginCard, params: CardUpdateParams): PluginCard {
  const next: PluginCard = {
    cardId: prev.cardId,
    pluginId: prev.pluginId,
    title: params.title ?? prev.title,
    state: params.state ?? prev.state,
    version: prev.version + 1,
  };
  if (prev.pluginName) next.pluginName = prev.pluginName;
  const subtitle = applyOptionalPatch(prev.subtitle, params.subtitle);
  const body = applyOptionalPatch(prev.body, params.body);
  const icon = applyOptionalPatch(prev.icon, params.icon);
  const badge = applyOptionalPatch(prev.badge, params.badge);
  const rows = applyOptionalPatch(prev.rows, params.rows ? mapRows(params.rows) : params.rows);
  const actions = applyOptionalPatch(prev.actions, params.actions ? mapActions(params.actions) : params.actions);
  const statusText = applyOptionalPatch(prev.statusText, params.statusText);
  const tone = params.tone ?? prev.tone;
  const form = mergeCardForm(prev.form, params);
  if (subtitle !== undefined) next.subtitle = subtitle;
  if (body !== undefined) next.body = body;
  if (icon !== undefined) next.icon = icon;
  if (tone !== undefined) next.tone = tone;
  if (badge !== undefined) next.badge = badge;
  if (rows?.length) next.rows = rows;
  if (actions?.length) next.actions = actions;
  if (form) next.form = form;
  if (statusText !== undefined) next.statusText = statusText;
  return next;
}

export interface CardActionTokenContext {
  readonly cardId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly actionId: string;
  readonly actor: { readonly platform: string; readonly userId: string };
  readonly clickedAt: number;
}

export class PluginCardManager {
  private readonly records = new Map<string, StoredPluginCard>();
  private readonly actionTokens = new Map<
    string,
    { readonly pluginId: string; readonly context: CardActionTokenContext; readonly expiresAt: number }
  >();
  private readonly now: () => number;
  private readonly stateFile: StateFile;

  constructor(private readonly deps: PluginCardManagerOptions) {
    this.now = deps.clock ? () => deps.clock!.now() : () => Date.now();
    this.stateFile = new StateFile(deps.stateFile, {
      tag: 'plugin-cards',
      unsaved: 'plugin card changes will not be saved',
      lost: 'Plugin cards started empty.',
      ...(deps.onLog ? { log: deps.onLog } : {}),
    });
    this.load();
    this.registerEventSource();
  }

  private registerEventSource(): void {
    this.deps.eventBus.ensureSource({
      name: CARDS_EVENT_SOURCE,
      canReceive: (pluginId, event) => {
        const rec = this.records.get(event.object);
        return rec !== undefined && rec.pluginId === pluginId;
      },
      snapshot: (object, ctx) => {
        const rec = this.records.get(object);
        if (!rec || (ctx?.pluginId && rec.pluginId !== ctx.pluginId)) {
          deny('card is not owned by this plugin', { reason: 'not_card_owner' });
        }
        return { card: toSummary(rec), state: rec.card.state, version: rec.card.version };
      },
    });
  }

  private load(): void {
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.save());
      return;
    }
    const parsed = res.data as Partial<PersistedCardStore>;
    if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.cards)) {
      this.stateFile.recover('it is not a version-1 plugin cards file', () => this.save());
      return;
    }
    for (const item of parsed.cards) {
      if (
        item &&
        typeof item.cardId === 'string' &&
        typeof item.pluginId === 'string' &&
        typeof item.topicId === 'string' &&
        typeof item.platform === 'string' &&
        typeof item.channel === 'string' &&
        typeof item.messageId === 'string' &&
        item.card &&
        isLocalizedText(item.card.title)
      ) {
        this.records.set(item.cardId, item);
      }
    }
  }

  private save(): void {
    const payload: PersistedCardStore = {
      version: STORE_VERSION,
      cards: [...this.records.values()],
    };
    try {
      this.stateFile.write(JSON.stringify(payload, null, 2));
    } catch (err) {
      const line = `[plugin-cards] failed to save ${this.deps.stateFile}: ${err instanceof Error ? err.message : String(err)}`;
      if (this.deps.onLog) this.deps.onLog(line);
      else console.warn(line);
    }
  }

  private requireCardTopic(pluginId: string, topicId: string): { platform: string; address: ConversationAddress } {
    const rec = this.deps.store.recordOf(topicId);
    const allowed = rec?.managed?.pluginId === pluginId || this.deps.hasCalledPlugin?.(pluginId, topicId) === true;
    if (!rec || !allowed) {
      deny('topic is not owned by this plugin, and no agent in it has called the plugin', { reason: 'not_topic_owner' });
    }
    if (!rec.lane) {
      unavailable('topic has no platform address', { reason: 'missing_topic_lane' });
    }
    const address: ConversationAddress = rec.lane.thread
      ? { channel: rec.lane.channel, thread: rec.lane.thread }
      : { channel: rec.lane.channel };
    return { platform: rec.lane.platform, address };
  }

  private requireDeclaredViews(pluginId: string, actions: readonly PluginCardAction[] | null | undefined): void {
    for (const { id, openView } of actions ?? []) {
      if (openView && this.deps.declaresView?.(pluginId, openView.view) !== true) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `action "${id}" opens view "${openView.view}", which the plugin does not declare in contributes.views`,
          { reason: 'unknown_view' }
        );
      }
    }
  }

  private requireOwnedCard(pluginId: string, cardId: string): StoredPluginCard {
    const rec = this.records.get(cardId);
    if (!rec) notFound(`card "${cardId}" not found`, { reason: 'card_not_found' });
    if (rec.pluginId !== pluginId) deny('card is not owned by this plugin', { reason: 'not_card_owner' });
    return rec;
  }

  private addressOf(rec: StoredPluginCard): ConversationAddress {
    return rec.thread ? { channel: rec.channel, thread: rec.thread } : { channel: rec.channel };
  }

  /** Whether the person can still answer it: open, with something on it to press, in a topic that is still there. */
  private waits(rec: StoredPluginCard): boolean {
    return buildButtonsForCard(rec.card).length > 0 && this.deps.store.recordOf(rec.topicId) !== undefined;
  }

  /**
   * How many of this plugin's cards have to be forgotten for one more to fit, and which may be: none that waits for the
   * person, and those untouched the longest first. What is forgotten stays in its topic as it is; it can only no longer be changed.
   */
  private roomFor(pluginId: string): { over: number; spare: StoredPluginCard[] } {
    const mine = [...this.records.values()].filter((rec) => rec.pluginId === pluginId);
    const spare = mine.filter((rec) => !this.waits(rec)).sort((a, b) => a.updatedAt - b.updatedAt);
    return { over: Math.max(0, mine.length + 1 - MAX_CARDS_PER_PLUGIN), spare };
  }

  private findOpenByKey(pluginId: string, topicId: string, cardKey: string): StoredPluginCard | undefined {
    for (const rec of this.records.values()) {
      if (rec.pluginId === pluginId && rec.topicId === topicId && rec.cardKey === cardKey && rec.card.state === 'open') {
        return rec;
      }
    }
    return undefined;
  }

  private async renderUpdate(rec: StoredPluginCard): Promise<void> {
    const adapter = this.deps.platforms.get(rec.platform);
    if (!adapter || !adapter.capabilities.editButtons) return;
    const buttons = buildButtonsForCard(rec.card);
    const text = formatFallbackText(rec.card, adapter.platformType);
    await adapter.editButtons(
      { address: this.addressOf(rec), messageId: rec.messageId },
      text,
      buttons,
      undefined,
      { pluginCard: rec.card, acceptsText: false }
    );
  }

  async postCard(pluginId: string, params: CardPostParams): Promise<{ card: PluginCardSummary }> {
    const { platform, address } = this.requireCardTopic(pluginId, params.topicId);
    this.requireDeclaredViews(pluginId, params.actions);
    const adapter = this.deps.platforms.get(platform);
    if (!adapter) {
      unavailable(`platform "${platform}" is not available`, { reason: 'platform_unavailable' });
    }

    if (params.cardKey) {
      const existing = this.findOpenByKey(pluginId, params.topicId, params.cardKey);
      if (existing) {
        return this.updateCard(pluginId, buildUpsertParams(existing.cardId, params));
      }
    }

    const room = this.roomFor(pluginId);
    if (room.over > 0 && room.spare.length === 0) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.RATE_LIMITED,
        `plugin card limit reached: all ${MAX_CARDS_PER_PLUGIN} cards still wait for the person; close those that no longer matter`,
        { reason: 'card_limit_reached', limit: MAX_CARDS_PER_PLUGIN }
      );
    }

    const cardId = `crd_${randomBytes(8).toString('hex')}`;
    const now = this.now();
    const card = buildNewCard(cardId, pluginId, this.deps.pluginDisplayName?.(pluginId), params);

    const buttons = buildButtonsForCard(card);
    const fallback = formatFallbackText(card, adapter.platformType);
    const sent = await adapter.sendButtons(address, fallback, buttons, undefined, {
      pluginCard: card,
      acceptsText: false,
    });

    const record: StoredPluginCard = {
      cardId,
      pluginId,
      ...(params.cardKey ? { cardKey: params.cardKey } : {}),
      topicId: params.topicId,
      platform,
      channel: address.channel,
      ...(address.thread ? { thread: address.thread } : {}),
      messageId: sent.messageId,
      card,
      persistent: params.persistent ?? true,
      closeOnAction: params.closeOnAction ?? false,
      createdAt: now,
      updatedAt: now,
    };
    // Only now that it is up: a card that could not be posted costs none.
    const { over, spare } = this.roomFor(pluginId);
    for (const old of spare.slice(0, over)) {
      this.records.delete(old.cardId);
      this.deps.onLog?.(`[plugin-cards] ${pluginId}: forgot card ${old.cardId} (${old.card.state}) to make room; it stays in its topic and can no longer be changed`);
    }
    this.records.set(cardId, record);
    this.save();
    return { card: toSummary(record) };
  }

  async updateCard(pluginId: string, params: CardUpdateParams): Promise<{ card: PluginCardSummary }> {
    const existing = this.requireOwnedCard(pluginId, params.cardId);
    this.requireDeclaredViews(pluginId, params.actions);
    const nextCard = mergeCardUpdate(existing.card, params);
    const updated: StoredPluginCard = {
      ...existing,
      card: nextCard,
      closeOnAction: params.closeOnAction ?? existing.closeOnAction,
      updatedAt: this.now(),
    };
    this.records.set(updated.cardId, updated);
    this.save();
    await this.renderUpdate(updated).catch((err) => {
      this.deps.onLog?.(`[plugin-cards] failed to edit card ${updated.cardId}: ${err instanceof Error ? err.message : String(err)}`);
    });
    return { card: toSummary(updated) };
  }

  async closeCard(pluginId: string, params: CardCloseParams): Promise<{ card: PluginCardSummary }> {
    return this.updateCard(pluginId, {
      cardId: params.cardId,
      state: params.state ?? 'dismissed',
      ...(params.statusText !== undefined ? { statusText: params.statusText } : {}),
      ...(params.badge !== undefined ? { badge: params.badge } : {}),
      ...(params.submitted !== undefined ? { submitted: params.submitted } : {}),
      problem: null,
    });
  }

  getCard(pluginId: string, cardId: string): { card: PluginCardSummary; data: PluginCard } {
    const rec = this.requireOwnedCard(pluginId, cardId);
    return { card: toSummary(rec), data: rec.card };
  }

  listCards(pluginId: string, params: CardListParams): { cards: PluginCardSummary[] } {
    const items: PluginCardSummary[] = [];
    for (const rec of this.records.values()) {
      if (rec.pluginId !== pluginId) continue;
      if (params.topicId && rec.topicId !== params.topicId) continue;
      if (params.state && rec.card.state !== params.state) continue;
      items.push(toSummary(rec));
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { cards: items };
  }

  /**
   * Re-attach live buttons onto persisted open cards after a gateway restart,
   * and retire cards whose plugin is no longer enabled.
   */
  async restore(): Promise<void> {
    let changed = false;
    for (const rec of [...this.records.values()]) {
      if (rec.card.state !== 'open') continue;
      const enabled = this.deps.isPluginEnabled ? this.deps.isPluginEnabled(rec.pluginId) : true;
      if (!enabled || !rec.persistent) {
        const retired: StoredPluginCard = {
          ...rec,
          card: {
            ...rec.card,
            state: enabled ? 'expired' : 'unavailable',
            version: rec.card.version + 1,
          },
          updatedAt: this.now(),
        };
        this.records.set(rec.cardId, retired);
        changed = true;
        await this.renderUpdate(retired).catch(() => {});
        continue;
      }
      await this.renderUpdate(rec).catch(() => {});
    }
    if (changed) this.save();
  }

  /** Retire all open cards belonging to a plugin that was disabled or unloaded. */
  async onPluginDisabled(pluginId: string): Promise<void> {
    let changed = false;
    for (const rec of [...this.records.values()]) {
      if (rec.pluginId !== pluginId || rec.card.state !== 'open') continue;
      const retired: StoredPluginCard = {
        ...rec,
        card: {
          ...rec.card,
          state: 'unavailable',
          version: rec.card.version + 1,
        },
        updatedAt: this.now(),
      };
      this.records.set(rec.cardId, retired);
      changed = true;
      await this.renderUpdate(retired).catch(() => {});
    }
    if (changed) this.save();
  }

  onButton(ev: ButtonInteraction): boolean {
    const parsed = parseCardButtonId(ev.buttonId);
    if (!parsed) return false;

    if (this.deps.isUserAllowed && !this.deps.isUserAllowed(ev.conversation.platform, ev.conversation.user)) {
      return true;
    }

    const rec = this.records.get(parsed.cardId);
    if (!rec) return true;
    if (ev.messageId && ev.messageId !== rec.messageId) return true;
    if (rec.card.state !== 'open') {
      void this.renderUpdate(rec).catch(() => {});
      return true;
    }
    if (this.deps.isPluginEnabled && !this.deps.isPluginEnabled(rec.pluginId)) {
      const retired: StoredPluginCard = {
        ...rec,
        card: { ...rec.card, state: 'unavailable', version: rec.card.version + 1 },
        updatedAt: this.now(),
      };
      this.records.set(rec.cardId, retired);
      this.save();
      void this.renderUpdate(retired).catch(() => {});
      return true;
    }
    if (this.deps.isPluginReady && !this.deps.isPluginReady(rec.pluginId)) {
      const locale: Locale = normalizeLocale(ev.locale) ?? 'en';
      const statusText =
        locale === 'zh-CN' ? '插件当前未运行，请稍后重试。' : 'Plugin is not running right now. Please try again shortly.';
      const noticed: StoredPluginCard = {
        ...rec,
        card: { ...rec.card, statusText, version: rec.card.version + 1 },
        updatedAt: this.now(),
      };
      this.records.set(rec.cardId, noticed);
      void this.renderUpdate(noticed).catch(() => {});
      return true;
    }

    if (parsed.kind === 'btn') {
      this.handleActionClick(rec, parsed.actionId, ev);
      return true;
    }
    if (parsed.kind === 'submit') {
      this.handleFormSubmit(rec, ev);
      return true;
    }
    this.handleFormCancel(rec, ev);
    return true;
  }

  private handleActionClick(rec: StoredPluginCard, actionId: string, ev: ButtonInteraction): void {
    const action = rec.card.actions?.find((a) => a.id === actionId && !a.disabled && !a.openView);
    if (!action) return;

    const now = this.now();
    if (rec.closeOnAction) {
      const settled: StoredPluginCard = {
        ...rec,
        card: { ...rec.card, state: 'resolved', version: rec.card.version + 1 },
        updatedAt: now,
      };
      this.records.set(rec.cardId, settled);
      this.save();
      void this.renderUpdate(settled).catch(() => {});
    }

    const actor = { platform: ev.conversation.platform, userId: ev.conversation.user };
    const actionToken = this.mintActionToken(rec.pluginId, {
      cardId: rec.cardId,
      ...(rec.cardKey ? { cardKey: rec.cardKey } : {}),
      topicId: rec.topicId,
      actionId: action.id,
      actor,
      clickedAt: now,
    });

    this.deps.eventBus.publish({
      source: CARDS_EVENT_SOURCE,
      object: rec.cardId,
      type: CARD_EVENT_TYPES.action,
      data: {
        cardId: rec.cardId,
        ...(rec.cardKey ? { cardKey: rec.cardKey } : {}),
        topicId: rec.topicId,
        messageId: rec.messageId,
        actionId: action.id,
        actionLabel: defaultLocalizedText(action.label),
        actor,
        clickedAt: new Date(now).toISOString(),
        actionToken,
      },
    });
  }

  consumeActionToken(pluginId: string, token: string): CardActionTokenContext | undefined {
    const entry = this.actionTokens.get(token);
    if (!entry) return undefined;
    this.actionTokens.delete(token);
    if (entry.pluginId !== pluginId) return undefined;
    if (entry.expiresAt <= this.now()) return undefined;
    return entry.context;
  }

  private mintActionToken(pluginId: string, context: CardActionTokenContext): string {
    const now = this.now();
    for (const [k, v] of this.actionTokens) {
      if (v.expiresAt <= now) this.actionTokens.delete(k);
    }
    while (this.actionTokens.size >= MAX_ACTION_TOKENS) {
      const oldest = this.actionTokens.keys().next().value;
      if (oldest === undefined) break;
      this.actionTokens.delete(oldest);
    }
    const token = `cat_${randomBytes(18).toString('base64url')}`;
    this.actionTokens.set(token, { pluginId, context, expiresAt: now + ACTION_TOKEN_TTL_MS });
    return token;
  }

  private handleFormSubmit(rec: StoredPluginCard, ev: ButtonInteraction): void {
    const form = rec.card.form;
    if (!form) return;
    const rawValues: FormValues = ev.form ?? {};
    const checked = checkForm(form.fields, rawValues);
    const now = this.now();

    if ('problem' in checked) {
      const locale: Locale = normalizeLocale(ev.locale) ?? 'en';
      const problem = problemText(locale, checked.problem);
      const next: StoredPluginCard = {
        ...rec,
        card: {
          ...rec.card,
          form: { ...form, problem },
          version: rec.card.version + 1,
        },
        updatedAt: now,
      };
      this.records.set(rec.cardId, next);
      this.save();
      void this.renderUpdate(next).catch(() => {});
      return;
    }

    const { problem: _cleared, ...restForm } = form;
    const nextState: PluginCardState = rec.closeOnAction ? 'resolved' : rec.card.state;
    const next: StoredPluginCard = {
      ...rec,
      card: {
        ...rec.card,
        form: { ...restForm, submitted: checked.values },
        state: nextState,
        version: rec.card.version + 1,
      },
      updatedAt: now,
    };
    this.records.set(rec.cardId, next);
    this.save();
    void this.renderUpdate(next).catch(() => {});

    this.deps.eventBus.publish({
      source: CARDS_EVENT_SOURCE,
      object: rec.cardId,
      type: CARD_EVENT_TYPES.submitted,
      data: {
        cardId: rec.cardId,
        ...(rec.cardKey ? { cardKey: rec.cardKey } : {}),
        topicId: rec.topicId,
        messageId: rec.messageId,
        values: checked.values,
        actor: { platform: ev.conversation.platform, userId: ev.conversation.user },
        submittedAt: new Date(now).toISOString(),
      },
    });
  }

  private handleFormCancel(rec: StoredPluginCard, ev: ButtonInteraction): void {
    if (!rec.card.form) return;
    const now = this.now();
    if (rec.closeOnAction) {
      const { problem: _cleared, ...restForm } = rec.card.form;
      const settled: StoredPluginCard = {
        ...rec,
        card: {
          ...rec.card,
          form: restForm,
          state: 'dismissed',
          version: rec.card.version + 1,
        },
        updatedAt: now,
      };
      this.records.set(rec.cardId, settled);
      this.save();
      void this.renderUpdate(settled).catch(() => {});
    }

    this.deps.eventBus.publish({
      source: CARDS_EVENT_SOURCE,
      object: rec.cardId,
      type: CARD_EVENT_TYPES.cancelled,
      data: {
        cardId: rec.cardId,
        ...(rec.cardKey ? { cardKey: rec.cardKey } : {}),
        topicId: rec.topicId,
        messageId: rec.messageId,
        actor: { platform: ev.conversation.platform, userId: ev.conversation.user },
        cancelledAt: new Date(now).toISOString(),
      },
    });
  }
}

export function createUiCardsCapability(manager: PluginCardManager): PluginCapabilitySpec {
  return {
    name: UI_CARDS_CAPABILITY,
    methods: {
      [CARDS_METHODS.post]: defineCapabilityMethod({
        paramsSchema: CardPostParamsSchema,
        sideEffect: true,
        handler: (params, context) => manager.postCard(context.pluginId, params),
      }),
      [CARDS_METHODS.update]: defineCapabilityMethod({
        paramsSchema: CardUpdateParamsSchema,
        sideEffect: true,
        handler: (params, context) => manager.updateCard(context.pluginId, params),
      }),
      [CARDS_METHODS.close]: defineCapabilityMethod({
        paramsSchema: CardCloseParamsSchema,
        sideEffect: true,
        handler: (params, context) => manager.closeCard(context.pluginId, params),
      }),
      [CARDS_METHODS.get]: defineCapabilityMethod({
        paramsSchema: CardGetParamsSchema,
        handler: (params, context) => manager.getCard(context.pluginId, params.cardId),
      }),
      [CARDS_METHODS.list]: defineCapabilityMethod({
        paramsSchema: CardListParamsSchema,
        handler: (params, context) => manager.listCards(context.pluginId, params),
      }),
    },
  };
}

export function registerUiCardsCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginCardManager
): void {
  registry.register(createUiCardsCapability(manager));
}
