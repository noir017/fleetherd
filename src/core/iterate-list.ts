/** The list of an iteration: every job that is not over, from an idea somebody had to one that waits for the person. */

export type EntryState =
  /** Something small a check came across. */
  | 'candidate'
  /** One sentence, or what a scheduled task brought: to be written out before anybody can do it. */
  | 'rough'
  | 'queued'
  /** Under way: it holds a line. */
  | 'doing'
  /** For the person. `shelf` says how it stands. */
  | 'waiting';
export type EntrySource = 'person' | 'main' | 'routine' | 'schedule' | 'check';

/** One that is not over. Those that are, are in log.jsonl alone. */
export interface EntryBase {
  /** Numbered with `Iteration.items` as it gets on the list, and never again. */
  n: number;
  title: string;
  state: EntryState;
  source: EntrySource;
  /** When it got on the list. */
  at: number;
  /** What the person wrote, or a scheduled task or a check sent, word for word; kept once it is written out too. */
  words?: string;
  /** What it will change: files, and directories with a `/` at the end, from the project's root. */
  touches?: string[];
  notBefore?: number;
  /** The person put it where it stands. */
  placed?: true;
}

/** What a queued one waits for. Worked out each time, never stored. */
export type EntryWait =
  | { why: 'line' }
  | { why: 'time'; until: number }
  /** For that one to be taken or done: both change the same place. */
  | { why: 'entry'; n: number }
  | { why: 'quota'; until?: number }
  | { why: 'paused' };
