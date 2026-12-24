import type { IterateItem } from './iterate.js';

/** What is on an iteration's list, as types. */

export type EntryState =
  /** Something small a check came across. */
  | 'candidate'
  /** One sentence so far, or what a scheduled task sent. */
  | 'rough'
  | 'queued'
  /** On a line. */
  | 'doing'
  /** Passed its check; `shelf` says how it stands since. */
  | 'waiting';
export type EntrySource = 'person' | 'main' | 'routine' | 'schedule' | 'check';

/** One thing on the list that is not over. What is over is in the log alone. */
export interface EntryBase {
  /** Given once, when it comes on the list, and kept through every state. */
  n: number;
  title: string;
  state: EntryState;
  source: EntrySource;
  /** When it came on the list. */
  at: number;
  /** What the person wrote, or a scheduled task or a check sent; kept once it is written up. */
  words?: string;
  /** What it will change: files, or directories with a `/` at the end, from the top of the project. */
  touches?: string[];
  /** Not before this time. */
  notBefore?: number;
  /** Put where it is by hand. */
  placed?: true;
}

type Asked = 'what' | 'evidence' | 'done' | 'verify';

/** A candidate and a rough one are not written up yet. */
export interface IterateEntry extends EntryBase, Omit<IterateItem, Asked | 'n' | 'title'>, Partial<Pick<IterateItem, Asked>> {}

/** What a queued one waits for. Worked out each time, never stored. */
export type EntryWait =
  /** Its turn. */
  | { why: 'line' }
  | { why: 'time'; until: number }
  /** That `n` is taken or done: both change the same place. */
  | { why: 'entry'; n: number }
  | { why: 'quota'; until?: number }
  | { why: 'paused' };
