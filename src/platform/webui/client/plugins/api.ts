import type { Disposable, DisposableStore } from '../base/lifecycle.js';
import type { ManagedTopicMeta } from '../../../workbench.js';
import type { PanelComponent, PanelPosition, PartId } from '../workbench/contracts.js';

export type MenuLocation = 'topic.row' | 'topic.title' | 'task.row' | 'message' | 'message.selection' | 'message.link';

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
  readonly title?: string;
  readonly group?: string;
  readonly order?: number;
  readonly danger?: boolean;
  readonly when?: (target: unknown) => boolean;
  readonly disabled?: (target: unknown) => boolean | string;
  run(target: unknown): void | Promise<void>;
}

export interface TopicInfo {
  readonly id: string;
  readonly title: string;
  readonly lastAt: number;
  readonly last?: string;
  readonly starred?: boolean;
  readonly running?: boolean;
  readonly runningSince?: number;
  readonly asking?: boolean;
  readonly live?: boolean;
  readonly msgCount?: number;
  readonly term?: boolean;
  readonly dir?: { readonly name: string; readonly path: string; readonly host?: string };
  readonly agent?: { readonly id: string; readonly harness: string; readonly canFork?: boolean; readonly reconnect?: boolean };
  readonly parent?: string;
  readonly forkOf?: string;
  readonly forkTurn?: number;
  readonly stage?: string;
  /** While `stage` is `decide`: the words a go-ahead can be given in. */
  readonly decide?: readonly string[];
  /** How the last turn ended; `at` names it (`api/seen` with `notNow`). */
  readonly outcome?: { readonly kind: string; readonly at: number };
  readonly scheduled?: boolean;
  readonly task?: string;
  /** With `scheduled`: a run nobody was told of (`--notify`), and nothing in it was news since. */
  readonly quiet?: boolean;
  /** Gateway-plugin ownership and control state (B04/B17/B18). */
  readonly managed?: ManagedTopicMeta;
}

export interface WebuiEvents {
  'topic.active': { readonly id: string | undefined; readonly topic: TopicInfo | undefined };
  'topic.list': { readonly topics: readonly TopicInfo[] };
  'topic.message': { readonly topicId: string; readonly message: unknown };
  'topic.turnEnd': { readonly topicId: string };
  'stream.state': { readonly state: 'connecting' | 'open' | 'reconnecting' | 'parked' | 'closed' };
  'locale.change': { readonly locale: string };
  'theme.change': { readonly theme: string };
  'gatewayPlugins.changed': undefined;
  'gatewayPlugins.entriesChanged': undefined;
  'gatewayPlugins.notificationsChanged': undefined;
  'gatewayPlugins.viewEvent': {
    readonly instance: string;
    readonly plugin: string;
    readonly view: string;
    readonly event: string;
    readonly data?: unknown;
  };
  [key: `plugin:${string}:${string}`]: unknown;
}

/** A function is asked again when the page's language changes and when a stored layout comes back. */
export type ContributionTitle = string | (() => string);

export interface ViewContribution {
  readonly id: string;
  readonly title: ContributionTitle;
  readonly icon?: string;
  readonly part: PartId;
  /** A button of its own opens it, outside the activity bars: its part draws no tab strip for it. */
  readonly ownButton?: boolean;
  component(): PanelComponent;
  when?(): boolean;
}

export interface EditorContribution {
  readonly kind: string;
  component(): PanelComponent;
  title(input: unknown): string;
}

export interface OpenEditorOptions {
  readonly id?: string;
  readonly position?: PanelPosition;
  readonly preview?: boolean;
}

export interface TopicToolContribution {
  readonly id: string;
  readonly title: ContributionTitle;
  readonly icon: string;
  readonly defaultPart: PartId;
  available(topic: TopicInfo): boolean;
  component(): PanelComponent;
  titleForTopic?(topic: TopicInfo): string;
  badge?(topic: TopicInfo): number | 'dot' | null;
  /** Why it cannot be used now: it stays, greyed. `onClick` is still called, to say so where there is no tooltip. */
  disabled?(topic: TopicInfo): string | undefined;
  /** What it does, where its title is too short to say. */
  hint?(topic: TopicInfo): string;
  onClick?(topic: TopicInfo): void;
  readonly danger?: boolean;
}

export interface ActivityContribution {
  readonly id: string;
  readonly title: ContributionTitle;
  readonly icon: string;
  readonly view: string;
  badge?(): number | 'dot' | null;
  /** The badge shows on this button only, never on the toggle of a hidden bar or on More. */
  readonly quietBadge?: boolean;
  readonly order?: number;
  onClick?(): void;
}

export interface StatusBarContribution {
  readonly id: string;
  readonly align: 'left' | 'right';
  readonly order?: number;
  render(el: HTMLElement): void;
  onClick?(): void;
}

export interface CommandMeta {
  readonly title?: string;
  readonly keybinding?: string;
}

export interface SettingsSectionContribution {
  readonly id: string;
  readonly title: string;
  readonly scope: 'device';
  /** Lower comes first; 0 when not given, then the order they were registered in. */
  readonly order?: number;
  component(): PanelComponent;
}

export interface PluginContext {
  readonly id: string;
  readonly subscriptions: DisposableStore;
  readonly views: {
    register(v: ViewContribution): Disposable;
  };
  readonly editors: {
    register(e: EditorContribution): Disposable;
    open(kind: string, input: unknown, opts?: OpenEditorOptions): void;
  };
  readonly topicTools: {
    register(t: TopicToolContribution): Disposable;
  };
  readonly activity: {
    register(a: ActivityContribution): Disposable;
  };
  readonly statusBar: {
    register(s: StatusBarContribution): Disposable;
  };
  readonly commands: {
    register(id: string, run: (...a: unknown[]) => unknown, meta?: CommandMeta): Disposable;
    execute(id: string, ...a: unknown[]): Promise<unknown>;
  };
  readonly menus: {
    register(where: MenuLocation, item: MenuItem): Disposable;
  };
  readonly settings: {
    registerSection(s: SettingsSectionContribution): Disposable;
  };
  readonly events: {
    on<K extends keyof WebuiEvents>(k: K, cb: (e: WebuiEvents[K]) => void): Disposable;
  };
  readonly topics: {
    list(): readonly TopicInfo[];
    active(): TopicInfo | undefined;
    open(id: string): void;
    insertIntoComposer(id: string, text: string): void;
  };
  readonly api: {
    get<T>(path: string): Promise<T>;
    post<T>(path: string, body: unknown): Promise<T>;
  };
  readonly storage: {
    get<T>(k: string): T | undefined;
    set(k: string, v: unknown): void;
  };
  readonly i18n: {
    add(locale: string, dict: Record<string, string>): void;
    t(key: string, vars?: Record<string, unknown>): string;
  };
  readonly html: typeof import('lit-html').html;
  readonly render: typeof import('lit-html').render;
}

export interface WebuiPlugin {
  readonly id: string;
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void;
}

export function definePlugin(plugin: WebuiPlugin): WebuiPlugin {
  return plugin;
}
