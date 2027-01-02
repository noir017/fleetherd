import type { LocalizedText } from './localized-text.js';
import type { RequestOptions } from './plugin.js';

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

export type CardIcon =
  | 'bell'
  | 'bolt'
  | 'browser'
  | 'check'
  | 'clock'
  | 'done'
  | 'failed'
  | 'folder'
  | 'git'
  | 'note'
  | 'pause'
  | 'play'
  | 'search'
  | 'star'
  | 'tag';

export type CardTone = 'neutral' | 'info' | 'warning' | 'danger' | 'success';
export type CardState = 'open' | 'resolved' | 'dismissed' | 'expired' | 'unavailable';
export type CardActionStyle = 'primary' | 'secondary' | 'danger';

export interface CardRow {
  readonly label: string;
  readonly value: string;
}

/** One of the plugin's own declared views. A view already open under the same `key` is brought forward with the new `params`. */
export interface CardOpenView {
  readonly view: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly key?: string;
}

export interface CardAction {
  readonly id: string;
  readonly label: LocalizedText;
  readonly style?: CardActionStyle;
  readonly disabled?: boolean;
  /** The Web UI opens this view itself; no `card.action` event is delivered. */
  readonly openView?: CardOpenView;
}

export interface CardChoiceOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
}

export type CardFormField =
  | {
      readonly kind: 'text';
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly default?: string;
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly secret?: boolean;
    }
  | {
      readonly kind: 'number';
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly integer?: boolean;
      readonly default?: number;
      readonly min?: number;
      readonly max?: number;
    }
  | {
      readonly kind: 'boolean';
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly default?: boolean;
    }
  | {
      readonly kind: 'choice';
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly options: readonly CardChoiceOption[];
      readonly default?: string;
    };

export interface CardFormSpec {
  readonly fields: readonly CardFormField[];
  readonly submitLabel?: string;
  readonly cancelLabel?: string;
}

export interface CardSummary {
  readonly cardId: string;
  readonly pluginId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly messageId: string;
  readonly title: string;
  readonly state: CardState;
  readonly version: number;
  readonly persistent: boolean;
  readonly closeOnAction: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PostCardParams {
  readonly operationId: string;
  readonly topicId: string;
  readonly cardKey?: string;
  readonly title: LocalizedText;
  readonly subtitle?: string;
  readonly body?: string;
  readonly icon?: CardIcon;
  readonly tone?: CardTone;
  readonly badge?: string;
  readonly rows?: readonly CardRow[];
  readonly actions?: readonly CardAction[];
  readonly form?: CardFormSpec;
  readonly statusText?: LocalizedText;
  readonly persistent?: boolean;
  readonly closeOnAction?: boolean;
}

export interface PostCardResult {
  readonly card: CardSummary;
  readonly created: boolean;
}

export interface UpdateCardParams {
  readonly operationId: string;
  readonly cardId: string;
  readonly title?: LocalizedText;
  readonly subtitle?: string;
  readonly body?: string;
  readonly icon?: CardIcon;
  readonly tone?: CardTone;
  readonly badge?: string;
  readonly rows?: readonly CardRow[];
  readonly actions?: readonly CardAction[];
  readonly form?: CardFormSpec;
  readonly statusText?: LocalizedText;
}

export interface CloseCardParams {
  readonly operationId: string;
  readonly cardId: string;
  readonly state?: 'resolved' | 'dismissed' | 'expired';
  readonly statusText?: LocalizedText;
}

export interface GetCardParams {
  readonly cardId: string;
}

export interface GetCardResult {
  readonly card: CardSummary;
}

export interface ListCardsParams {
  readonly topicId?: string;
  readonly state?: CardState;
}

export interface ListCardsResult {
  readonly cards: readonly CardSummary[];
}

export interface CardActor {
  readonly platform: string;
  readonly userId: string;
}

export interface CardActionEventData {
  readonly cardId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly messageId: string;
  readonly actionId: string;
  readonly actionLabel: string;
  readonly actor: CardActor;
  readonly clickedAt: string;
  readonly actionToken?: string;
}

export interface CardSubmittedEventData {
  readonly cardId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly messageId: string;
  readonly values: Record<string, string | number | boolean>;
  readonly actor: CardActor;
  readonly submittedAt: string;
}

export interface CardCancelledEventData {
  readonly cardId: string;
  readonly cardKey?: string;
  readonly topicId: string;
  readonly messageId: string;
  readonly actor: CardActor;
  readonly cancelledAt: string;
}

export interface CardRpcCaller {
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export function postCard(
  caller: CardRpcCaller,
  params: PostCardParams,
  options?: RequestOptions
): Promise<PostCardResult> {
  return caller.request<PostCardResult>(
    CARDS_METHODS.post,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function updateCard(
  caller: CardRpcCaller,
  params: UpdateCardParams,
  options?: RequestOptions
): Promise<GetCardResult> {
  return caller.request<GetCardResult>(
    CARDS_METHODS.update,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function closeCard(
  caller: CardRpcCaller,
  params: CloseCardParams,
  options?: RequestOptions
): Promise<GetCardResult> {
  return caller.request<GetCardResult>(
    CARDS_METHODS.close,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function getCard(
  caller: CardRpcCaller,
  params: GetCardParams,
  options?: RequestOptions
): Promise<GetCardResult> {
  return caller.request<GetCardResult>(
    CARDS_METHODS.get,
    params as unknown as Record<string, unknown>,
    options
  );
}

export function listCards(
  caller: CardRpcCaller,
  params: ListCardsParams = {},
  options?: RequestOptions
): Promise<ListCardsResult> {
  return caller.request<ListCardsResult>(
    CARDS_METHODS.list,
    params as unknown as Record<string, unknown>,
    options
  );
}
