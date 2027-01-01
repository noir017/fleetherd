import type { Event } from '../base/event.js';
import type { Disposable } from '../base/lifecycle.js';

export type PartId = 'sidebar' | 'secondary' | 'panel';

export type Direction = 'left' | 'right' | 'above' | 'below' | 'within';

export type PanelPosition =
  | { readonly part: PartId; readonly index?: number }
  | { readonly group: string; readonly direction?: Direction; readonly index?: number }
  | { readonly referencePanel: string; readonly direction: Direction };

export interface PanelInitContext {
  readonly id: string;
  readonly api: PanelRef;
}

export interface PanelComponent {
  readonly element: HTMLElement;
  init(params: unknown, ctx: PanelInitContext): void;
  update?(params: unknown): void;
  focus?(): void;
  /** What closing it now would throw away, as the question to put to the person first; null when nothing. Leaving the page asks it too. */
  unsaved?(): string | null;
  dispose(): void;
}

/** A button at the end of an editor group's tab strip, shown while its panel is the active tab. */
export interface PanelHeaderAction {
  readonly id: string;
  readonly title: string;
  /** SVG markup. */
  readonly icon: string;
  /** A toggle's state; omitted for a plain button. */
  readonly active?: boolean;
  readonly badge?: number | string | null;
  readonly danger?: boolean;
  /** Why it cannot be used now, drawn greyed; `run` still answers a click, to say so. */
  readonly disabledReason?: string;
  /** What it does, after its title in the tooltip. */
  readonly hint?: string;
  run(): void;
}

export interface PanelRef {
  readonly id: string;
  readonly group: string | PartId;
  readonly params: unknown;
  readonly isVisible?: boolean;
  readonly onDidVisibilityChange: Event<boolean>;
  readonly onDidDimensionsChange: Event<{ readonly width: number; readonly height: number }>;
  setTitle(title: string): void;
  setBadge(n: number | null): void;
  /** Editor groups only: a part's header has no room for them, so a panel there keeps its own. */
  setActions?(actions: readonly PanelHeaderAction[]): void;
  focus(): void;
  /** Closes at once and asks nothing: for the program, and for a panel that has asked for itself. */
  close(): void;
  /** Editor groups only: a person's close, which puts the panel's `unsaved()` question first. */
  requestClose?(): void;
}

export interface AddPanelOptions {
  readonly id: string;
  readonly component: string;
  readonly title: string;
  readonly params?: unknown;
  readonly position?: PanelPosition;
  /** `false`: a panel already open takes the params where it is, neither brought forward nor focused. */
  readonly activate?: boolean;
}

export interface PartLayoutState {
  readonly visible: boolean;
  readonly size: number;
  readonly activePanel?: string;
  readonly panels: readonly string[];
}

export type GridNodeState =
  | {
      readonly type: 'branch';
      readonly orientation: 'horizontal' | 'vertical';
      readonly sizes: readonly number[];
      readonly children: readonly GridNodeState[];
    }
  | {
      readonly type: 'leaf';
      readonly group: string;
      readonly panels: readonly string[];
      readonly activePanel?: string;
    };

export interface PanelLayoutState {
  readonly id: string;
  readonly component: string;
  readonly title: string;
  readonly params?: unknown;
}

export interface LayoutState {
  readonly v: 2;
  readonly parts: Record<PartId, PartLayoutState>;
  readonly grid: GridNodeState;
  readonly panels: Record<string, PanelLayoutState>;
  readonly activeGroup?: string;
  readonly maximizedGroup?: string;
  /** Where a person last left the edges with both side bars open: the width the three shared, and the editor's part of it. */
  readonly split?: { readonly room: number; readonly editor: number };
}

export interface DockEngine extends Disposable {
  readonly onDidLayoutChange: Event<void>;
  readonly onDidActivePanelChange: Event<PanelRef | undefined>;
  registerComponent(name: string, factory: () => PanelComponent): Disposable;
  addPanel(o: AddPanelOptions): PanelRef;
  getPanel(id: string): PanelRef | undefined;
  removePanel(id: string): void;
  movePanel(id: string, to: PanelPosition): void;
  setPartVisible(part: PartId, visible: boolean): void;
  maximizeGroup(group: string): void;
  exitMaximized(): void;
  toJSON(): LayoutState;
  fromJSON(state: LayoutState): void;
  layout(width: number, height: number): void;
}
