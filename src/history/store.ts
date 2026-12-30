import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as Database } from 'node:sqlite';
import { excerpt, ftsQuery, indexText, queryTerms } from './tokenize.js';

/**
 * Loaded through `createRequire` rather than a static import, and this is not a style choice:
 * Vite (which runs the tests) strips the `node:` prefix before asking its builtin list, and Node
 * 24 lists this module only in the prefixed form — so `import … from 'node:sqlite'` fails to
 * resolve in vitest before a single test runs. At runtime, under Node, the two are identical.
 *
 * The load is guarded because the package still declares Node ≥20: a gateway on a Node without
 * `node:sqlite` runs without a library rather than failing to start. See the constructor.
 */
function loadSqlite(): (new (file: string) => Database) | undefined {
  try {
    return (createRequire(import.meta.url)('node:sqlite') as { DatabaseSync?: new (file: string) => Database })
      .DatabaseSync;
  } catch {
    return undefined;
  }
}
const DatabaseSync = loadSqlite();

/**
 * The gateway's long-term conversation library: every turn that went through it, in
 * `<configDir>/history.db`, searchable by keyword.
 *
 * Four tables: `sessions` (one per conversation, with platform, title, agent, host,
 * directory, kind and its span), `turns` (one per turn: the agent, the conversation generation
 * that tells `/new` apart, the trigger, the span and how it ended), `messages` (one row per
 * prompt, reply or tool call, carrying the turn it belongs to), and `messages_fts` (the same
 * text, tokenised for search — see tokenize.ts for why Chinese is split in JS first).
 * `imported` records the web UI transcripts already folded in, so the import runs once per file
 * rather than once per start.
 *
 * **Recording never throws.** A write failure is logged and dropped: the turn it describes
 * is the thing worth keeping, and a full disk must not fail an answer. Queries do throw —
 * a broken search is something the agent asked for and must be told about.
 *
 * The file is 0600 and lives beside `conversations.json`; it holds the same kind of text the
 * harnesses' own session files do, which is why the permission is not optional.
 */

/** What a conversation, or one turn in it, was. `background` is only ever a turn kind. */
export type HistoryKind = 'normal' | 'schedule' | 'subagent' | 'background' | 'review';

/**
 * `error` is the gateway's own row: why a turn failed, written when it fails, so a read of the
 * conversation says it beside the prompt that got no answer instead of leaving the prompt alone.
 */
export type HistoryRole = 'user' | 'agent' | 'tool' | 'error';

/**
 * What started a turn — the sender the daemon put on the batch that opened it, or `background`
 * for output the agent produced after its turn (a follow-up burst). `update` is the gateway's
 * own `[sub-agent updates]` card, `delegate` a task handed to a sub-agent: both are `subagent`
 * message kinds, and telling them apart is the reason a trigger exists beside the kind.
 */
export type HistoryTrigger = 'person' | 'schedule' | 'delegate' | 'update' | 'continue' | 'background';

/**
 * How a turn ended. `restart` is only written at startup, for a turn still marked running in the
 * file: the process that opened the library is new, so the previous one never finished it. A turn
 * that is running right now has no outcome at all. `refused` is a turn that ended normally on the
 * agent declining the request (its explanation is the reply): not `done`, so `--turn done` and
 * `--reply` do not offer a refusal as the answer.
 */
export type HistoryOutcome = 'done' | 'refused' | 'stopped' | 'failed' | 'restart';

/** What the daemon knows when a turn starts. The library adds the row and its sequence number. */
export interface HistoryTurnStart {
  /** The agent answering this turn (the binding at the moment it started). */
  agent: string;
  trigger: HistoryTrigger;
  at: number;
}

/**
 * What the store writes: the start plus the conversation's generation — a counter bumped by
 * `/new` and `/cd`, the two commands that destroy the agent's session. It is what tells turns on
 * either side of a reset apart without consulting the harness's own session ids, which a new
 * session does not have yet.
 */
export interface HistoryTurnRecord extends HistoryTurnStart {
  generation: number;
}

/** Truncation anchor captured from the main agent's last assistant message in a turn. */
export interface HistoryTurnAnchor {
  messageId: string;
  sha256?: string;
}

/** Stored anchor for truncated `session/fork` (`_meta.jetbrains.air.fork`). */
export interface HistoryRewindAnchor {
  messageId: string;
  sha256?: string;
  occurrence?: number;
}

/** One rewindable turn shown by bare `/rewind`. */
export interface HistoryRewindCandidate {
  turn: number;
  at: number;
  text: string;
}

/** Resolved rewind target within the current generation. */
export type HistoryRewindPlan =
  | { ok: true; kind: 'clear'; turn: number; generation: number; userText: string }
  | { ok: true; kind: 'truncate'; turn: number; generation: number; prevTurn: number; anchor: HistoryRewindAnchor; userText: string }
  | { ok: false; reason: 'no-session' | 'not-found' | 'wrong-generation' | 'already-rolled-back' | 'no-anchor'; prevTurn?: number };

/** Resolved truncated-fork anchor for `/fork <N>` (inclusive of turn N). */
export type HistoryForkPointResult =
  | { ok: true; turn: number; anchor: HistoryRewindAnchor }
  | { ok: false; reason: 'no-session' | 'not-found' | 'wrong-generation' | 'already-rolled-back' | 'no-anchor' };

/** How a turn ended, when it ends. */
export interface HistoryTurnEnd {
  outcome: HistoryOutcome;
  at: number;
  /** Why it failed or was refused, whole (bounded at 200k characters); empty for every other outcome. */
  detail?: string;
  /** Main agent's last text message anchor for rewind / truncated fork. */
  anchor?: HistoryTurnAnchor;
}

/**
 * What a turn filter selected: the turn ids, and — when the selection is empty or was cut — the
 * sentence that says why. An empty selection is a legitimate answer (`--turn done` after `/new`),
 * so it is returned rather than thrown.
 */
interface TurnSelection {
  ids: number[];
  note?: string;
}

export interface HistorySessionMeta {
  /** The conversation id — the same key `conversations.json` uses. */
  key: string;
  platform: string;
  title?: string;
  agent?: string;
  host?: string;
  cwd?: string;
  /** The conversation's kind. Only the first value recorded for a key is kept. */
  kind?: HistoryKind;
  /** Epoch ms of the event that opened or last touched the session. */
  at: number;
  /** Last activity, when it is not the same event (an imported transcript spans both ends). */
  lastAt?: number;
}

export interface HistoryMessage {
  ts: number;
  role: HistoryRole;
  kind: HistoryKind;
  text: string;
  /** The turn this row belongs to (turns.id); absent for an import or a row from before turns. */
  turn?: number;
  /**
   * A tool row's call id (the harness's `toolCallId`). A second write with the same id in the same
   * conversation and turn rewrites that row instead of adding one: the harness streams a call's
   * arguments as a run of updates, and before this every update was a row of its own — one
   * CodeBuddy Write was twelve identical lines, and 14k of 55k tool rows in two days were copies.
   */
  call?: string;
}

export interface HistorySessionRow {
  id: number;
  key: string;
  platform: string;
  title: string;
  agent: string;
  host: string;
  cwd: string;
  kind: string;
  startedAt: string;
  lastAt: string;
  /**
   * How many rows the conversation holds — counted only by the reads that print it (`list`, `read`,
   * `reviewSessions`). Every other lookup leaves it out: the count walks every row of the
   * conversation, and the review sweep looks up each stored conversation once a minute for its
   * `lastAt` alone (300 lookups on a 100k-row library: 17 ms a sweep with the count, 10 without,
   * measured 2026-11-07).
   */
  messages?: number;
}

/**
 * Where a page of `list` resumes: the last row the page before it returned.
 *
 * Keyset rather than an offset because the library is written while it is read — a conversation
 * that becomes active between two requests moves to the top, and an offset would then skip the row
 * that fell past it. `lastAt` is the epoch ms `sessions.last_at` is stored as, `id` the tiebreak
 * for two conversations last active in the same millisecond.
 */
export interface HistoryListCursor {
  lastAt: number;
  id: number;
}

export interface HistoryListOptions {
  /** How far back to look, in days. Ignored when `all` is set. */
  days?: number;
  limit?: number;
  /** Every conversation the library holds, however old — the web UI's history page. */
  all?: boolean;
  /** Resume after this row. A page and a cursor are the only way through a library older than `days`. */
  before?: HistoryListCursor;
  /**
   * Resume after this conversation id — `sessions list --before <id>`, the form a reader can copy
   * from the page it just got. Resolved to a cursor here so the id→(lastAt, id) conversion stays in
   * one place; an id the library does not hold throws, like `read` does.
   */
  beforeId?: number;
  /** Leave out conversations whose agent is one of these (the private agents, for a reader that is not). */
  hideAgents?: readonly string[];
}

export interface HistoryHit {
  /** The session id `read` takes. */
  session: number;
  /** The message id `read --around` takes. */
  message: number;
  at: string;
  title: string;
  agent: string;
  platform: string;
  kind: string;
  role: string;
  excerpt: string;
}

/**
 * One skill change an automatic review's answer carried, and what became of it.
 *
 * `applied` is deliberately three-state: true (the store took it), false with `error` (the store
 * refused it, and why), and absent on a review recorded before results were kept — that answer was
 * never compared with the skill library, and saying either way would be a guess.
 */
export interface HistoryReviewChange {
  action: 'create' | 'patch' | 'write-file' | 'archive';
  name: string;
  file?: string;
  /** An archive suggestion's skill that took over what `name` had. */
  into?: string;
  /** The reviewer's own sentence about why. */
  reason?: string;
  applied?: boolean;
  /**
   * A change the gateway never applies and the person decides: an archive. `applied` is then
   * absent — it was neither taken nor refused — and this says why, rather than leaving it to read
   * as an old review's unknown.
   */
  suggested?: boolean;
  /** Why the store refused it, or why its shape was rejected. */
  error?: string;
  /** The history entry (a commit) `fleetherd skills revert` names, when there is one. */
  revertId?: string;
  commitId?: string;
}

/**
 * What a review produced, as the Reviews tab names it.
 *
 * `proposed` exists only for a review recorded before results were kept: the raw answer lists
 * changes, but whether any was applied was never written down. It is shown as inferred rather than
 * folded into `changed`, which would claim something the library does not know.
 */
export type HistoryReviewOutcome = 'changed' | 'preferences' | 'refused' | 'proposed' | 'nothing' | 'failed';

/** The result row of one review, stored beside its session (table `reviews`). */
export interface HistoryReviewRecord {
  /** The conversation that was reviewed — the key `conversations.json` uses. */
  reviewedKey: string;
  /** That conversation's title at review time, so a rename does not erase what was reviewed. */
  reviewedTitle: string;
  /** Its lane, so the web UI can offer a link back to the topic. */
  platform: string;
  channel?: string;
  thread?: string;
  outcome: HistoryReviewOutcome;
  changes: HistoryReviewChange[];
  preferences: string[];
  /** Changes the answer carried that did not pass the shape check, one line each. */
  invalid: string[];
  /** Why the whole review failed. Empty for every other outcome. */
  error?: string;
  at: number;
  model?: string;
  messagesRead?: number;
  durationMs?: number;
}

/** One review session with the result it recorded, when it recorded one. */
export interface HistoryReviewRow {
  session: HistorySessionRow;
  record?: HistoryReviewRecord;
}

/**
 * One row of a read. The last three fields are present only on a FILTERED read: adding them to
 * the unfiltered one would change what `sessions read` prints for everyone, which this feature
 * deliberately does not do.
 */
export interface HistoryReadMessage {
  id: number;
  at: string;
  role: string;
  kind: string;
  text: string;
  /** The turn's number in this conversation; null for a row written before turns existed. */
  turn?: number | null;
  /** That turn's outcome, or `running`; null when the row has no turn. */
  outcome?: string | null;
  /** The agent that ran that turn. */
  agent?: string;
}

/**
 * Why a read is not the whole conversation.
 *
 * `note` says the same thing in the words of `sessions read` — flags included. A caller that
 * draws its own sentence (the web UI's history page) needs the fact without the command's
 * vocabulary, so the cut is recorded here as data and the note is written from it.
 */
export interface HistoryReadCut {
  /** The row bound that cut it: that many messages are shown. */
  rows?: number;
  /** How many later messages the character budget left out. */
  chars?: number;
}

export interface HistoryReadResult {
  session: HistorySessionRow;
  messages: HistoryReadMessage[];
  /** What was left out, when a bound cut it — said so nobody reads a partial log as whole. */
  note?: string;
  /** Present when a bound cut the answer; absent means it is the whole conversation. */
  truncated?: HistoryReadCut;
  /**
   * Tool runs were folded into one line each, so the rows are not one per call. The note explains
   * it to a CLI reader; a page shows the folded lines and needs nothing said.
   */
  folded?: boolean;
}

/**
 * A turn just opened: the row id its messages carry, and the number `--turn <n>` takes.
 *
 * `seq` is optional because a store that failed between the insert and the lookup still owns the
 * row; the turn is recorded, only its number is unknown, and a card then falls back to a
 * positional pointer rather than naming a turn it cannot.
 */
export interface HistoryTurnRef {
  id: number;
  seq?: number;
}

/**
 * One turn as the library recorded it: what `task-read --turn <n>` shows, and the record a cut
 * update card points at when its quote was not the whole of what the sub-agent said.
 */
export interface HistoryTurnRow {
  /** 1-based within the conversation (turns.seq), the number printed beside every row. */
  turn: number;
  /** When it ended; its start while it is still running. */
  at: string;
  /** `done` | `refused` | `stopped` | `failed` | `restart`, or `running` while it has no outcome yet. */
  outcome: string;
  agent: string;
  /** Why it failed or was refused, whole; empty for every other outcome. */
  detail: string;
}

/** One turn's metadata and stored agent reply text, capped at `READ_CHAR_BUDGET` (200k). */
export interface HistoryTurnReply {
  readonly turnSeq: number;
  readonly agent: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly outcome?: string;
  readonly detail: string;
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * How `read` narrows one conversation. `around` is the old window and is refused beside the
 * filters (it defines a window of its own); the rest combine with AND.
 */
export interface HistoryReadOptions {
  around?: number;
  window?: number;
  /** Only rows of this role. */
  role?: HistoryRole;
  /** `last` | `done` (the last turn that ended normally and said something) | a turn number, 1-based. */
  turn?: string;
  /** The last n turns. */
  turns?: number;
  /** Rows after this message id (exclusive). */
  since?: number;
  /** Rows whose text contains this word or phrase. */
  grep?: string;
  /** With `role: 'tool'`, the newest n tool lines. */
  tail?: number;
  /**
   * The newest n rows, oldest first — `task-read`'s `--limit`, about how much of a log to return
   * rather than which rows match. With `since` it is the first n rows after the cursor instead: a
   * page of a forward read, whose note names the id the next page continues from.
   */
  limit?: number;
  /**
   * The conversation's live context, keyed by its own key: the agent bound to it now and the
   * generation `/new`/`/cd` last set.
   *
   * `--turn done` is defined against this, and only the daemon knows it. The library cannot infer
   * it from its own rows: after `/new` the newest turn row still belongs to the previous
   * generation, because the new context has not run a turn yet — inferring from it answers with
   * the answer `/new` was asked to discard. A store used without this (tests, a direct caller)
   * falls back to the newest turn's agent and generation.
   */
  current?: (key: string) => { agent: string; generation: number } | undefined;
}

export interface HistorySearchOptions {
  agent?: string;
  days?: number;
  limit?: number;
  /**
   * Include tool calls. Off by default: they are 94% of the rows (72k of 76k recorded 11-04 to
   * 11-06), so a word the person and the agent used is buried under every command that happened
   * to contain it.
   */
  tools?: boolean;
  /** Leave out conversations whose agent is one of these (the private agents, for a reader that is not). */
  hideAgents?: readonly string[];
}

/** `s.agent NOT IN (…)` for `hideAgents`, or nothing when there are none. */
function hiddenAgentsClause(hide: readonly string[] | undefined, where: string[], params: Array<string | number>): void {
  if (!hide || hide.length === 0) return;
  where.push(`s.agent NOT IN (${hide.map(() => '?').join(', ')})`);
  params.push(...hide);
}

/** What one review reads: a tail of a conversation plus the two facts its trigger decides on. */
export interface ReviewWindow {
  session: HistorySessionRow;
  /**
   * What the person and the agent said, oldest first, at most `maxChars` characters in total (the
   * newest row is always kept). No tool calls: see `reviewWindow`.
   */
  messages: Array<{ id: number; at: string; role: string; kind: string; text: string }>;
  /** The person's own messages in the span, before any character cut. */
  userMessages: number;
  /** The newest message in the conversation — where the next review starts. */
  lastMessageId: number;
  /** How many of the person's and the agent's messages the character budget left out. */
  dropped: number;
  /** The span's tool calls that named a skill path or the Skill tool, oldest first — whole rows. */
  skillCalls: string[];
}

export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_LIST_LIMIT = 30;
const DEFAULT_LIST_DAYS = 7;
/** How much of one session `read` returns when no window was asked for. */
const READ_ALL_LIMIT = 500;

/**
 * How many rows a folding read scans at most. The 500-row bound counts FOLDED rows, so SQL cannot
 * apply it; this bounds the scan instead. The longest conversation on 2026-11-06 had 3,196 rows,
 * almost all of them tool calls.
 */
const READ_FOLD_SCAN = 20_000;

/**
 * The first batch of a folding read (foldingScan): at least this many rows, or this many per folded
 * row it needs. Tool rows were 94% of what was recorded 11-04..06, runs of ~30 calls between a prompt
 * and a reply, which is about eleven rows per folded row; sixteen leaves room for longer runs, so the
 * common read is one statement.
 */
const FOLD_FIRST_BATCH = 200;
const FOLD_ROWS_PER_ROW = 16;

/** How much of a tool row a folding read takes: its first line is all it shows. */
const TOOL_HEAD_CHARS = 300;

/** Said once when a read folded tool calls, so an agent knows the rows are there and how to see them. */
const FOLD_NOTE = 'Each run of tool calls is folded into one line; --role tool lists them with their arguments.';

/**
 * The cut a read took, or nothing when it took none. Both bounds can apply at once — 500 folded
 * rows whose text still overruns the character budget — and each says its own part.
 */
function cutOf(rows: number | undefined, chars: number): HistoryReadCut | undefined {
  const cut: HistoryReadCut = { ...(rows !== undefined ? { rows } : {}), ...(chars > 0 ? { chars } : {}) };
  return cut.rows !== undefined || cut.chars !== undefined ? cut : undefined;
}

/** The cut a bounded selection took: `cap` rows when `more` says the selection had more. */
function cutAt(more: boolean, cap: number | undefined, dropped: number): HistoryReadCut | undefined {
  return cutOf(more ? (cap ?? READ_ALL_LIMIT) : undefined, dropped);
}

/** The first cap a filter applied, in the order they narrow: an explicit tail or limit, else 500. */
function firstCap(caps: Array<number | undefined>): number | undefined {
  return caps.find((cap) => cap !== undefined);
}

/** A read's answer with the two structured facts a caller can draw its own sentence from. */
function withCut(result: HistoryReadResult, cut: HistoryReadCut | undefined, folded: boolean): HistoryReadResult {
  return { ...result, ...(cut ? { truncated: cut } : {}), ...(folded ? { folded: true } : {}) };
}

/**
 * What `sessions read` says about a whole-conversation answer that is not the whole conversation.
 * Written from the same facts as `HistoryReadResult.truncated`; this is the command's wording, and
 * it names the flag that shows the rest, which is the only way a CLI reader can act on it.
 */
function readAllNote(more: boolean, dropped: number, folded: boolean): string {
  const notes = [
    more ? `This conversation has more than ${READ_ALL_LIMIT} messages.` : '',
    dropped > 0 ? `${dropped} later message(s) were left out of this answer.` : '',
  ].filter(Boolean);
  const tail = notes.length > 0 ? `${notes.join(' ')} Read a window with --around <message>.` : '';
  return [tail, folded ? FOLD_NOTE : ''].filter(Boolean).join(' ');
}

/**
 * How many characters of text `read` returns in one answer.
 *
 * The reply row is capped at 200k characters, so a 500-message conversation could otherwise be
 * a hundred-megabyte IPC line. Exported because `task-read --turn <n> --full` answers with one
 * turn and the update card that points there promises the whole of one reply: this bound is what
 * that read may return, not the 20k that keeps a `--full` log readable.
 */
export const READ_CHAR_BUDGET = 200_000;

/**
 * How many messages `reviewWindow` reads before the character budget is applied. A review runs
 * after a few messages, so this only bounds the pathological case (a conversation nobody reviewed
 * for months): the newest few hundred are what a reviewer can still act on.
 */
const REVIEW_WINDOW_ROWS = 500;

/**
 * How much of one message a review gets. Most are far shorter; this is for the pasted log or the
 * long report, which would otherwise spend a fifth of the budget on itself. Head and tail are kept,
 * because a reply's conclusion is at its end and a paste's question is usually at its start.
 */
const REVIEW_MESSAGE_CHARS = 8_000;

/** How many skill-touching calls one review is given. They are signals, not a log. */
const REVIEW_SKILL_CALLS = 200;

function clipForReview(text: string): string {
  if (text.length <= REVIEW_MESSAGE_CHARS) return text;
  const head = text.slice(0, 6_000);
  const tail = text.slice(-2_000);
  return `${head}\n[… ${text.length - 8_000} characters cut …]\n${tail}`;
}

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

/** SQLite LIKE with `\` as the escape character. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * An order a read walks one conversation's messages in (aliased `m`), and how to say "strictly
 * after this row" in it — what lets a folding read fetch its next batch from where the previous one
 * ended (foldingScan). Every order is total, ties broken by id, so "after" never skips or repeats a
 * row; the row-value comparisons are ranges on `messages_session (session_id, ts, id)`.
 */
interface ReadOrder {
  by: string;
  after: string;
  key: (row: Record<string, unknown>) => number[];
}

/** A `--since` read: the cursor is an id, so is the order (see readFiltered). */
const BY_ID: ReadOrder = { by: 'm.id', after: 'm.id > ?', key: (row) => [Number(row.id)] };
const NEWEST_FIRST: ReadOrder = {
  by: 'm.ts DESC, m.id DESC',
  after: '(m.ts, m.id) < (?, ?)',
  key: (row) => [Number(row.ts), Number(row.id)],
};
const OLDEST_FIRST: ReadOrder = {
  by: 'm.ts, m.id',
  after: '(m.ts, m.id) > (?, ?)',
  key: (row) => [Number(row.ts), Number(row.id)],
};

/**
 * The library. Construct once at startup; absent or unopenable degrades to a store whose
 * recording methods do nothing (a gateway without a history file still answers).
 */
export class HistoryStore {
  private db: Database | undefined;
  /** Why the file could not be opened, for the one warning at startup and for queries. */
  private readonly failure: string | undefined;
  private cachedSessionCount: number | undefined;

  constructor(
    private readonly file: string,
    private readonly log: (message: string) => void = (m) => console.warn(m)
  ) {
    if (!DatabaseSync) {
      this.failure = 'node:sqlite is not available in this Node build (the gateway image has it)';
      this.log(`[history] ${this.failure}; conversations are not being recorded`);
      return;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(file);
      // WAL keeps a write from blocking a search; NORMAL is the right durability for an
      // index that is rebuilt from nothing worse than a lost turn.
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT NOT NULL UNIQUE,
          platform TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          agent TEXT NOT NULL DEFAULT '',
          host TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'normal',
          started_at INTEGER NOT NULL,
          last_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          ts INTEGER NOT NULL,
          role TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'normal',
          text TEXT NOT NULL,
          turn INTEGER,
          call TEXT
        );
        CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, ts, id);
        CREATE TABLE IF NOT EXISTS turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          agent TEXT NOT NULL DEFAULT '',
          generation INTEGER NOT NULL DEFAULT 0,
          trigger TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          outcome TEXT,
          detail TEXT NOT NULL DEFAULT '',
          acp_message_id TEXT,
          assistant_sha256 TEXT,
          assistant_occurrence INTEGER,
          rolled_back_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id, seq);
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, tokenize = 'unicode61');
        CREATE TABLE IF NOT EXISTS imported (
          source TEXT PRIMARY KEY,
          at INTEGER NOT NULL,
          session_id INTEGER NOT NULL,
          messages INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reviews (
          session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          reviewed_key TEXT NOT NULL DEFAULT '',
          reviewed_title TEXT NOT NULL DEFAULT '',
          platform TEXT NOT NULL DEFAULT '',
          channel TEXT NOT NULL DEFAULT '',
          thread TEXT NOT NULL DEFAULT '',
          outcome TEXT NOT NULL DEFAULT 'nothing',
          changes TEXT NOT NULL DEFAULT '[]',
          preferences TEXT NOT NULL DEFAULT '[]',
          invalid TEXT NOT NULL DEFAULT '[]',
          error TEXT NOT NULL DEFAULT '',
          at INTEGER NOT NULL,
          model TEXT,
          messages_read INTEGER,
          duration_ms INTEGER
        );
      `);
      this.migrate();
      this.closeInterruptedTurns();
      this.lockDown();
    } catch (e) {
      this.failure = e instanceof Error ? e.message : String(e);
      this.db = undefined;
      this.log(`[history] could not open ${file}: ${this.failure}; conversations are not being recorded`);
    }
  }

  /**
   * Bring an older file up to the current schema, in place, without rewriting a row.
   *
   * `messages.turn` and `messages.call` are the columns a previous version lacks: `CREATE TABLE IF
   * NOT EXISTS` cannot add them to an existing table, and a migration that back-filled them would be
   * inventing what nobody recorded. So both are added NULL and old rows stay NULL — a turn reads as
   * "unknown" (see HistoryReadMessage), and an old tool row simply has no call to be rewritten by.
   */
  private migrate(): void {
    const db = this.db;
    if (!db) return;
    const columns = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'turn')) db.exec('ALTER TABLE messages ADD COLUMN turn INTEGER');
    if (!columns.some((c) => c.name === 'call')) db.exec('ALTER TABLE messages ADD COLUMN call TEXT');
    // (session_id, turn), not (turn): every read starts from one conversation, and a turn number
    // is per-conversation. A bare `turn` index cannot narrow by session, so the planner falls back
    // to messages_session and walks the conversation's whole tail to prove there is no later row.
    db.exec('CREATE INDEX IF NOT EXISTS messages_session_turn ON messages(session_id, turn)');
    // Partial: only tool rows written since calls were kept have one, and every lookup names one.
    db.exec('CREATE INDEX IF NOT EXISTS messages_call ON messages(session_id, call) WHERE call IS NOT NULL');
    // `list` orders by it with a LIMIT. Without the index SQLite sorts every session in range, and a
    // sorter holds whole result rows — so the per-session COUNT(*) ran for every one of them, not
    // for the thirty returned (4.3 ms against 0.8 on 340 sessions / 100k rows, measured 2026-11-07).
    // An existing file builds it once on open; it is a few thousand rows.
    db.exec('CREATE INDEX IF NOT EXISTS sessions_last ON sessions(last_at)');
    db.exec("CREATE INDEX IF NOT EXISTS sessions_list_idx ON sessions(last_at DESC, id DESC) WHERE kind != 'review'");
    const reviewCols = db.prepare('PRAGMA table_info(reviews)').all() as Array<{ name: string }>;
    if (!reviewCols.some((c) => c.name === 'model')) db.exec('ALTER TABLE reviews ADD COLUMN model TEXT');
    if (!reviewCols.some((c) => c.name === 'messages_read')) db.exec('ALTER TABLE reviews ADD COLUMN messages_read INTEGER');
    if (!reviewCols.some((c) => c.name === 'duration_ms')) db.exec('ALTER TABLE reviews ADD COLUMN duration_ms INTEGER');
    const turnCols = db.prepare('PRAGMA table_info(turns)').all() as Array<{ name: string }>;
    if (!turnCols.some((c) => c.name === 'acp_message_id')) db.exec('ALTER TABLE turns ADD COLUMN acp_message_id TEXT');
    if (!turnCols.some((c) => c.name === 'assistant_sha256')) db.exec('ALTER TABLE turns ADD COLUMN assistant_sha256 TEXT');
    if (!turnCols.some((c) => c.name === 'assistant_occurrence')) db.exec('ALTER TABLE turns ADD COLUMN assistant_occurrence INTEGER');
    if (!turnCols.some((c) => c.name === 'rolled_back_at')) db.exec('ALTER TABLE turns ADD COLUMN rolled_back_at INTEGER');
  }

  /**
   * A turn still marked running when this library is opened was cut off by the process that
   * wrote it — a drain that ran out of time, a crash, a kill. The gateway is one process per
   * config directory, so there is no other way to read it, and nothing in the harness's own
   * history says the gateway stopped listening. This is the turns-table counterpart of
   * ConversationRecord.inFlight, and it runs at open for the same reason: it is the only moment
   * that knows the previous process is gone.
   *
   * Its end time is a LOWER BOUND: the newest message it managed to write, else its start.
   *
   * The subquery names the session as well as the turn, though a turn's rows are always its own
   * session's (both ids come from the same conversation key): no index starts with `turn`, so
   * `turn = turns.id` alone scanned every message in the file once per interrupted turn — 80–120 ms
   * at startup for five turns in 100k rows, against under 1 ms by session (measured 2026-11-07).
   */
  private closeInterruptedTurns(): void {
    this.db?.exec(`
      UPDATE turns SET outcome = 'restart',
        ended_at = COALESCE(
          (SELECT MAX(ts) FROM messages WHERE messages.session_id = turns.session_id AND messages.turn = turns.id),
          started_at
        )
      WHERE outcome IS NULL
    `);
  }

  /**
   * The database file and its WAL companions are 0600. `DatabaseSync` creates the file under
   * the process umask, and the WAL is created on the first write, so both are set here and
   * again after the schema (which writes).
   */
  private lockDown(): void {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.chmodSync(`${this.file}${suffix}`, 0o600);
      } catch {
        // Not there yet (the WAL appears on the first write) or not ours to chmod — either way
        // the next call after a write gets it.
      }
    }
  }

  /** The file this store was opened on, for logs and tests. */
  get path(): string {
    return this.file;
  }

  /** Whether the database opened at all. */
  get available(): boolean {
    return this.db !== undefined;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Already closed, or a process that is going away anyway.
    }
    this.db = undefined;
    this.cachedSessionCount = undefined;
  }

  /**
   * Insert or update one conversation, returning its id. The first `kind` recorded wins: a
   * normal topic that a fixed-session scheduled task later speaks into stays a normal topic,
   * while the scheduled turn itself is marked on its messages.
   */
  session(meta: HistorySessionMeta): number | undefined {
    return this.guard('session', () => this.upsertSession(meta));
  }

  /** Record one prompt, reply or tool line. */
  message(sessionId: number | undefined, msg: HistoryMessage): void {
    if (sessionId === undefined) return;
    this.guard('message', () => {
      this.insertMessage(sessionId, msg);
    });
  }

  /**
   * Open one turn, returning its id for the rows it will own. Numbered per conversation, so
   * `--turn 3` means the third turn of THAT conversation and matches the number printed beside
   * every row. A failure is logged and dropped like every other recording write.
   */
  startTurn(sessionId: number, start: HistoryTurnRecord): number | undefined {
    return this.guard('turn', () => {
      const db = this.requireDb();
      const row = db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turns WHERE session_id = ?')
        .get(sessionId) as { seq: number | bigint };
      const res = db
        .prepare(
          'INSERT INTO turns (session_id, seq, agent, generation, trigger, started_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(sessionId, Number(row.seq), start.agent, start.generation, start.trigger, start.at);
      return Number(res.lastInsertRowid);
    });
  }

  /**
   * The 1-based number `--turn <n>` takes, for the row id `startTurn` returned.
   *
   * The id is what every message of the turn carries; the number is what an agent reads and passes
   * back. A card that quotes a turn has to name the second: "the last one" is a different turn by
   * the time the parent reads it whenever the topic runs again (a background burst, most often).
   */
  turnSeq(turnId: number): number | undefined {
    return this.guard('turn seq', () => {
      const row = this.requireDb().prepare('SELECT seq FROM turns WHERE id = ?').get(turnId) as
        | { seq: number | bigint }
        | undefined;
      return row ? Number(row.seq) : undefined;
    });
  }

  /** Close a turn with how it ended. A missing id (recording failed at the start) is a no-op. */
  endTurn(turnId: number | undefined, end: HistoryTurnEnd): void {
    if (turnId === undefined) return;
    this.guard('turn end', () => {
      const db = this.db;
      if (!db) return;
      const anchor = end.anchor;
      if (!anchor?.messageId) {
        db.prepare('UPDATE turns SET outcome = ?, ended_at = ?, detail = ? WHERE id = ?').run(
          end.outcome,
          end.at,
          end.detail ?? '',
          turnId
        );
        return;
      }
      let occurrence: number | null = null;
      if (anchor.sha256) {
        const meta = db.prepare('SELECT session_id, generation FROM turns WHERE id = ?').get(turnId) as
          | { session_id: number | bigint; generation: number | bigint }
          | undefined;
        if (meta) {
          const prior = db
            .prepare(
              'SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND generation = ? AND rolled_back_at IS NULL AND assistant_sha256 = ? AND id < ?'
            )
            .get(Number(meta.session_id), Number(meta.generation), anchor.sha256, turnId) as { n: number | bigint };
          occurrence = Number(prior.n) + 1;
        }
      }
      db.prepare(
        'UPDATE turns SET outcome = ?, ended_at = ?, detail = ?, acp_message_id = ?, assistant_sha256 = ?, assistant_occurrence = ? WHERE id = ?'
      ).run(end.outcome, end.at, end.detail ?? '', anchor.messageId, anchor.sha256 ?? null, occurrence, turnId);
    });
  }

  /** Resolve how to rewind `key` to before `targetSeq` within `generation`. */
  planRewind(key: string, targetSeq: number, generation: number): HistoryRewindPlan {
    if (!this.db) return { ok: false, reason: 'no-session' };
    const session = this.findSession(key);
    if (!session) return { ok: false, reason: 'no-session' };
    const db = this.db;
    const target = db
      .prepare('SELECT id, seq, generation, rolled_back_at FROM turns WHERE session_id = ? AND seq = ?')
      .get(session.id, targetSeq) as
      | { id: number | bigint; seq: number | bigint; generation: number | bigint; rolled_back_at: number | bigint | null }
      | undefined;
    if (!target) return { ok: false, reason: 'not-found' };
    if (Number(target.generation) !== generation) return { ok: false, reason: 'wrong-generation' };
    if (target.rolled_back_at !== null && target.rolled_back_at !== undefined) {
      return { ok: false, reason: 'already-rolled-back' };
    }
    const userText = this.turnUserText(session.id, Number(target.id));
    const prev = db
      .prepare(
        `SELECT seq, acp_message_id, assistant_sha256, assistant_occurrence
         FROM turns
         WHERE session_id = ? AND generation = ? AND rolled_back_at IS NULL AND seq < ?
         ORDER BY seq DESC LIMIT 1`
      )
      .get(session.id, generation, targetSeq) as
      | {
          seq: number | bigint;
          acp_message_id: string | null;
          assistant_sha256: string | null;
          assistant_occurrence: number | bigint | null;
        }
      | undefined;
    if (!prev) return { ok: true, kind: 'clear', turn: targetSeq, generation, userText };
    if (!prev.acp_message_id) return { ok: false, reason: 'no-anchor', prevTurn: Number(prev.seq) };
    return {
      ok: true,
      kind: 'truncate',
      turn: targetSeq,
      generation,
      prevTurn: Number(prev.seq),
      anchor: anchorFromRow(prev),
      userText,
    };
  }

  /** Resolve the truncated-fork anchor for `/fork <N>` (keeping through turn N inclusive). */
  forkPointForTurn(key: string, targetSeq: number, generation: number): HistoryForkPointResult {
    if (!this.db) return { ok: false, reason: 'no-session' };
    const session = this.findSession(key);
    if (!session) return { ok: false, reason: 'no-session' };
    const row = this.db
      .prepare(
        'SELECT seq, generation, rolled_back_at, acp_message_id, assistant_sha256, assistant_occurrence FROM turns WHERE session_id = ? AND seq = ?'
      )
      .get(session.id, targetSeq) as
      | {
          seq: number | bigint;
          generation: number | bigint;
          rolled_back_at: number | bigint | null;
          acp_message_id: string | null;
          assistant_sha256: string | null;
          assistant_occurrence: number | bigint | null;
        }
      | undefined;
    if (!row) return { ok: false, reason: 'not-found' };
    if (Number(row.generation) !== generation) return { ok: false, reason: 'wrong-generation' };
    if (row.rolled_back_at !== null && row.rolled_back_at !== undefined) {
      return { ok: false, reason: 'already-rolled-back' };
    }
    if (!row.acp_message_id) return { ok: false, reason: 'no-anchor' };
    return { ok: true, turn: Number(row.seq), anchor: anchorFromRow(row) };
  }

  /** Whether `targetSeq` in `generation` is currently a valid rewind target. */
  canRewindTurn(key: string, targetSeq: number, generation: number): boolean {
    return this.planRewind(key, targetSeq, generation).ok;
  }

  /** Most recent rewindable person turns in `generation`, newest first (at most `limit`). */
  listRewindableTurns(key: string, generation: number, limit = 8): HistoryRewindCandidate[] {
    if (!this.db) return [];
    const session = this.findSession(key);
    if (!session) return [];
    const rows = this.db
      .prepare(
        `SELECT id, seq, trigger, started_at, acp_message_id
         FROM turns
         WHERE session_id = ? AND generation = ? AND rolled_back_at IS NULL
         ORDER BY seq ASC`
      )
      .all(session.id, generation) as Array<{
      id: number | bigint;
      seq: number | bigint;
      trigger: string;
      started_at: number | bigint;
      acp_message_id: string | null;
    }>;
    const rewindable: HistoryRewindCandidate[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const prev = i > 0 ? rows[i - 1] : undefined;
      if (prev && !prev.acp_message_id) continue;
      if (row.trigger !== 'person') continue;
      const text = this.turnUserText(session.id, Number(row.id));
      rewindable.push({ turn: Number(row.seq), at: Number(row.started_at), text });
    }
    return rewindable.slice(-Math.max(1, limit)).reverse();
  }

  /** Soft-mark turns `seq >= fromSeq` in `generation` as rolled back; returns how many rows were marked. */
  markTurnsRolledBack(key: string, generation: number, fromSeq: number, at: number): number {
    return (
      this.guard('rewind', () => {
        const session = this.findSession(key);
        if (!session) return 0;
        const res = this.requireDb()
          .prepare(
            'UPDATE turns SET rolled_back_at = ? WHERE session_id = ? AND generation = ? AND seq >= ? AND rolled_back_at IS NULL'
          )
          .run(at, session.id, generation, fromSeq);
        return Number(res.changes);
      }) ?? 0
    );
  }

  private turnUserText(sessionId: number, turnId: number): string {
    const rows = this.requireDb()
      .prepare("SELECT text FROM messages WHERE session_id = ? AND turn = ? AND role = 'user' ORDER BY id ASC")
      .all(sessionId, turnId) as Array<{ text: string }>;
    return rows.map((r) => stripAttachmentNote(String(r.text ?? ''))).join('\n');
  }

  /** The title a conversation was renamed to, once the namer knows it. */
  setTitle(key: string, title: string): void {
    this.guard('title', () => {
      this.db?.prepare('UPDATE sessions SET title = ? WHERE key = ?').run(title, key);
    });
  }

  /**
   * Fold one web UI transcript in, once. `source` names the file (instance + topic id); a
   * second call with the same source is a no-op, which is what makes the startup import
   * idempotent even though the transcript files are rewritten every few seconds.
   *
   * One transaction per transcript: a process that dies halfway leaves no half-imported
   * topic, and the next start does it again. Answers how many rows it took, which is fewer than
   * it was given when the conversation was already being recorded (see below).
   */
  importSession(
    source: string,
    meta: HistorySessionMeta,
    messages: HistoryMessage[]
  ): { status: 'imported' | 'skipped'; messages: number } {
    const db = this.db;
    const skipped = { status: 'skipped' as const, messages: 0 };
    if (!db) return skipped;
    try {
      const done = db.prepare('SELECT 1 AS yes FROM imported WHERE source = ?').get(source);
      if (done) return skipped;
      // A conversation the library already has is the live recorder's, and its transcript repeats
      // it. The import runs at startup, before anything is recorded, so on the first start with a
      // library no topic is here yet and every transcript is taken whole; on any later start, a
      // transcript not yet taken belongs to a topic opened since — recorded live from its first
      // message. Until 2026-11-06 it was taken anyway: 94 conversations on the live gateway held a
      // second copy of themselves (10,087 rows), which doubled search hits and the messages a
      // review counted. Cutting at the first live row's time is not enough: the web UI stamps a
      // message when it arrives, the recorder when its turn starts, so the prompt still doubled.
      const take = this.findSession(meta.key) ? [] : messages;
      db.exec('BEGIN');
      try {
        const id = take.length > 0 ? this.upsertSession(meta) : this.findSession(meta.key)?.id;
        for (const msg of take) this.insertMessage(id!, msg);
        // Recorded even when nothing was taken, so the file is not compared again on every start.
        db.prepare('INSERT INTO imported (source, at, session_id, messages) VALUES (?, ?, ?, ?)').run(
          source,
          Date.now(),
          id ?? 0,
          take.length
        );
        db.exec('COMMIT');
        this.lockDown();
        return take.length > 0 ? { status: 'imported', messages: take.length } : skipped;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } catch (e) {
      this.log(`[history] could not import ${source}: ${e instanceof Error ? e.message : e}`);
      return skipped;
    }
  }

  /** Whether this transcript file was already imported. */
  imported(source: string): boolean {
    try {
      return this.db?.prepare('SELECT 1 AS yes FROM imported WHERE source = ?').get(source) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Keyword search over every recorded turn. Scheduled results sort after everything else
   * (the trap Hermes hit: a noisy every-minute task buries the conversation someone is
   * looking for), then by BM25, then newest first. Tool calls are left out unless asked for
   * (HistorySearchOptions.tools).
   */
  search(query: string, opts: HistorySearchOptions = {}): HistoryHit[] {
    const db = this.requireDb();
    const terms = queryTerms(query);
    const match = ftsQuery(terms.fts);
    if (!match && terms.single.length === 0) {
      throw new Error('search needs a word to look for');
    }
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (match) {
      where.push('messages_fts MATCH ?');
      params.push(match);
    }
    where.push("m.kind != 'review'");
    if (!opts.tools) where.push("m.role != 'tool'");
    if (opts.agent) {
      where.push('s.agent = ?');
      params.push(opts.agent);
    }
    hiddenAgentsClause(opts.hideAgents, where, params);
    if (opts.days !== undefined && opts.days > 0) {
      where.push('m.ts >= ?');
      params.push(Date.now() - opts.days * 86_400_000);
    }
    for (const term of terms.single) {
      where.push("m.text LIKE ? ESCAPE '\\'");
      params.push(likePattern(term));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_SEARCH_LIMIT, 100));
    params.push(limit);
    const sql = `
      SELECT m.id AS message, m.ts AS ts, m.role AS role, m.kind AS kind, m.text AS text,
             s.id AS session, s.title AS title, s.agent AS agent, s.platform AS platform
      FROM ${match ? 'messages_fts JOIN messages m ON m.id = messages_fts.rowid' : 'messages m'}
      JOIN sessions s ON s.id = m.session_id
      LEFT JOIN turns t ON t.id = m.turn
      WHERE ${[...where, '(t.id IS NULL OR t.rolled_back_at IS NULL)'].join(' AND ')}
      ORDER BY CASE WHEN m.kind = 'schedule' THEN 1 ELSE 0 END,
               ${match ? 'bm25(messages_fts),' : ''} m.ts DESC
      LIMIT ?`;
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const wanted = [...terms.fts, ...terms.single];
    return rows.map((row) => ({
      session: Number(row.session),
      message: Number(row.message),
      at: iso(Number(row.ts)),
      title: String(row.title ?? ''),
      agent: String(row.agent ?? ''),
      platform: String(row.platform ?? ''),
      kind: String(row.kind ?? ''),
      role: String(row.role ?? ''),
      excerpt: excerpt(String(row.text ?? ''), wanted),
    }));
  }

  /**
   * Every agent id the library has recorded, sorted. For a search that named an agent it does not
   * know: the filter is an exact match, and a bare `ag` for `ag@uniagent` used to be answered with
   * the "the library only holds what went through this gateway" note — as if the history were
   * missing rather than the spelling.
   */
  agents(): string[] {
    const rows = this.requireDb()
      .prepare("SELECT DISTINCT agent FROM sessions WHERE kind != 'review' AND agent != '' ORDER BY agent")
      .all() as Array<{ agent: string }>;
    return rows.map((row) => String(row.agent));
  }

  /**
   * One conversation: all of it, a window around one message, or the rows a filter selects.
   *
   * `around` is the old window (`--around`/`--window`) and is refused beside the filters, which
   * define a selection of their own. Without a filter the answer is exactly what it has always
   * been — same rows, same fields — because `sessions read <id>` must not change under anyone.
   */
  read(sessionRef: string, opts: HistoryReadOptions = {}): HistoryReadResult {
    // Counted: the result's session is what `sessions read` prints, count included.
    const session = this.findSession(sessionRef, true);
    if (!session) throw new Error(`no conversation "${sessionRef}"; \`fleetherd sessions list\` shows the ids`);
    if (opts.around !== undefined) {
      if (hasReadFilter(opts)) {
        throw new Error('--around reads a window of its own; drop it to use --role/--turn/--turns/--since/--grep/--tail');
      }
      return this.readWindow(session, opts);
    }
    if (!hasReadFilter(opts)) return this.readAll(session);
    return this.readFiltered(session, opts);
  }

  /**
   * One turn as the library recorded it — the record an update card points at when its quote was
   * cut. The card carries at most CARD_ITEM_CHARS of an error; the turn keeps the whole message the
   * failure was thrown with, which is the only copy of it anywhere.
   *
   * Undefined when there is no such turn to show: the conversation has no turns at all (nothing has
   * run there yet), or `done` found none that ended normally. A turn NUMBER that names no turn
   * still throws, like `read` — that is a wrong request, not an answer with nothing in it.
   */
  turnRecord(key: string, which: string, current?: HistoryReadOptions['current']): HistoryTurnRow | undefined {
    const session = this.findSession(key);
    if (!session) throw new Error(`no conversation "${key}"; \`fleetherd sessions list\` shows the ids`);
    // `turnScope` throws for a conversation with no turns at all, which for a sub-agent topic just
    // means nothing has run yet — an empty answer, not a broken request.
    if (this.turnCount(session) === 0) return undefined;
    const id = this.turnScope(session, { turn: which, current })?.ids[0];
    if (id === undefined) return undefined;
    const row = this.requireDb()
      .prepare('SELECT seq, agent, started_at, ended_at, outcome, detail FROM turns WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row && turnRow(row);
  }

  /**
   * The newest turn somebody asked for: not a `background` one, which an agent runs by itself after
   * its reply. A reader of `done` compares the two, to tell a reply from what was asked after it.
   */
  lastAskedTurn(key: string): HistoryTurnRow | undefined {
    const session = this.findSession(key);
    if (!session) return undefined;
    const row = this.requireDb()
      .prepare(
        "SELECT seq, agent, started_at, ended_at, outcome, detail FROM turns WHERE session_id = ? AND trigger != 'background' AND rolled_back_at IS NULL ORDER BY seq DESC LIMIT 1"
      )
      .get(session.id) as Record<string, unknown> | undefined;
    return row && turnRow(row);
  }

  /**
   * One turn's full stored agent reply (by 1-based `seq` or `'last'`), capped at `READ_CHAR_BUDGET`.
   * Returns undefined when the database, conversation, or turn is absent (including rolled-back turns).
   */
  turnReply(key: string, which: number | 'last' = 'last'): HistoryTurnReply | undefined {
    if (!this.db) return undefined;
    return this.guard('turn reply', () => {
      const session = this.findSession(key);
      if (!session) return undefined;
      const db = this.requireDb();
      let row: Record<string, unknown> | undefined;
      if (which === 'last') {
        row = db
          .prepare(
            'SELECT id, seq, agent, started_at, ended_at, outcome, detail FROM turns WHERE session_id = ? AND rolled_back_at IS NULL ORDER BY seq DESC LIMIT 1'
          )
          .get(session.id) as Record<string, unknown> | undefined;
      } else {
        if (!Number.isInteger(which) || which < 1) return undefined;
        row = db
          .prepare(
            'SELECT id, seq, agent, started_at, ended_at, outcome, detail FROM turns WHERE session_id = ? AND seq = ? AND rolled_back_at IS NULL'
          )
          .get(session.id, which) as Record<string, unknown> | undefined;
      }
      if (!row) return undefined;
      const msgs = db
        .prepare(
          "SELECT text FROM messages WHERE session_id = ? AND turn = ? AND role = 'agent' ORDER BY ts ASC, id ASC"
        )
        .all(session.id, Number(row.id)) as Array<{ text: string }>;
      const rawText = msgs.map((m) => String(m.text ?? '')).join('\n\n');
      const truncated = rawText.length >= READ_CHAR_BUDGET;
      const text = rawText.length > READ_CHAR_BUDGET ? rawText.slice(0, READ_CHAR_BUDGET) : rawText;
      return {
        turnSeq: Number(row.seq),
        agent: String(row.agent ?? ''),
        startedAt: Number(row.started_at ?? 0),
        ...(row.ended_at !== null && row.ended_at !== undefined ? { endedAt: Number(row.ended_at) } : {}),
        ...(typeof row.outcome === 'string' && row.outcome ? { outcome: row.outcome } : {}),
        detail: String(row.detail ?? ''),
        text,
        truncated,
      };
    });
  }

  /**
   * The whole conversation, oldest first, bounded by rows and characters, with each run of tool
   * calls folded into one line (see ToolRunFolder) — the 500-row bound counts the folded rows.
   */
  private readAll(session: HistorySessionRow): HistoryReadResult {
    const { rows: folded, scanned } = this.foldingScan(
      {
        select: `SELECT m.id AS id, m.ts AS ts, m.role AS role, m.kind AS kind, ${foldTextColumn('m.')} AS text,
                 m.turn AS turn_ref FROM messages m LEFT JOIN turns t ON t.id = m.turn`,
        where: ['m.session_id = ?', '(t.id IS NULL OR t.rolled_back_at IS NULL)'],
        params: [session.id],
        order: OLDEST_FIRST,
      },
      READ_ALL_LIMIT
    );
    const more = scanned || folded.length > READ_ALL_LIMIT;
    const picked = folded.slice(0, READ_ALL_LIMIT);
    const { messages, dropped } = capRead(picked.map(messageRow));
    const wasFolded = anyFolded(picked.slice(0, messages.length));
    const cut = cutAt(more, READ_ALL_LIMIT, dropped);
    const note = readAllNote(more, dropped, wasFolded);
    return withCut({ session, messages, ...(note ? { note } : {}) }, cut, wasFolded);
  }

  /** Messages on both sides of one id (`--around`), oldest first. */
  private readWindow(session: HistorySessionRow, opts: HistoryReadOptions): HistoryReadResult {
    const db = this.requireDb();
    const around = opts.around;
    if (around === undefined) throw new Error('--around needs a message id');
    const anchor = db
      .prepare(
        'SELECT m.id AS id, m.ts AS ts FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.id = ? AND m.session_id = ? AND (t.id IS NULL OR t.rolled_back_at IS NULL)'
      )
      .get(around, session.id) as { id: number; ts: number } | undefined;
    if (!anchor) throw new Error(`message ${around} is not in conversation ${session.id}`);
    const window = Math.max(0, Math.min(opts.window ?? 10, 100));
    const before = db
      .prepare(
        'SELECT m.id, m.ts, m.role, m.kind, m.text FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.session_id = ? AND (t.id IS NULL OR t.rolled_back_at IS NULL) AND (m.ts < ? OR (m.ts = ? AND m.id <= ?)) ORDER BY m.ts DESC, m.id DESC LIMIT ?'
      )
      .all(session.id, anchor.ts, anchor.ts, anchor.id, window + 1) as Array<Record<string, unknown>>;
    const after = db
      .prepare(
        'SELECT m.id, m.ts, m.role, m.kind, m.text FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.session_id = ? AND (t.id IS NULL OR t.rolled_back_at IS NULL) AND (m.ts > ? OR (m.ts = ? AND m.id > ?)) ORDER BY m.ts, m.id LIMIT ?'
      )
      .all(session.id, anchor.ts, anchor.ts, anchor.id, window) as Array<Record<string, unknown>>;
    const all = [...before.reverse().map(messageRow), ...after.map(messageRow)];
    const { messages, dropped } = capRead(all);
    const cut = cutOf(undefined, dropped);
    return {
      session,
      messages,
      ...(dropped > 0
        ? { note: `${dropped} message(s) of this window were left out to keep the answer under ${READ_CHAR_BUDGET} characters; narrow --window.` }
        : {}),
      ...(cut ? { truncated: cut } : {}),
    };
  }

  /**
   * The filtered read: role, turn selection, watermark and text, combined with AND. Every row it
   * returns carries its turn's number, outcome and agent, because a filtered answer is about the
   * shape of the work, not just the words.
   *
   * Direction matters, and it follows what the filter is FOR. A turn/tail/turns/limit read is a
   * TAIL: when a bound cuts it, the newest rows are the ones worth keeping, so the cut is made from
   * the oldest end and the note says so. A `--since` read is a HEAD: it resumes from a watermark, so
   * the earliest rows after it are the ones the next read continues from, and the note names the
   * id to pass back — with `--limit`, it is a page of n rows, and the note says whether more follow.
   * A role/grep read of the whole conversation also keeps the oldest and drops later, like `readAll`.
   *
   * A since read orders by `id`, not by time. The cursor IS an id, and rows are not guaranteed to
   * arrive in time order: a web UI transcript imported later has high ids and old timestamps, so
   * ordering by (ts, id) while resuming by id skips rows on one page and repeats them on the
   * next. `--since` and the tail filters are therefore refused together — they read in opposite
   * directions, and one cursor cannot serve both.
   */
  private readFiltered(session: HistorySessionRow, opts: HistoryReadOptions): HistoryReadResult {
    assertSinceDirection(opts);
    const scope = this.turnScope(session, opts);
    // A selection that matches no turn is an answer, not an error: `--turn done` right after
    // `/new` is a legitimate question with nothing to show yet. The note says why.
    if (scope?.ids.length === 0) {
      return { session, messages: [], ...(scope.note ? { note: scope.note } : {}) };
    }
    const { where, params } = this.readWhere(session, opts, scope?.ids);
    const { tail, limit, head, newestFirst } = readDirection(opts);
    // A since read must be in the cursor's own coordinate system (see above); everything else
    // keeps the order it has always had.
    const order = head ? BY_ID : newestFirst ? NEWEST_FIRST : OLDEST_FIRST;
    const fold = foldsTools(opts);
    const cap = tail ?? limit;
    const { messages, more, dropped, resumeFrom: last, folded } = this.selectFiltered(where, params, {
      cap,
      newestFirst,
      order,
      fold,
      head,
    });
    // Where a since read continues from: the newest row it actually kept, after any cut — the
    // last call of a folded run, not its first, or the next page would repeat the run.
    const resumeFrom = head ? last : undefined;
    const shown = cap ?? READ_ALL_LIMIT;
    const notes = [scope?.note, readNote(more, dropped, newestFirst, shown, resumeFrom), folded ? FOLD_NOTE : undefined].filter(
      (n): n is string => n !== undefined
    );
    const cut = cutAt(more, firstCap([tail, limit]), dropped);
    const answer: HistoryReadResult = { session, messages, ...(notes.length > 0 ? { note: notes.join(' ') } : {}) };
    return withCut(answer, cut, folded);
  }

  /**
   * Run the filtered query, fold its tool runs when the read does (foldsTools), and cut it from
   * the end the filter is about (see readFiltered). A folding read cannot let SQL apply the row
   * bound — the bound counts folded rows — so it reads until it has enough folded rows (foldingScan)
   * and bounds after.
   *
   * A `head` read with a cap (`--since` with `--limit`) reads one row past it: reaching the cap is
   * how many rows the caller asked for, but whether more follow is what tells it to read on.
   */
  private selectFiltered(
    where: string[],
    params: Array<string | number>,
    how: { cap: number | undefined; newestFirst: boolean; order: ReadOrder; fold: boolean; head: boolean }
  ): { messages: HistoryReadMessage[]; more: boolean; dropped: number; resumeFrom?: number; folded: boolean } {
    const { cap, newestFirst, order, fold, head } = how;
    const page = head && cap !== undefined;
    const bound = cap === undefined ? READ_ALL_LIMIT + 1 : page ? cap + 1 : cap;
    const select = `
      SELECT m.id AS id, m.ts AS ts, m.role AS role, m.kind AS kind,
             ${fold ? foldTextColumn('m.') : 'm.text'} AS text,
             m.turn AS turn_ref, t.seq AS turn_seq, t.outcome AS turn_outcome, t.agent AS turn_agent
      FROM messages m
      LEFT JOIN turns t ON t.id = m.turn`;
    let rows: Array<Record<string, unknown>>;
    let scanned = false;
    if (fold) {
      const scan = this.foldingScan({ select, where, params, order }, bound);
      rows = scan.rows.slice(0, bound);
      scanned = scan.scanned;
    } else {
      rows = this.requireDb()
        .prepare(`${select} WHERE ${where.join(' AND ')} ORDER BY ${order.by} LIMIT ?`)
        .all(...params, bound) as Array<Record<string, unknown>>;
    }
    // A cap the caller asked for (`--tail`, `--limit`) is exactly how many rows it wanted, so
    // reaching it is not a cut worth a note — except on a page of a forward read (see above).
    // Otherwise only the default 500-row bound is reported.
    const limit = cap ?? READ_ALL_LIMIT;
    const more = (cap === undefined || page) && (scanned || rows.length > limit);
    let picked = more ? rows.slice(0, limit) : rows;
    if (newestFirst) picked = picked.reverse();
    const selected = picked.map((row) => ({ row, message: readMessageRow(row) }));
    const cut = newestFirst ? capTail(selected.map((s) => s.message)) : capRead(selected.map((s) => s.message));
    const keptRows = newestFirst ? selected.slice(selected.length - cut.messages.length) : selected.slice(0, cut.messages.length);
    const lastRow = keptRows[keptRows.length - 1]?.row;
    return {
      messages: cut.messages,
      more,
      dropped: cut.dropped,
      ...(lastRow ? { resumeFrom: Number(lastRow.last_id ?? lastRow.id) } : {}),
      folded: anyFolded(keptRows.map((k) => k.row)),
    };
  }

  /**
   * The folded rows of a folding read: enough of them for a read bounded at `want`, read in growing
   * batches rather than all READ_FOLD_SCAN rows at once.
   *
   * Why batches: the bound counts folded rows, so SQL cannot apply it, and scanning the whole cap
   * meant `task-read`'s default ten rows read 20,001 rows of a long topic — 44 ms on a 10k-row
   * conversation, against 1.8 ms this way (measured 2026-11-07). The scan stops once it holds MORE
   * than `want` folded rows: the run the last batch ended in may go on past it, but a run is closed
   * by the row after it, so every folded row before the last is final and the first `want` are
   * exactly what the whole scan would have folded. A batch that comes back short is the whole
   * selection; READ_FOLD_SCAN still bounds the total, and `scanned` says it was reached.
   *
   * Each batch starts strictly after the last row of the one before, in the read's own order
   * (ReadOrder.after), not at an OFFSET: SQLite implements OFFSET by stepping through every row it
   * skips, join and all, so each batch would walk every row of the batches before it again.
   */
  private foldingScan(
    query: { select: string; where: string[]; params: Array<string | number>; order: ReadOrder },
    want: number
  ): { rows: Array<Record<string, unknown>>; scanned: boolean } {
    const db = this.requireDb();
    const { select, where, params, order } = query;
    const sql = (resume: boolean): string =>
      `${select} WHERE ${[...where, ...(resume ? [order.after] : [])].join(' AND ')} ORDER BY ${order.by} LIMIT ?`;
    const first = db.prepare(sql(false));
    let next: ReturnType<Database['prepare']> | undefined;
    // Folded as the rows arrive, not once per batch over everything read so far: folding a run sorts
    // it, and a long run would be sorted again for every batch it spans.
    const folder = new ToolRunFolder();
    let read = 0;
    let last: Record<string, unknown> | undefined;
    let batch = Math.max(FOLD_FIRST_BATCH, want * FOLD_ROWS_PER_ROW);
    for (;;) {
      // One row past the cap, only to learn that the cap was reached; it is not folded.
      const take = Math.min(batch, READ_FOLD_SCAN + 1 - read);
      const got = (
        last ? (next ??= db.prepare(sql(true))).all(...params, ...order.key(last), take) : first.all(...params, take)
      ) as Array<Record<string, unknown>>;
      for (const row of got) if (read++ < READ_FOLD_SCAN) folder.add(row);
      last = got[got.length - 1] ?? last;
      const scanned = read > READ_FOLD_SCAN;
      if (got.length < take || scanned || folder.count > want) return { rows: folder.finish(), scanned };
      batch *= 4;
    }
  }

  /** The WHERE a filtered read selects, and its parameters. Split out to keep readFiltered short. */
  private readWhere(
    session: HistorySessionRow,
    opts: HistoryReadOptions,
    turnIds: number[] | undefined
  ): { where: string[]; params: Array<string | number> } {
    const db = this.requireDb();
    const where = ['m.session_id = ?', '(t.id IS NULL OR t.rolled_back_at IS NULL)'];
    const params: Array<string | number> = [session.id];
    if (opts.role) {
      where.push('m.role = ?');
      params.push(opts.role);
    }
    if (opts.grep) {
      where.push("m.text LIKE ? ESCAPE '\\'");
      params.push(likePattern(opts.grep));
    }
    if (turnIds) {
      where.push(`m.turn IN (${turnIds.map(() => '?').join(', ')})`);
      params.push(...turnIds);
    }
    if (opts.since !== undefined) {
      const exists = db
        .prepare(
          `SELECT 1 AS yes FROM messages m
           LEFT JOIN turns t ON t.id = m.turn
           WHERE m.id = ? AND m.session_id = ? AND (t.id IS NULL OR t.rolled_back_at IS NULL)`
        )
        .get(opts.since, session.id);
      if (!exists) throw new Error(`message ${opts.since} is not in conversation ${session.id}`);
      where.push('m.id > ?');
      params.push(opts.since);
    }
    return { where, params };
  }

  /**
   * Which turns a read selects, as ids — or undefined when it selects every turn (no turn filter).
   * A selected set may be empty, with a note saying why; an id or number that names no turn still
   * throws, because that is a wrong request rather than an answer with nothing in it.
   */
  private turnScope(session: HistorySessionRow, opts: HistoryReadOptions): TurnSelection | undefined {
    if (opts.turn === undefined && opts.turns === undefined) return undefined;
    if (opts.turn !== undefined && opts.turns !== undefined) {
      throw new Error('--turn and --turns select turns in different ways; use one');
    }
    const count = this.turnCount(session);
    if (count === 0) {
      // `done` asks what it last answered, and `--reply` is that same selection: a conversation
      // with no turns has not answered yet, which is an empty answer with a note — the shape
      // `doneTurn` already gives after `/new`. `last` and a turn number name a turn that must
      // exist, so those still throw.
      if (opts.turn === 'done') {
        return { ids: [], note: `no turn of conversation ${session.id} has ended normally yet — nothing to reply with` };
      }
      throw new Error(
        `conversation ${session.id} has no recorded turns — it predates turn tracking; read it without --turn`
      );
    }
    if (opts.turns !== undefined) return this.lastTurns(session, opts.turns, count);
    const which = opts.turn ?? '';
    if (which === 'last') return this.lastTurn(session);
    if (which === 'done') return this.doneTurn(session, opts.current);
    return this.numberedTurn(session, which, count);
  }

  private turnCount(session: HistorySessionRow): number {
    return Number(
      (
        this.requireDb()
          .prepare('SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND rolled_back_at IS NULL')
          .get(session.id) as { n: number | bigint }
      ).n
    );
  }

  /** The newest `asked` turns, capped at 100 with a note when the cap actually dropped turns. */
  private lastTurns(session: HistorySessionRow, asked: number, count: number): TurnSelection {
    const db = this.requireDb();
    const n = Math.max(1, Math.min(asked, 100));
    const ids = (
      db
        .prepare('SELECT id FROM turns WHERE session_id = ? AND rolled_back_at IS NULL ORDER BY seq DESC LIMIT ?')
        .all(session.id, n) as Array<{ id: number | bigint }>
    )
      .map((r) => Number(r.id))
      .reverse();
    // Said rather than refused: 150 turns is a reasonable thing to ask for, and the newest 100
    // are the half an agent reads first anyway. Only when the cap really dropped turns — a
    // three-turn conversation asked for 150 shows all three, and a note about 100 would be false.
    return {
      ids,
      ...(count > n ? { note: `--turns takes at most ${n}; the newest ${n} are shown.` } : {}),
    };
  }

  private lastTurn(session: HistorySessionRow): TurnSelection {
    const row = this.requireDb()
      .prepare('SELECT id FROM turns WHERE session_id = ? AND rolled_back_at IS NULL ORDER BY seq DESC LIMIT 1')
      .get(session.id) as { id: number | bigint } | undefined;
    if (!row) throw new Error(`conversation ${session.id} has no recorded turns`);
    return { ids: [Number(row.id)] };
  }

  /**
   * The last turn that ended normally and said something: an agent goes on by itself after its reply
   * (a background task ends, it runs a tool), and such a turn often says nothing. When none said
   * anything it is the one that ended last, with a note.
   */
  private doneTurn(
    session: HistorySessionRow,
    current: HistoryReadOptions['current']
  ): TurnSelection {
    const db = this.requireDb();
    // Scoped to the conversation's CURRENT context — the agent bound now and the generation
    // `/new`/`/cd` last set, which the daemon passes in (see HistoryReadOptions.current).
    // Inferring it from the newest turn row is wrong exactly after `/new`: that row still
    // belongs to the generation the person just discarded, so "the last turn that ended
    // normally" would reach back past the reset. (Explicit turn numbers and --turns still
    // reach the older ones, because those ask for a turn rather than for "the last one".)
    const newest = db
      .prepare('SELECT agent, generation FROM turns WHERE session_id = ? AND rolled_back_at IS NULL ORDER BY seq DESC LIMIT 1')
      .get(session.id) as { agent: string; generation: number | bigint } | undefined;
    if (!newest) throw new Error(`conversation ${session.id} has no recorded turns`);
    const live = current?.(session.key);
    const agent = live?.agent ?? newest.agent;
    const generation = live?.generation ?? Number(newest.generation);
    const ended = db
      .prepare(
        // By end, not start: a background turn can begin and end inside a longer one.
        "SELECT id, seq FROM turns WHERE session_id = ? AND agent = ? AND generation = ? AND outcome = 'done' AND rolled_back_at IS NULL ORDER BY ended_at DESC, seq DESC"
      )
      .all(session.id, agent, generation) as Array<{ id: number | bigint; seq: number | bigint }>;
    const newestEnd = ended[0];
    if (!newestEnd) {
      // Nothing has finished here yet — a fresh `/new` is the normal case. An empty answer with
      // this note tells the agent that, where an error would read as a broken request.
      const behind =
        Number(newest.generation) !== generation
          ? `; the newest recorded turn is from generation ${Number(newest.generation)}`
          : '';
      return {
        ids: [],
        note: `no turn of conversation ${session.id} has ended normally for agent ${agent} in generation ${generation} yet${behind}`,
      };
    }
    const words = db.prepare("SELECT 1 AS yes FROM messages WHERE session_id = ? AND turn = ? AND role = 'agent' LIMIT 1");
    const spoke = ended.find((t) => words.get(session.id, t.id) !== undefined);
    if (spoke) return { ids: [Number(spoke.id)] };
    return {
      ids: [Number(newestEnd.id)],
      note: `no turn of conversation ${session.id} that ended normally for agent ${agent} in generation ${generation} said anything; turn ${Number(newestEnd.seq)} ended last`,
    };
  }

  private numberedTurn(session: HistorySessionRow, which: string, count: number): TurnSelection {
    const seq = Number(which);
    if (!Number.isInteger(seq) || seq < 1) {
      throw new Error(`--turn takes last, done, or a turn number (1 = the first), got ${JSON.stringify(which)}`);
    }
    const row = this.requireDb()
      .prepare('SELECT id FROM turns WHERE session_id = ? AND seq = ? AND rolled_back_at IS NULL')
      .get(session.id, seq) as { id: number | bigint } | undefined;
    if (!row) throw new Error(`conversation ${session.id} has ${count} turn(s); there is no turn ${seq}`);
    return { ids: [Number(row.id)] };
  }

  /**
   * The most recently active conversations, newest first — the last `days` of them, or every one
   * when `all` is set, a page at a time when `before` names where the last page ended.
   *
   * The id tiebreak in the ORDER BY is what makes the cursor sound: two conversations last active
   * in the same millisecond would otherwise come back in an order SQLite is free to choose, and a
   * page boundary between them could repeat or drop one.
   */
  list(opts: HistoryListOptions = {}): HistorySessionRow[] {
    const db = this.requireDb();
    const days = opts.days !== undefined && opts.days > 0 ? opts.days : DEFAULT_LIST_DAYS;
    const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIST_LIMIT, 200));
    const where = ["s.kind != 'review'"];
    const params: Array<string | number> = [];
    if (!opts.all) {
      where.push('s.last_at >= ?');
      params.push(Date.now() - days * 86_400_000);
    }
    if (opts.before) {
      where.push('(s.last_at < ? OR (s.last_at = ? AND s.id < ?))');
      params.push(opts.before.lastAt, opts.before.lastAt, opts.before.id);
    } else if (opts.beforeId !== undefined) {
      const cursor = db
        .prepare('SELECT last_at, id FROM sessions WHERE id = ?')
        .get(opts.beforeId) as { last_at: number; id: number } | undefined;
      if (!cursor) throw new Error(`no conversation "${opts.beforeId}"; \`fleetherd sessions list\` shows the ids`);
      where.push('(s.last_at < ? OR (s.last_at = ? AND s.id < ?))');
      params.push(cursor.last_at, cursor.last_at, cursor.id);
    }
    hiddenAgentsClause(opts.hideAgents, where, params);
    params.push(limit);
    const rows = db
      .prepare(
        `SELECT s.*, (
           SELECT COUNT(*) FROM messages m
           LEFT JOIN turns t ON t.id = m.turn
           WHERE m.session_id = s.id AND (t.id IS NULL OR t.rolled_back_at IS NULL)
         ) AS messages
         FROM sessions s
         WHERE ${where.join(' AND ')}
         ORDER BY s.last_at DESC, s.id DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(sessionRow);
  }

  count(): number {
    if (this.cachedSessionCount !== undefined) return this.cachedSessionCount;
    const row = this.requireDb()
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind != 'review'")
      .get() as { n: number | bigint };
    this.cachedSessionCount = Number(row.n);
    return this.cachedSessionCount;
  }

  /**
   * One conversation's row by the key `conversations.json` uses, without reading its messages —
   * what the review sweep asks before deciding whether a quiet conversation is worth reviewing.
   */
  sessionOf(key: string): HistorySessionRow | undefined {
    try {
      return this.findSession(key);
    } catch {
      // No database: the sweep has nothing to read, and says so once at startup instead.
      return undefined;
    }
  }

  /** The last message a conversation's agent was given, by the key `conversations.json` uses. */
  lastAsked(key: string): string | undefined {
    const session = this.sessionOf(key);
    if (!session) return undefined;
    const row = this.requireDb()
      .prepare("SELECT text FROM messages WHERE session_id = ? AND role = 'user' ORDER BY ts DESC, id DESC LIMIT 1")
      .get(session.id) as { text: string } | undefined;
    return row?.text;
  }

  /**
   * Resolve a session reference (`#id`, `id`, key, or unambiguous 8-char short topic id).
   * Unlike `sessionOf`, ambiguity errors propagate so callers can ask for a fuller id.
   */
  resolveSession(ref: string): HistorySessionRow | undefined {
    if (!this.db) return undefined;
    return this.findSession(ref);
  }

  /**
   * What a review reads of one conversation: what the person and the agent said after the last
   * review's watermark, cut to a character budget, plus the facts the trigger needs — how many
   * messages the person sent in that span, and the id a review starts after next time — and the
   * tool calls that touched a skill.
   *
   * Tool calls are not in `messages`. Measured over 42 reviews on 2026-11-06, they were 76% of what
   * the reviewer was given and the person's own words 0.6%: the budget filled newest-first with
   * calls, and only 262 of the 577 messages the person sent in those spans reached the reviewer —
   * five reviews saw none. What the agent did is in its replies (every fact behind the five skills
   * those reviews created appeared there too), so the window is the conversation without them; the
   * calls that read or wrote a skill come separately, as `skillCalls`, because the prompt needs
   * those two facts and nothing else of the calls.
   *
   * Within the budget the person comes first: every message they sent is kept (each cut at
   * REVIEW_MESSAGE_CHARS), then the agent's replies newest-first in what is left, so a long
   * conversation loses its oldest replies rather than what the person asked or corrected.
   *
   * Scheduled turns and sub-agent turns are left out: they share a topic with a person's
   * conversation but are not what the person said. `review` rows are excluded for the same reason a
   * review is never reviewed. `background` output is kept — the agent said it in this conversation.
   */
  reviewWindow(key: string, afterId: number, maxChars: number): ReviewWindow | undefined {
    const db = this.requireDb();
    const session = this.findSession(key);
    if (!session) return undefined;
    const excluded = "m.kind NOT IN ('schedule', 'subagent', 'review')";
    const said = `${excluded} AND m.role NOT IN ('tool', 'error') AND (t.id IS NULL OR t.rolled_back_at IS NULL)`;
    const count = (sql: string): number =>
      Number((db.prepare(sql).get(session.id, afterId) as { n: number | bigint }).n);
    const total = count(
      `SELECT COUNT(*) AS n FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.session_id = ? AND m.id > ? AND ${said}`
    );
    const lastRow = db.prepare('SELECT MAX(id) AS id FROM messages WHERE session_id = ?').get(session.id) as
      | { id: number | bigint | null }
      | undefined;
    const userMessages = count(
      "SELECT COUNT(*) AS n FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.session_id = ? AND m.id > ? AND m.role = 'user' AND m.kind = 'normal' AND (t.id IS NULL OR t.rolled_back_at IS NULL)"
    );
    const rows = db
      .prepare(
        `SELECT m.id, m.ts, m.role, m.kind, m.text FROM messages m
         LEFT JOIN turns t ON t.id = m.turn
         WHERE m.session_id = ? AND m.id > ? AND ${said}
         ORDER BY m.ts DESC, m.id DESC LIMIT ?`
      )
      .all(session.id, afterId, REVIEW_WINDOW_ROWS) as Array<Record<string, unknown>>;
    const newestFirst = rows.map(messageRow).map((m) => ({ ...m, text: clipForReview(m.text) }));
    const kept = new Set<number>();
    let chars = 0;
    // The person's messages first, then the agent's, each newest-first; the newest row is always
    // kept, so a single oversized answer is still something to review.
    for (const role of ['user', 'agent']) {
      for (const message of newestFirst) {
        if (message.role !== role) continue;
        if (kept.size > 0 && chars + message.text.length > maxChars) break;
        kept.add(message.id);
        chars += message.text.length;
      }
    }
    const skillCalls = (
      db
        .prepare(
          `SELECT m.text FROM messages m
           LEFT JOIN turns t ON t.id = m.turn
           WHERE m.session_id = ? AND m.id > ? AND ${excluded} AND m.role = 'tool'
             AND (t.id IS NULL OR t.rolled_back_at IS NULL)
             AND (m.text LIKE '%skills/%' OR m.text LIKE '%Skill%' OR m.text LIKE '%"skill"%')
           ORDER BY m.id LIMIT ?`
        )
        .all(session.id, afterId, REVIEW_SKILL_CALLS) as Array<{ text: string }>
    ).map((r) => String(r.text));
    return {
      session,
      messages: newestFirst.filter((m) => kept.has(m.id)).reverse(),
      userMessages,
      lastMessageId: Number(lastRow?.id ?? afterId),
      dropped: total - kept.size,
      skillCalls,
    };
  }

  /**
   * File one review's result beside its session. A review whose result could not be written is
   * still a review — the raw answer is already in `messages` — so this is a guarded write like
   * every other one: a failure is logged and the sweep carries on.
   */
  recordReview(sessionId: number | undefined, record: HistoryReviewRecord): void {
    if (sessionId === undefined) return;
    this.guard('review result', () => {
      this.requireDb()
        .prepare(
          `INSERT INTO reviews
             (session_id, reviewed_key, reviewed_title, platform, channel, thread, outcome, changes, preferences, invalid, error, at, model, messages_read, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             reviewed_key = excluded.reviewed_key,
             reviewed_title = excluded.reviewed_title,
             platform = excluded.platform,
             channel = excluded.channel,
             thread = excluded.thread,
             outcome = excluded.outcome,
             changes = excluded.changes,
             preferences = excluded.preferences,
             invalid = excluded.invalid,
             error = excluded.error,
             at = excluded.at,
             model = excluded.model,
             messages_read = excluded.messages_read,
             duration_ms = excluded.duration_ms`
        )
        .run(
          sessionId,
          record.reviewedKey,
          record.reviewedTitle,
          record.platform,
          record.channel ?? '',
          record.thread ?? '',
          record.outcome,
          JSON.stringify(record.changes),
          JSON.stringify(record.preferences),
          JSON.stringify(record.invalid),
          record.error ?? '',
          record.at,
          record.model ?? null,
          record.messagesRead ?? null,
          record.durationMs ?? null
        );
    });
  }

  /**
   * The newest review sessions, each with the result it recorded when it recorded one.
   *
   * A review recorded before the `reviews` table existed has no row here: the caller reads its raw
   * answer (`reviewAnswer`) and says it is inferred. That is why `record` is optional rather than
   * back-filled — inventing which changes took effect would be a guess wearing a fact's clothes.
   */
  reviewSessions(limit = 50): HistoryReviewRow[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messages,
                r.session_id AS review_session, r.reviewed_key, r.reviewed_title,
                r.platform AS review_platform, r.channel AS review_channel, r.thread AS review_thread,
                r.outcome AS review_outcome, r.changes AS review_changes,
                r.preferences AS review_preferences, r.invalid AS review_invalid,
                r.error AS review_error, r.at AS review_at,
                r.model AS review_model, r.messages_read AS review_messages_read,
                r.duration_ms AS review_duration_ms
         FROM sessions s
         LEFT JOIN reviews r ON r.session_id = s.id
         WHERE s.kind = 'review'
         ORDER BY s.started_at DESC, s.id DESC
         LIMIT ?`
      )
      .all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const session = sessionRow(row);
      if (row.review_session === null || row.review_session === undefined) return { session };
      return { session, record: reviewRecordRow(row) };
    });
  }

  /**
   * The last thing the reviewer answered in one review session — the raw output an old review is
   * inferred from. A failed run has no agent row, so this is `undefined` there.
   */
  reviewAnswer(sessionId: number): string | undefined {
    const row = this.requireDb()
      .prepare("SELECT text FROM messages WHERE session_id = ? AND role = 'agent' ORDER BY id DESC LIMIT 1")
      .get(sessionId) as { text: string } | undefined;
    return row?.text;
  }

  // ── internals ────────────────────────────────────────────────────────────────
  private requireDb(): Database {
    if (!this.db) {
      throw new Error(`the conversation history database is unavailable${this.failure ? `: ${this.failure}` : ''}`);
    }
    return this.db;
  }

  /** Run a write, swallowing its failure into the log (see the class doc). */
  private guard<T>(what: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (e) {
      this.log(`[history] could not record ${what}: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
  }

  private upsertSession(meta: HistorySessionMeta): number {
    const db = this.requireDb();
    const row = db
      .prepare(
        `INSERT INTO sessions (key, platform, title, agent, host, cwd, kind, started_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           platform = CASE WHEN excluded.platform != '' THEN excluded.platform ELSE sessions.platform END,
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE sessions.title END,
           agent = CASE WHEN excluded.agent != '' THEN excluded.agent ELSE sessions.agent END,
           host = CASE WHEN excluded.host != '' THEN excluded.host ELSE sessions.host END,
           cwd = CASE WHEN excluded.cwd != '' THEN excluded.cwd ELSE sessions.cwd END,
           last_at = MAX(sessions.last_at, excluded.last_at)
         RETURNING id`
      )
      .get(
        meta.key,
        meta.platform,
        meta.title ?? '',
        meta.agent ?? '',
        meta.host ?? '',
        meta.cwd ?? '',
        meta.kind ?? 'normal',
        meta.at,
        meta.lastAt ?? meta.at
      ) as { id: number | bigint } | undefined;
    if (!row) throw new Error(`could not record conversation ${meta.key}`);
    this.cachedSessionCount = undefined;
    return Number(row.id);
  }

  private insertMessage(sessionId: number, msg: HistoryMessage): void {
    const db = this.requireDb();
    if (msg.call !== undefined) {
      // The same call again: the newer text replaces the older one, and the row keeps the time
      // the call started. Scoped to the turn too, so a harness that reuses ids across turns cannot
      // overwrite an older turn's record.
      const existing = db
        .prepare('SELECT id FROM messages WHERE session_id = ? AND call = ? AND turn IS ?')
        .get(sessionId, msg.call, msg.turn ?? null) as { id: number | bigint } | undefined;
      if (existing) {
        const id = Number(existing.id);
        db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(msg.text, id);
        db.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(id);
        db.prepare('INSERT INTO messages_fts (rowid, body) VALUES (?, ?)').run(id, indexText(msg.text));
        return;
      }
    }
    const res = db
      .prepare('INSERT INTO messages (session_id, ts, role, kind, text, turn, call) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sessionId, msg.ts, msg.role, msg.kind, msg.text, msg.turn ?? null, msg.call ?? null);
    const id = Number(res.lastInsertRowid);
    db.prepare('INSERT INTO messages_fts (rowid, body) VALUES (?, ?)').run(id, indexText(msg.text));
  }

  /** One conversation by its id (`42`, `#42`) or its key; `counted` adds its row count (see `messages`). */
  private findSession(ref: string, counted = false): HistorySessionRow | undefined {
    const db = this.requireDb();
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const count = counted
      ? ', (SELECT COUNT(*) FROM messages m LEFT JOIN turns t ON t.id = m.turn WHERE m.session_id = s.id AND (t.id IS NULL OR t.rolled_back_at IS NULL)) AS messages'
      : '';
    const isNumeric = /^#?\d+$/.test(trimmed);
    if (isNumeric) {
      const id = Number(trimmed.replace(/^#/, ''));
      const row = db
        .prepare(`SELECT s.*${count} FROM sessions s WHERE s.id = ?`)
        .get(id) as Record<string, unknown> | undefined;
      if (row) return sessionRow(row);
    } else {
      const row = db
        .prepare(`SELECT s.*${count} FROM sessions s WHERE s.key = ?`)
        .get(trimmed) as Record<string, unknown> | undefined;
      if (row) return sessionRow(row);
    }
    if (/^[0-9a-f]{8}$/i.test(trimmed)) {
      const suffix = trimmed.toLowerCase();
      const rows = db
        .prepare(`SELECT s.*${count} FROM sessions s WHERE lower(s.key) LIKE ? OR lower(s.key) LIKE ? ORDER BY s.last_at DESC, s.id DESC`)
        .all(`%#${suffix}`, `%/${suffix}`) as Array<Record<string, unknown>>;
      if (rows.length === 1) return sessionRow(rows[0]!);
      if (rows.length > 1) {
        const matches = rows.map((r) => `#${Number(r.id)} (${String(r.key)})`).join(', ');
        throw new Error(`ambiguous conversation "${ref}" matches ${rows.length} sessions: ${matches}; pass the full key or #id`);
      }
    }
    return undefined;
  }
}

function turnRow(row: Record<string, unknown>): HistoryTurnRow {
  return {
    turn: Number(row.seq),
    at: iso(Number(row.ended_at ?? row.started_at)),
    outcome: row.outcome === null || row.outcome === undefined ? 'running' : String(row.outcome),
    agent: String(row.agent ?? ''),
    detail: String(row.detail ?? ''),
  };
}

function messageRow(row: Record<string, unknown>): HistoryReadMessage {
  return {
    id: Number(row.id),
    at: iso(Number(row.ts)),
    role: String(row.role ?? ''),
    kind: String(row.kind ?? ''),
    text: String(row.text ?? ''),
  };
}

/** A filtered row, with its turn's number, outcome and agent. */
function readMessageRow(row: Record<string, unknown>): HistoryReadMessage {
  const base = messageRow(row);
  // Three states, deliberately distinct: no turn at all (a row recorded before turns), a turn
  // whose row is missing, and a turn that exists but has not ended yet (`running`).
  if (row.turn_ref === null || row.turn_ref === undefined || row.turn_seq === null || row.turn_seq === undefined) {
    return { ...base, turn: null, outcome: null, agent: '' };
  }
  return {
    ...base,
    turn: Number(row.turn_seq),
    outcome: row.turn_outcome === null || row.turn_outcome === undefined ? 'running' : String(row.turn_outcome),
    agent: String(row.turn_agent ?? ''),
  };
}

/**
 * Whether a read folds tool calls: every read that does not choose rows by role or by text. A
 * `--role tool` read is asking for the calls themselves, and a `--grep` hit inside a call must be
 * shown, not counted.
 */
function foldsTools(opts: HistoryReadOptions): boolean {
  return opts.role === undefined && opts.grep === undefined;
}

/** The text column a folding read selects: a tool row's head, any other row whole. */
function foldTextColumn(alias = ''): string {
  return `CASE WHEN ${alias}role = 'tool' THEN substr(${alias}text, 1, ${TOOL_HEAD_CHARS}) ELSE ${alias}text END`;
}

/**
 * Folds each run of consecutive tool rows into one row, in whichever order the rows come, one row at
 * a time — so a folding read can stop fetching once it has enough (foldingScan).
 *
 * Why the default read folds: a conversation's tool calls outnumber everything else in it — 94% of
 * the rows recorded 11-04 to 11-06 — so an unfolded read of a working session is a page of commands
 * with the person's words somewhere in it, and the 500-row bound was usually spent before the
 * conversation got going. A run breaks at any other row and where the turn or kind changes, so a
 * fold never hides a turn boundary. One call stays one row, cut to its first line; a longer run
 * becomes `[37 tool calls: Bash ×20, Edit ×12, Write ×5]`, carrying the run's oldest id (what
 * `--around` takes) and, as `last_id`, its newest (what a `--since` read resumes after). Every
 * folded row is marked `folded_run`, so a read says it folded only when it returns one.
 *
 * Each row is looked at once, with as few property reads as the rule needs: a row from `node:sqlite`
 * is slow to read a property of (~70 ns), and a version that tested every row twice — once to count,
 * once to fold — spent 10 ms more on a 15k-call run than the single scan it replaced.
 */
class ToolRunFolder {
  readonly rows: Array<Record<string, unknown>> = [];
  private run: Array<Record<string, unknown>> = [];

  /** Folded rows so far, the run still open included. */
  get count(): number {
    return this.rows.length + (this.run.length > 0 ? 1 : 0);
  }

  add(row: Record<string, unknown>): void {
    if (row.role !== 'tool') {
      this.flush();
      this.rows.push(row);
      return;
    }
    const prev = this.run[this.run.length - 1];
    if (prev && (prev.turn_ref !== row.turn_ref || prev.kind !== row.kind)) this.flush();
    this.run.push(row);
  }

  /** Close the open run and hand back every folded row. */
  finish(): Array<Record<string, unknown>> {
    this.flush();
    return this.rows;
  }

  private flush(): void {
    if (this.run.length === 0) return;
    this.rows.push(foldedRun(this.run));
    this.run = [];
  }
}

/** Whether any row a read is returning is a folded run — the only time FOLD_NOTE is said. */
function anyFolded(rows: Array<Record<string, unknown>>): boolean {
  return rows.some((r) => r.folded_run === 1);
}

/** One run as one row: its oldest row's fields, its newest id, and a line naming what ran. */
function foldedRun(run: Array<Record<string, unknown>>): Record<string, unknown> {
  const ids = run.map((r) => Number(r.id));
  const first = run.reduce((a, b) => (Number(b.id) < Number(a.id) ? b : a));
  const last = Math.max(...ids);
  if (run.length === 1) return { ...first, text: firstLine(String(first.text ?? '')), last_id: last, folded_run: 1 };
  const counts = new Map<string, number>();
  for (const row of [...run].sort((a, b) => Number(a.id) - Number(b.id))) {
    const name = toolNameOf(String(row.text ?? ''));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const named = [...counts].sort((a, b) => b[1] - a[1]);
  const shown = named.slice(0, FOLD_NAMES).map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  const rest = named.length > FOLD_NAMES ? `, +${named.length - FOLD_NAMES} more` : '';
  return { ...first, text: `[${run.length} tool calls: ${shown.join(', ')}${rest}]`, last_id: last, folded_run: 1 };
}

/** How many tool names a folded line spells out. */
const FOLD_NAMES = 6;

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return end < 0 ? text : text.slice(0, end);
}

/** `Bash` from `Bash: git status`, and from a sub-agent's `reviewer · Bash: …`. */
function toolNameOf(text: string): string {
  const line = firstLine(text);
  const colon = line.indexOf(': ');
  const who = colon < 0 ? line : line.slice(0, colon);
  const dot = who.lastIndexOf(' · ');
  const name = (dot < 0 ? who : who.slice(dot + 3)).trim();
  return name.length > 40 ? `${name.slice(0, 39)}…` : name || 'tool';
}

/** Whether any of the read filters that select rows was given. */
function hasReadFilter(opts: HistoryReadOptions): boolean {
  return (
    opts.role !== undefined ||
    opts.turn !== undefined ||
    opts.turns !== undefined ||
    opts.since !== undefined ||
    opts.grep !== undefined ||
    opts.tail !== undefined ||
    opts.limit !== undefined
  );
}

/**
 * A filtered read's bounds and the end it reads from (see readFiltered): a `--since` read is a head,
 * whatever bounds it; the tail filters and a bare `--limit` read from the newest end.
 */
function readDirection(opts: HistoryReadOptions): {
  tail: number | undefined;
  limit: number | undefined;
  head: boolean;
  newestFirst: boolean;
} {
  const tail = opts.tail !== undefined ? Math.max(1, Math.min(opts.tail, 500)) : undefined;
  const limit = opts.limit !== undefined ? Math.max(1, Math.min(opts.limit, READ_ALL_LIMIT)) : undefined;
  const head = opts.since !== undefined;
  const newestFirst =
    !head && (tail !== undefined || limit !== undefined || opts.turn !== undefined || opts.turns !== undefined);
  return { tail, limit, head, newestFirst };
}

/**
 * Refuse `--since` beside the newest-end filters. They read from the newest end while a since read
 * resumes forward from an id; answering one of the two would silently drop the other.
 */
function assertSinceDirection(opts: HistoryReadOptions): void {
  if (opts.since !== undefined && (opts.turn !== undefined || opts.turns !== undefined || opts.tail !== undefined)) {
    throw new Error(
      '--since resumes forward from a message id; it cannot be combined with --turn, --turns or --tail, which read from the newest end'
    );
  }
}

/**
 * The sentence a filtered read adds when a bound cut it — said, never silent. A since read also
 * gets the id to pass back: it resumes from a watermark, so its cut is only safe to make if the
 * next call can pick up exactly where this one stopped.
 */
function readNote(
  more: boolean,
  dropped: number,
  newestFirst: boolean,
  shown: number,
  resumeFrom?: number
): string | undefined {
  const notes: string[] = [];
  if (more) {
    notes.push(`More than ${shown} messages match; the ${newestFirst ? 'newest' : 'oldest'} ${shown} are shown.`);
  }
  if (dropped > 0) {
    notes.push(
      `${dropped} ${newestFirst ? 'older' : 'later'} message(s) were left out to keep the answer under ${READ_CHAR_BUDGET} characters.`
    );
  }
  if (notes.length === 0) return undefined;
  if (resumeFrom !== undefined) return `${notes.join(' ')} Continue with --since ${resumeFrom}.`;
  return `${notes.join(' ')} Narrow the read with --turn, --turns, --since, --grep or --tail.`;
}

/**
 * Stop at the character budget from the NEWEST end (the input is oldest-first), so a tail read
 * keeps the rows nearest now. Always keeps one row, for the reason capRead does.
 */
function capTail<T extends { text: string }>(messages: T[]): { messages: T[]; dropped: number } {
  let total = 0;
  const kept: T[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (kept.length > 0 && total + message.text.length > READ_CHAR_BUDGET) break;
    kept.push(message);
    total += message.text.length;
  }
  kept.reverse();
  return { messages: kept, dropped: messages.length - kept.length };
}

/**
 * Stop at the character budget, always keeping the first row (a single long reply is the answer
 * the caller asked for, not a reason to return nothing). Returns how many were dropped so the
 * caller can say so.
 */
function capRead<T extends { text: string }>(messages: T[]): { messages: T[]; dropped: number } {
  let total = 0;
  const kept: T[] = [];
  for (const message of messages) {
    if (kept.length > 0 && total + message.text.length > READ_CHAR_BUDGET) break;
    kept.push(message);
    total += message.text.length;
  }
  return { messages: kept, dropped: messages.length - kept.length };
}

function sessionRow(row: Record<string, unknown>): HistorySessionRow {
  return {
    id: Number(row.id),
    key: String(row.key ?? ''),
    platform: String(row.platform ?? ''),
    title: String(row.title ?? ''),
    agent: String(row.agent ?? ''),
    host: String(row.host ?? ''),
    cwd: String(row.cwd ?? ''),
    kind: String(row.kind ?? 'normal'),
    startedAt: iso(Number(row.started_at)),
    lastAt: iso(Number(row.last_at)),
    ...(row.messages !== undefined ? { messages: Number(row.messages) } : {}),
  };
}

/** One `reviews` row, as the LEFT JOIN above aliases it. Corrupt JSON degrades to an empty list. */
function reviewRecordRow(row: Record<string, unknown>): HistoryReviewRecord {
  return {
    reviewedKey: String(row.reviewed_key ?? ''),
    reviewedTitle: String(row.reviewed_title ?? ''),
    platform: String(row.review_platform ?? ''),
    ...(row.review_channel ? { channel: String(row.review_channel) } : {}),
    ...(row.review_thread ? { thread: String(row.review_thread) } : {}),
    outcome: String(row.review_outcome ?? 'nothing') as HistoryReviewOutcome,
    changes: jsonArray<HistoryReviewChange>(row.review_changes),
    preferences: jsonArray<string>(row.review_preferences),
    invalid: jsonArray<string>(row.review_invalid),
    ...(row.review_error ? { error: String(row.review_error) } : {}),
    at: Number(row.review_at ?? 0),
    ...(typeof row.review_model === 'string' && row.review_model ? { model: row.review_model } : {}),
    ...(typeof row.review_messages_read === 'number' ? { messagesRead: row.review_messages_read } : {}),
    ...(typeof row.review_duration_ms === 'number' ? { durationMs: row.review_duration_ms } : {}),
  };
}

function jsonArray<T>(value: unknown): T[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function anchorFromRow(row: {
  acp_message_id: string | null;
  assistant_sha256: string | null;
  assistant_occurrence: number | bigint | null;
}): HistoryRewindAnchor {
  return {
    messageId: row.acp_message_id!,
    ...(row.assistant_sha256 ? { sha256: row.assistant_sha256 } : {}),
    ...(row.assistant_occurrence !== null && row.assistant_occurrence !== undefined
      ? { occurrence: Number(row.assistant_occurrence) }
      : {}),
  };
}

function stripAttachmentNote(text: string): string {
  return text.replace(/\n\[attachments: [^\]]+\]$/, '');
}
