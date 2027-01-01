import type { Topic } from '../../../topics.js';

export type { Topic };

/**
 * A row for a new topic the page has not been given an id for yet (main.ts `PendingTopic`): `failed`
 * when the server could not open it. Its id is the page's key (`new-…`), which no topic id is.
 */
export interface DraftTopic extends Topic {
  readonly draft: 'opening' | 'failed';
}

export interface TopicIcons {
  readonly more: string;
  readonly star: string;
  readonly chevronRight: string;
  readonly chevronDown: string;
  readonly fork: string;
  readonly offline: string;
  readonly search: string;
  readonly cross: string;
  readonly filter: string;
  readonly sort: string;
  readonly arrowUp: string;
  readonly arrowDown: string;
  readonly copy: string;
  readonly power: string;
  readonly trash: string;
  readonly pause: string;
  readonly play: string;
  readonly clock: string;
  readonly pencil: string;
  readonly pin?: string;
  readonly [key: string]: string | undefined;
}

/** What a walk below a topic reads of each row. */
export type RunRow = Pick<Topic, 'id' | 'parent' | 'running' | 'runningSince' | 'bg' | 'managed'>;

export interface SubtreeRunInfo {
  /** A turn running below, or background work a topic below is waiting on (its `bg`). */
  readonly busy: boolean;
  /** A turn running below: what Stop can reach. */
  readonly turns: boolean;
  readonly since: number;
}

export interface TopicAgeInfo {
  readonly at: number;
  readonly run: boolean;
}

export interface SplitTitleResult {
  readonly tag: string;
  readonly rest: string;
}

export interface TopicAgentDisplay {
  readonly id: string;
  readonly label: string;
  readonly harness: string;
}

/** What a topic list is drawn against. */
export interface ListView {
  readonly topics: readonly Topic[];
  /** The topic the person was last in: its row is marked, and never folded away. */
  readonly activeTopicId: string;
  /**
   * The topics in front of the person at this moment. A result there is being read, so it asks for
   * nothing; one behind a file or a settings tab, or in a hidden window, is not here.
   */
  readonly onScreen: readonly string[];
  readonly now: number;
}

/** The three sections of topics that need the person, in the order they are drawn. */
export type NeedsGroup = 'decide' | 'failed' | 'review';

/** The sections of the topic list, each under a heading of its own. */
export type ListSection = 'pinned' | NeedsGroup | 'new' | 'running' | 'idle' | 'iterate' | 'stopped';

/** Proposals nobody has touched for days, folded at the end of their section. */
export interface OlderProposals {
  readonly count: number;
  /** The row the fold button is drawn before; the length of the list when it comes last. */
  readonly at: number;
  readonly open: boolean;
}

export interface TopicTree {
  visible: Topic[];
  byId: Record<string, Topic>;
  kids: Record<string, Topic[]>;
  forks: Record<string, Topic[]>;
  roots: Topic[];
  parentOf?: ReadonlyMap<string, string>;
}

export interface TopicConversation {
  members: Topic[];
  rank: number;
  starred: boolean;
  agents: Record<string, boolean>;
  hosts: Record<string, boolean>;
}

export interface TopicForest extends TopicTree {
  convs: Record<string, TopicConversation>;
  convOrder: string[];
}

export interface TreeRow {
  t: Topic;
  depth: number;
  kids: number;
  shut: boolean;
  under: string;
}

export interface TreeWalker {
  rows: TreeRow[];
  walk: (t: Topic, depth: number) => void;
  rest: (keep?: Readonly<Record<string, unknown>> | null) => void;
}

export interface TopicRowsResult {
  rows: TreeRow[];
  dividers: Record<number, boolean>;
  older: OlderProposals | null;
  stars: number;
  matched: number;
  total: number;
  filtering: boolean;
}

export interface RowHtmlOpts {
  cls?: string;
  attrs: string;
  key?: string;
  legend?: string;
  dot?: string;
  /** What the dot holds, when it is more than a dot (`monitoring`: a pulse and a count). */
  dotInner?: string;
  dotTitle?: string;
  title?: string;
  sub?: string;
  time?: string;
  badge?: string;
  mark?: string;
  moreTitle?: string;
}

export interface TreeRowOpts {
  attr: string;
  menu: string;
  cls?: string;
  tail?: string;
  attrs?: string;
  sub?: string;
  time?: string;
  moreTitle?: string;
  /**
   * A list of scheduled runs, already grouped by day: a run's title loses its clock and date, and its
   * time slot shows the run's `HH:MM` instead of an age (a running run keeps its elapsed time).
   */
  runs?: boolean;
  /** A scheduled task opened it, among topics of other kinds: a clock in front of its title, whatever that says. */
  scheduled?: boolean;
  /** Replaces the title with this text: in a run list grouped by task, each run is headed by its day. */
  label?: string;
  /**
   * The second line says what the run came to (the last turn's line) instead of where it ran:
   * `agent` keeps the harness name in front, `empty` stands in for a run with no line at all.
   */
  outcome?: { readonly agent: boolean; readonly empty?: string };
  /** The row stands in a section that needs the person: its second line says for what, and no unread count is drawn. */
  needs?: boolean;
}

export interface FilterBarOption {
  value: string;
  label: string;
  short?: string;
  icon?: string;
  count?: number;
}

export interface FilterBarGroup {
  id: string;
  label: string;
  pinned?: boolean;
  options: FilterBarOption[];
}

export interface FilterBarSortOption {
  value: string;
  label: string;
}

export interface FilterBarSortDef {
  options: FilterBarSortOption[];
  value?: string;
  dir?: string;
}

export interface FilterBarState {
  q: string;
  sel: Record<string, string[] | undefined>;
  sort: string;
  dir: string;
  open: boolean;
}

export interface FilterBarOpts {
  key: string;
  placeholder?: string;
  groups?: FilterBarGroup[];
  sort?: FilterBarSortDef | null;
  onChange?: (state: FilterBarState) => void;
}

export interface FilterBar {
  el: HTMLElement;
  state: () => FilterBarState;
  active: () => boolean;
  setGroups: (groups: FilterBarGroup[] | null) => void;
  setCounts: (shown: number, total: number) => void;
  clear: () => void;
  destroy: () => void;
  refreshI18n: (
    placeholder?: string,
    sortOptions?: readonly FilterBarSortOption[] | Readonly<Record<string, string>>,
  ) => void;
}

export interface RowMenuSeparator {
  readonly sep: true;
}

export interface RowMenuActionItem {
  readonly sep?: false;
  readonly key: string;
  readonly icon?: string;
  readonly label: string;
  readonly title?: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
}

export type RowMenuItem = RowMenuSeparator | RowMenuActionItem;

export interface CreateTopicSeed {
  readonly text: string;
  readonly draft: string;
}

export interface TopicSnapshotPayload {
  readonly topic?: string;
  readonly epoch?: number;
  readonly last?: string;
  readonly stale?: boolean;
  readonly messages?: readonly unknown[];
  readonly hasMore?: boolean;
  readonly oldestSeq?: number;
  /** An answer to `?since=`: `messages` are only what changed, `gone` what was removed. */
  readonly delta?: boolean;
  readonly gone?: readonly string[];
  readonly seqs?: readonly number[];
}

export interface ScheduleTaskLike {
  readonly id: string;
  readonly name?: string;
  readonly state?: string;
  readonly running?: boolean;
}
