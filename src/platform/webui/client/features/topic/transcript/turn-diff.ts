import type { TurnChangesAway } from '../../../../../workbench.js';
import { t as tr } from '../../../i18n/index.js';
import type { OpenEditorOptions } from '../../../plugins/api.js';
import { apiRefusal } from '../../../services/api.js';

export const DIFF_EDITOR_KIND = 'diff';
export const MAX_SIDE_DIFF_FILES = 8;

export interface TurnChangeFileSummary {
  readonly path: string;
  readonly status?: string;
}

export interface TurnChangesStatusResponse {
  readonly ok?: boolean;
  readonly files?: readonly TurnChangeFileSummary[];
  readonly truncated?: boolean;
  /** The daemon's own sentence when `ok` is false. */
  readonly text?: string;
  readonly away?: TurnChangesAway;
}

/** What a press of the button came to. A `total` of 0 means there was no list to open from. */
export interface TurnDiffOutcome {
  readonly opened: number;
  readonly total: number;
  /** The list was cut short: the turn changed more than `total`. */
  readonly truncated?: true;
  /** Why there was no list, where the daemon said. */
  readonly reason?: string;
  /** The same where a machine is the reason, for `turnAwayText` to say in the page's language. */
  readonly away?: TurnChangesAway;
}

export interface TurnDiffEditorInput {
  readonly topicId: string;
  readonly path: string;
  readonly ref: string;
  readonly source: {
    readonly title: string;
    readonly fileUrl: string;
  };
}

export interface OpenTurnDiffOptions {
  readonly topicId: string;
  readonly turn: number;
  readonly panelId?: string;
  readonly fetchStatus: (url: string) => Promise<TurnChangesStatusResponse>;
  readonly openDiffEditor: (input: TurnDiffEditorInput, opts?: OpenEditorOptions) => void;
  readonly fallbackCommand?: (input: TurnDiffEditorInput, opts?: OpenEditorOptions) => Promise<unknown> | void;
  readonly maxFiles?: number;
}

/** Why a turn does not open that ran on a machine its topic has left. */
export function turnAwayText({ host, why }: TurnChangesAway): string {
  if (why === 'offline') return tr('msg.turnMachineOffline', { host });
  if (why === 'removed') return tr('msg.turnMachineRemoved', { host });
  return host === 'local' ? tr('msg.turnSnapshotsUnreadHere') : tr('msg.turnSnapshotsUnread', { host });
}

export function buildTurnChangesUrls(topicId: string, turn: number): {
  readonly statusUrl: string;
  readonly fileUrl: string;
} {
  const q = `?t=${encodeURIComponent(topicId)}&turn=${encodeURIComponent(String(turn))}`;
  return {
    statusUrl: `/api/turn-changes/status${q}`,
    fileUrl: `/api/turn-changes/file${q}`,
  };
}

function noList(reason?: unknown, away?: TurnChangesAway): TurnDiffOutcome {
  const why = typeof reason === 'string' ? reason.trim() : '';
  return { opened: 0, total: 0, ...(why ? { reason: why } : {}), ...(away ? { away } : {}) };
}

async function openOne(opts: OpenTurnDiffOptions, input: TurnDiffEditorInput, openOpts: OpenEditorOptions): Promise<boolean> {
  try {
    opts.openDiffEditor(input, openOpts);
    return true;
  } catch {
    if (!opts.fallbackCommand) return false;
  }
  try {
    await opts.fallbackCommand(input, openOpts);
    return true;
  } catch {
    return false;
  }
}

export async function openTurnDiffSideBySide(opts: OpenTurnDiffOptions): Promise<TurnDiffOutcome> {
  if (!opts.topicId || !Number.isFinite(opts.turn) || opts.turn <= 0) return noList();
  const { statusUrl, fileUrl } = buildTurnChangesUrls(opts.topicId, opts.turn);
  let res: TurnChangesStatusResponse | null = null;
  try {
    res = await opts.fetchStatus(statusUrl);
  } catch (err) {
    return noList(apiRefusal(err));
  }
  if (!res || res.ok === false || !Array.isArray(res.files)) return noList(res?.text, res?.away);

  const limit = opts.maxFiles ?? MAX_SIDE_DIFF_FILES;
  const listed = res.files
    .map((f) => (typeof f?.path === 'string' ? f.path.trim() : ''))
    .filter((p) => p.length > 0);
  const paths = listed.slice(0, limit);

  const title = tr('msg.turnChangesTitle', { turn: opts.turn });
  const ref = `turn ${opts.turn}`;
  const firstOpts: OpenEditorOptions = {
    position: opts.panelId
      ? { referencePanel: opts.panelId, direction: 'right' }
      : { group: 'main', direction: 'right' },
    preview: false,
  };

  let opened = 0;
  for (let i = 0; i < paths.length; i++) {
    const filePath = paths[i];
    if (!filePath) continue;
    const input: TurnDiffEditorInput = {
      topicId: opts.topicId,
      path: filePath,
      ref,
      source: { title, fileUrl },
    };
    const openOpts: OpenEditorOptions = opened === 0 ? firstOpts : { preview: false };
    if (await openOne(opts, input, openOpts)) opened++;
  }
  return { opened, total: listed.length, ...(res.truncated ? { truncated: true as const } : {}) };
}
