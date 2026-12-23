import type { BackgroundTask, SubagentEnd } from '../../../../../../types.js';
import { compareIndexLabels, indexKeyOf } from '../../../components/indexbar/index.js';
import { t as tr, type MessageKey } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import { btwAsked } from './btw.js';
import { messageActionsMarkup, polishLabel } from './message-actions.js';
import type {
  AskCard,
  AskCardOption,
  MsgMarkupResult,
  ToolOpenState,
  TranscriptIcons,
  TranscriptMessage,
  WorkdirCrumb,
  WorkdirEntry,
} from './types.js';

const SUB_K: Readonly<Record<string, 'msg.dispatch' | 'msg.report' | 'msg.aside'>> = {
  dispatch: 'msg.dispatch',
  report: 'msg.report',
  aside: 'msg.aside',
};

/**
 * Kinds whose markup carries `<div class="tl">` rows that fold until opened: a row per line, or a
 * scheduled task's long text (web-markdown.ts renderWebScheduleCard). How each folds as a whole differs.
 */
const LINE_KINDS: ReadonlySet<string> = new Set(['tools', 'report', 'subagent', 'schedule']);

/** The line kinds with a "Show all" under them: a subagent is one line here, a task card folds per text. */
const ALL_KINDS: ReadonlySet<string> = new Set(['tools', 'report']);

const MARK = /^([●☑☐⌂]) /;
const NAV = /^[◀‹]|[▶›]$/;

export function clock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => (n < 10 ? '0' : '') + n;
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function labelWidth(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) >= 0x2e80 ? 2 : 1;
  return n;
}

export function navLabel(label: string, icons: TranscriptIcons): string {
  const back = /^[◀‹] ?/.exec(label);
  const on = / ?[▶›]$/.exec(label);
  if (back) {
    const rest = label.length > back[0].length ? ' ' + text(label.slice(back[0].length)) : '';
    return (icons.icon.chevronLeft ?? '') + rest;
  }
  if (on) {
    const lead = on.index ? text(label.slice(0, on.index)) + ' ' : '';
    return lead + (icons.icon.chevronRight ?? '');
  }
  return text(label);
}

export function reactionMark(emoji: string, icons: TranscriptIcons): string {
  const key = String(emoji).replace(/\uFE0F/g, '');
  return icons.reaction[key] || text(emoji);
}

export function lineOpen(st: ToolOpenState | undefined, i: number | string): boolean {
  if (!st) return false;
  const key = String(i);
  return st.lines[key] !== undefined ? Boolean(st.lines[key]) : st.all;
}

export function foldLines(
  key: string,
  html: string,
  opened: Readonly<Record<string, ToolOpenState | undefined>>,
): string {
  const st = opened[key];
  let i = 0;
  return html
    .replace(/<div class="tl">/g, () => {
      const n = i++;
      return `<div class="tl${lineOpen(st, n) ? ' open' : ''}" data-i="${n}">`;
    })
    .replace(/<span class="tl-k"><\/span>/g, () => `<span class="tl-k">${text(tr('msg.thought'))}</span>`)
    .replace(
      /<span class="sc-more"><\/span>/g,
      () =>
        `<span class="sc-more"><span class="sc-o">${text(tr('msg.showFull'))}</span>` +
        `<span class="sc-c">${text(tr('msg.collapse'))}</span></span>`,
    );
}

export function allToggle(
  key: string,
  opened: Readonly<Record<string, ToolOpenState | undefined>>,
): string {
  const st = opened[key];
  return (
    `<button type="button" class="tl-all" data-tl-all="${text(key)}">` +
    text(st && st.all ? tr('msg.collapse') : tr('msg.showAll')) +
    '</button>'
  );
}

/** The header web-markdown.ts renderWebSubagent draws: state, duration, and the escaped name. */
const SA_HEAD = /^<div class="sa-h" data-st="(run|ok|err)" data-d="([^"]*)">([\s\S]*?)<\/div>/;

/** `stop`: it runs no more, and nothing says how it ended. `unknown`: the topic's tasks are not here yet. */
export type SubagentState = 'run' | 'ok' | 'err' | 'stop' | 'unknown';

/** One subagent's card as the server drew it: name and duration arrive escaped, `body` is its tool lines. */
export interface SubagentCard {
  /** The end its header tells. None is no sign that it runs: only the topic's tasks say that (standing). */
  readonly mark?: 'ok' | 'err';
  readonly dur: string;
  readonly name: string;
  readonly body: string;
  readonly tools: number;
}

/** A card with what its subagent is doing. */
export interface ParsedSubagent extends SubagentCard {
  readonly st: SubagentState;
}

/** `1m 05s`, `2h 03m`: how long a task has run, ticked once a second while the bar is open. */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const END_ST = { completed: 'ok', failed: 'err', stopped: 'stop' } as const;

/**
 * What a card's subagent is doing. It runs only while the topic's tasks list it; after that, how it
 * ended is the task's word, then what was kept on its message, then its header's. With none of them
 * it was cut off. `known` is false until the topic's tasks have arrived.
 */
export function standing(card: SubagentCard, end: SubagentEnd | undefined, task: BackgroundTask | undefined, known: boolean): ParsedSubagent {
  if (task && (task.state === 'running' || task.state === 'paused')) return { ...card, st: 'run', dur: '' };
  const over = task ? { state: task.state, ms: (task.endedAt ?? task.lastAt) - task.startedAt } : end;
  if (over && over.state !== 'running' && over.state !== 'paused') return { ...card, st: END_ST[over.state], dur: elapsedText(over.ms) };
  if (card.mark) return { ...card, st: card.mark };
  return { ...card, st: known ? 'stop' : 'unknown' };
}

export function parseSubagent(html: string): SubagentCard | null {
  const head = SA_HEAD.exec(html);
  if (!head) return null;
  const [, st, dur, name] = head;
  const body = html.slice(head[0].length);
  return {
    ...(st === 'ok' || st === 'err' ? { mark: st } : {}),
    dur: dur ?? '',
    name: name ?? '',
    body,
    tools: (body.match(/<div class="tl[ "]/g) || []).length,
  };
}

/**
 * A subagent's name, tool count, duration and state, in the reader's language. `meta` is markup
 * added to the counts — the elapsed time and tokens of the background task its call started.
 */
export function subagentHead(p: ParsedSubagent, icons: TranscriptIcons, meta = ''): string {
  // None reported is not none run: a subagent set going again sends no tools (daemon/acp-native-subagents.ts).
  const count = p.tools === 0 ? '' : p.tools === 1 ? tr('msg.subagentToolsOne') : tr('msg.subagentToolsMany', { count: p.tools });
  const facts = [text(count), p.dur].filter(Boolean).join(' · ');
  const state =
    p.st === 'ok'
      ? (icons.icon.check ?? '') + text(tr('msg.subagentDone'))
      : p.st === 'err'
        ? (icons.icon.cross ?? '') + text(tr('msg.subagentFailed'))
        : p.st === 'stop'
          ? (icons.icon.stop ?? '') + text(tr('msg.subagentStopped'))
          : p.st === 'run'
            ? '<span class="sa-spin"></span>' + text(tr('msg.subagentRunning'))
            : '';
  return (
    `${icons.icon.subagent ?? ''}<span class="sa-n">${p.name}</span>` +
    `<span class="sa-m">${facts}${facts ? meta : meta.replace(/^ · /, '')}</span>` +
    (state ? `<span class="sa-s">${state}</span>` : '')
  );
}

/**
 * Where a subagent started, in the transcript: one line that names it and says how it is doing.
 * Its tools are in the subagent bar above the status line (subagent-tray.ts), which a tap opens on it.
 * `row` is the subagent as all its messages and the topic's tasks tell it (subagent-series.ts); a
 * message outside the topic's own, in an older page, has only itself.
 */
export function subagentMarker(key: string, m: TranscriptMessage, icons: TranscriptIcons, row?: ParsedSubagent): string {
  const card = row ? null : parseSubagent(m.html);
  const p = row ?? (card && standing(card, m.subagentEnd, undefined, true));
  if (!p) return m.html;
  return (
    `<button type="button" class="sa-mark st-${p.st}" data-sa-jump="${text(key)}" title="${text(tr('subagents.show'))}">` +
    `${subagentHead(p, icons)}${icons.icon.chevronRight ?? ''}</button>`
  );
}

/** Past this a task handed to an agent is folded; the stylesheet cuts it at the same count (`.b.cut`). */
export const TASK_LINES = 12;
const TASK_CHARS = 900;

/**
 * Whether a task handed to an agent is long enough to fold. Never while it has buttons: that is the
 * card a person starts a sub-agent from, which shows the task in full (security invariant 6).
 */
function foldsTask(m: TranscriptMessage): boolean {
  if (m.kind !== 'dispatch' || m.buttons?.length || m.ask) return false;
  const lines = (m.html.match(/<\/(?:p|li|h[1-6]|tr|blockquote)>|<br>|\n/g) ?? []).length;
  return lines > TASK_LINES || m.html.replace(/<[^>]*>/g, '').length > TASK_CHARS;
}

/** "Show all" under a line-based message whose rows are its lines, and under a long task. */
function linesToggle(key: string, m: TranscriptMessage, opened: Readonly<Record<string, ToolOpenState | undefined>>): string {
  return (m.kind !== undefined && ALL_KINDS.has(m.kind)) || foldsTask(m) ? allToggle(key, opened) : '';
}

export function stuck(m: TranscriptMessage | null | undefined): boolean {
  return Boolean(m && m._local) && (m?._state === 'failed' || m?._state === 'unsure');
}

export function failedActions(m: TranscriptMessage, hasOutbox: boolean): string {
  const why = m._state === 'unsure' ? tr('msg.notConfirmed') : tr('msg.notDelivered');
  const nonce = text(m._nonce ?? '');
  let h = `<div class="warn">${text(why)}</div><div class="acts">`;
  if (hasOutbox) h += `<button type="button" data-retry="${nonce}">${text(tr('common.retry'))}</button>`;
  return (
    h +
    `<button type="button" data-copy="${nonce}">${text(tr('common.copy'))}</button>` +
    `<button type="button" data-discard="${nonce}">${text(tr('common.discard'))}</button></div>`
  );
}

export function turnChangeRow(
  m: TranscriptMessage,
  icons: TranscriptIcons,
  canOpenGit: boolean,
  canOpenSideDiff = false,
): string {
  if ((!canOpenGit && !canOpenSideDiff) || !m.turnChanges) return '';
  const c = m.turnChanges;
  const files = c.files === 1 ? tr('msg.turnFilesOne') : tr('msg.turnFilesMany', { count: c.files });
  const turnStr = text(String(c.turn));
  const summaryInner =
    (icons.icon.diff ?? '') +
    `<span>${text(files)}</span>` +
    `<span class="add">+${text(String(c.additions))}</span>` +
    `<span class="del">-${text(String(c.deletions) + (c.truncated ? '+' : ''))}</span>`;
  const summary = canOpenGit
    ? `<button type="button" data-turns="${turnStr}">${summaryInner}</button>`
    : `<span class="tc-summary">${summaryInner}</span>`;
  const splitLabel = text(polishLabel('msg.openDiffSideBySide'));
  const splitBtn = canOpenSideDiff
    ? `<button type="button" class="tc-split" data-turns-split="${turnStr}" title="${splitLabel}" aria-label="${splitLabel}">${icons.icon.diff ?? ''}<span>${splitLabel}</span></button>`
    : '';
  return `<div class="tc">${summary}${splitBtn}</div>`;
}

export function renderMenu(m: TranscriptMessage, icons: TranscriptIcons): string {
  const buttons = m.buttons ?? [];
  let items = '';
  let nav = '';
  let widest = 0;
  let marked = false;
  const msg = text(m.id);
  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    if (!b) continue;
    const label = String(b.label == null ? '' : b.label);
    const mk = MARK.exec(label);
    const tag = `<button type="button" data-msg="${msg}" data-btn="${text(b.id)}"`;
    if (NAV.test(label)) {
      nav += `${tag}>${navLabel(label, icons)}</button>`;
      continue;
    }
    widest = Math.max(widest, labelWidth(label));
    if (mk) marked = true;
    const glyph = mk?.[1] ?? '';
    const on = glyph === '●' || glyph === '☑';
    const body = mk
      ? `<span class="mk">${icons.mark[glyph] || text(glyph)}</span> ${text(label.slice(2))}`
      : text(label);
    items += `${tag}${on ? ' class="on"' : ''}>${body}</button>`;
  }
  return (
    `<div class="btns" style="--cw:${Math.min(widest, 40)}ch${marked ? ';--mk:1' : ''}">` +
    items +
    (nav ? `<div class="nav">${nav}</div>` : '') +
    '</div>'
  );
}

/** What a question card says it is: its state, or `stale` for one left open by a process that is gone. */
type AskFace = AskCard['state'] | 'stale';

const ASK_STATE: Readonly<Record<AskFace, MessageKey>> = {
  open: 'msg.askWaiting',
  answered: 'msg.askAnswered',
  timeout: 'msg.askTimedOut',
  replaced: 'msg.askReplaced',
  cancelled: 'msg.askCancelled',
  stale: 'msg.askUnanswered',
};

function askOptionText(o: AskCardOption): string {
  return (
    `<span class="ask-ot"><span class="ask-l">${text(o.label)}</span>` +
    (o.description ? `<span class="ask-d">${text(o.description)}</span>` : '') +
    '</span>'
  );
}

/** "Always allow" reaches past this one request, so it never looks like the button to tap first. */
function askTone(o: AskCardOption): string {
  return o.allows === true ? (o.always ? '' : ' allow') : o.allows === false ? ' deny' : '';
}

/** The options a person can still tap, each the button the daemon posted at its index. */
function askLiveOptions(m: TranscriptMessage, ask: AskCard, icons: TranscriptIcons): string | null {
  const buttons = m.buttons ?? [];
  const picked = new Set(ask.picked ?? []);
  const msg = text(m.id);
  let rows = '';
  for (let i = 0; i < ask.options.length; i++) {
    const o = ask.options[i];
    const b = buttons[i];
    if (!o || !b) return null;
    const on = picked.has(i);
    const mark = ask.multi ? `<span class="ask-mk">${icons.icon[on ? 'boxOn' : 'boxOff'] ?? ''}</span>` : '';
    rows +=
      `<button type="button" class="ask-o${on ? ' on' : ''}${askTone(o)}" data-msg="${msg}" data-btn="${text(b.id)}"` +
      (ask.multi ? ` aria-pressed="${on}"` : '') +
      `>${mark}${askOptionText(o)}</button>`;
  }
  return `<div class="ask-os${ask.variant === 'permission' ? ' row' : ''}">${rows}</div>`;
}

function askSettledOptions(ask: AskCard, face: AskFace, icons: TranscriptIcons): string {
  if (face === 'answered') {
    if (ask.typed !== undefined) return `<div class="ask-typed">${text(ask.typed)}</div>`;
    const picked = new Set(ask.picked ?? []);
    const rows = ask.options
      .map((o, i) =>
        picked.has(i)
          ? `<div class="ask-o on${askTone(o)}"><span class="ask-mk">${icons.icon[o.allows === false ? 'cross' : 'check'] ?? ''}</span>${askOptionText(o)}</div>`
          : '',
      )
      .join('');
    return rows ? `<div class="ask-os">${rows}</div>` : '';
  }
  // Nobody chose: what was offered stays readable, dimmed, with nothing to tap.
  const rows = ask.options.map((o) => `<div class="ask-o">${askOptionText(o)}</div>`).join('');
  return `<div class="ask-os${ask.variant === 'permission' ? ' row' : ''}">${rows}</div>`;
}

function askNotes(ask: AskCard, face: AskFace): string[] {
  if (face === 'open') {
    const notes: string[] = [];
    if (ask.emptyDone) notes.push(`<span class="ask-warn">${text(tr('msg.askPickFirst'))}</span>`);
    else if (ask.multi) notes.push(text(tr('msg.askPickMany')));
    if (ask.acceptsText) notes.push(text(tr('msg.askOrType')));
    if (ask.timeoutMin) notes.push(text(tr('msg.askAutoDecline', { minutes: ask.timeoutMin })));
    return notes;
  }
  if (face === 'timeout' && ask.variant === 'permission') return [text(tr('msg.askDeclined'))];
  if (face === 'cancelled' && ask.reason) return [text(ask.reason)];
  return [];
}

function askFoot(m: TranscriptMessage, ask: AskCard, face: AskFace): string {
  const notes = askNotes(ask, face);
  const doneBtn = face === 'open' && ask.multi ? m.buttons?.[ask.options.length] : undefined;
  if (!notes.length && !doneBtn) return '';
  const count = ask.picked?.length ?? 0;
  const done = doneBtn
    ? `<button type="button" class="ask-done${count ? '' : ' empty'}" data-msg="${text(m.id)}" data-btn="${text(doneBtn.id)}">` +
      text(count ? tr('msg.askDoneCount', { count }) : tr('msg.askDone')) +
      '</button>'
    : '';
  return `<div class="ask-f"><span class="ask-n">${notes.join('<span class="ask-sep"> · </span>')}</span>${done}</div>`;
}

/**
 * A question or permission request drawn from its data (protocol.ts WebMessage.ask) around the
 * question the server rendered. Null when the posted buttons do not line up with its options, and
 * the message is drawn as a plain menu rather than as a card that could send the wrong answer.
 */
export function askCard(m: TranscriptMessage, ask: AskCard, live: boolean, icons: TranscriptIcons): string | null {
  const face: AskFace = ask.state === 'open' && !live ? 'stale' : ask.state;
  const options = face === 'open' ? askLiveOptions(m, ask, icons) : askSettledOptions(ask, face, icons);
  if (options === null) return null;
  const perm = ask.variant === 'permission';
  const head =
    `<div class="ask-h"><span class="ask-ic">${icons.icon[perm ? 'shield' : 'question'] ?? ''}</span>` +
    `<span class="ask-t">${text(tr(perm ? 'msg.askPermission' : 'msg.askQuestion'))}</span>` +
    (ask.step ? `<span class="ask-step">${ask.step.n}/${ask.step.of}</span>` : '') +
    `<span class="ask-st">${text(tr(ASK_STATE[face]))}</span></div>`;
  return (
    `<div class="ask${perm ? ' perm' : ''}" data-st="${face}">${head}` +
    `<div class="b ask-q">${m.html}</div>${options}${askFoot(m, ask, face)}</div>`
  );
}

export type WorkdirPickerMode =
  | { readonly kind: 'msg'; readonly msg: string }
  | { readonly kind: 'launch'; readonly folded?: boolean; readonly selectedPath?: string };

function wdBrowseAttr(mode: WorkdirPickerMode, buttonId: string, path: string): string {
  return mode.kind === 'msg'
    ? `data-msg="${mode.msg}" data-btn="${text(buttonId)}"`
    : `data-wd-browse="${text(path)}"`;
}

function wdPickAttr(mode: WorkdirPickerMode, buttonId: string, path: string): string {
  return mode.kind === 'msg'
    ? `data-msg="${mode.msg}" data-btn="${text(buttonId)}"`
    : `data-wd-pick="${text(path)}"`;
}

function workdirBreadcrumbs(list: readonly WorkdirCrumb[], mode: WorkdirPickerMode): string {
  let crumbs = '';
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    const prev = i > 0 ? list[i - 1] : undefined;
    if (prev && prev.name !== '/' && !/\\$/.test(prev.name)) {
      crumbs += '<span class="wd-sep" aria-hidden="true">/</span>';
    }
    if (i === list.length - 1) {
      crumbs += `<span class="wd-crumb cur" title="${text(c.path)}">${text(c.name)}</span>`;
    } else {
      crumbs += `<button type="button" class="wd-crumb" ${wdBrowseAttr(mode, c.buttonId, c.path)} title="${text(c.path)}">${text(c.name)}</button>`;
    }
  }
  return crumbs;
}

function workdirEntryRow(e: WorkdirEntry, mode: WorkdirPickerMode, icons: TranscriptIcons): string {
  const rowTag = e.current
    ? `<span class="wd-tag on">${text(tr('workdir.currentTag'))}</span>`
    : e.root
      ? `<span class="wd-tag">${text(tr('workdir.rootTag'))}</span>`
      : '';
  return (
    `<div class="wd-row${e.current ? ' on' : ''}" data-wd-name="${text(String(e.name).toLowerCase())}" data-index-key="${text(indexKeyOf(e.name))}">` +
    `<button type="button" class="wd-open" ${wdBrowseAttr(mode, e.enterId, e.path)} title="${text(tr('workdir.openTitle', { name: e.name }))}">` +
    `<span class="wd-ic">${e.root ? (icons.icon.home ?? '') : (icons.icon.folder ?? '')}</span>` +
    `<span class="wd-name">${text(e.name)}</span>` +
    rowTag +
    `<span class="wd-go" aria-hidden="true">${icons.icon.chevronRight ?? ''}</span>` +
    '</button>' +
    `<button type="button" class="wd-choose${e.current ? ' on' : ''}" ${wdPickAttr(mode, e.pickId, e.path)} title="${text(tr('workdir.chooseTitle', { path: e.path }))}">` +
    `${icons.icon.check ?? ''}<span>${text(tr('workdir.choose'))}</span>` +
    '</button></div>'
  );
}

function workdirActionsBar(
  w: NonNullable<TranscriptMessage['workdir']>,
  mode: WorkdirPickerMode,
  icons: TranscriptIcons,
): string {
  const crumbs = workdirBreadcrumbs(w.breadcrumbs ?? [], mode);
  const upIcon = icons.icon.arrowUp ?? '';
  const upBtn = w.parent
    ? `<button type="button" class="wd-act wd-up" ${wdBrowseAttr(mode, w.parent.buttonId, w.parent.path)} title="${text(tr('workdir.upTitle', { path: w.parent.path }))}">${upIcon}<span>${text(tr('workdir.up'))}</span></button>`
    : `<button type="button" class="wd-act wd-up" disabled>${upIcon}<span>${text(tr('workdir.up'))}</span></button>`;
  const homeBtn = w.home
    ? `<button type="button" class="wd-act wd-home" ${wdBrowseAttr(mode, w.home.buttonId, w.home.path)} title="${text(tr('workdir.rootTitle', { path: w.home.path }))}">${icons.icon.home ?? ''}<span>${text(tr('workdir.root'))}</span></button>`
    : '';
  const refreshLabel = tr('common.refresh');
  const refreshBtn =
    mode.kind === 'msg'
      ? w.refreshId
        ? `<button type="button" class="wd-act wd-refresh" data-msg="${mode.msg}" data-btn="${text(w.refreshId)}" title="${text(refreshLabel)}" aria-label="${text(refreshLabel)}">${icons.icon.refresh ?? ''}</button>`
        : ''
      : `<button type="button" class="wd-act wd-refresh" data-wd-refresh="${text(w.browsing)}" title="${text(refreshLabel)}" aria-label="${text(refreshLabel)}">${icons.icon.refresh ?? ''}</button>`;
  const mkdirLabel = tr('workdir.newFolder');
  const mkdirBtn =
    `<button type="button" class="wd-act wd-mkdir-toggle" data-wd-mkdir-toggle="1" title="${text(mkdirLabel)}" aria-label="${text(mkdirLabel)}" aria-expanded="false">${icons.icon.folderPlus ?? icons.icon.plus ?? ''}</button>`;
  const sc = w.selectCurrent;
  const pickBtn =
    `<button type="button" class="wd-choose wd-pick-bar${sc.current ? ' on' : ''}" ${wdPickAttr(mode, sc.buttonId, sc.path)} title="${text(tr('workdir.chooseTitle', { path: sc.path }))}">` +
    `${icons.icon.check ?? ''}<span>${text(tr('workdir.choose'))}</span></button>`;
  return `<div class="wd-bar"><div class="wd-acts">${upBtn}${homeBtn}${refreshBtn}${mkdirBtn}</div><nav class="wd-crumbs" aria-label="Path">${crumbs}</nav>${pickBtn}</div>`;
}

function workdirMkdirBar(icons: TranscriptIcons): string {
  const ph = tr('workdir.newFolderPlaceholder');
  return (
    '<div class="wd-mkdir" hidden>' +
    '<div class="wd-mkdir-row">' +
    `<span class="wd-mkdir-ic" aria-hidden="true">${icons.icon.folderPlus ?? icons.icon.folder ?? ''}</span>` +
    `<input type="text" class="wd-mkdir-input" placeholder="${text(ph)}" aria-label="${text(ph)}" autocomplete="off" spellcheck="false" maxlength="255">` +
    `<button type="button" class="wd-act wd-mkdir-submit" data-wd-mkdir-submit="1">${text(tr('workdir.create'))}</button>` +
    `<button type="button" class="wd-act wd-mkdir-cancel" data-wd-mkdir-cancel="1">${text(tr('common.cancel'))}</button>` +
    '</div>' +
    '<div class="wd-mkdir-err" role="alert" hidden></div>' +
    '</div>'
  );
}

function workdirEntriesBody(
  entries: readonly WorkdirEntry[],
  mode: WorkdirPickerMode,
  icons: TranscriptIcons,
  byUse: boolean,
): string {
  const filterHtml =
    entries.length >= 6
      ? `<div class="wd-filter">${icons.icon.search ?? ''}<input type="search" class="wd-q" placeholder="${text(tr('workdir.filterPlaceholder'))}" aria-label="${text(tr('workdir.filterPlaceholder'))}" autocomplete="off" spellcheck="false"></div>`
      : '';
  if (!entries.length) return filterHtml + `<div class="wd-empty">${text(tr('workdir.empty'))}</div>`;
  // By name, re-sorted here rather than by the daemon (whose order IM menus keep): the index bar
  // (workdir-index.ts, mounted on .wd-list-wrap) files a Han name under its pinyin initial, and its
  // keys follow list order. A most-used order is kept as ranked, and gets no bar.
  const ordered = byUse ? entries : [...entries].sort((a, b) => compareIndexLabels(a.name, b.name));
  let rows = '';
  for (const entry of ordered) rows += workdirEntryRow(entry, mode, icons);
  const list = `<div class="wd-list">${rows}<div class="wd-empty wd-filter-empty" hidden>${text(tr('workdir.noMatch'))}</div></div>`;
  return filterHtml + (byUse ? list : `<div class="wd-list-wrap">${list}</div>`);
}

export function workdirPickerHtml(
  w: NonNullable<TranscriptMessage['workdir']>,
  icons: TranscriptIcons,
  mode: WorkdirPickerMode,
): string {
  const hostPill = w.host ? `<span class="wd-meta">${text(w.host)}</span>` : '';
  const isLaunch = mode.kind === 'launch';
  const folded = Boolean(isLaunch && mode.folded);
  const selectedPath = (isLaunch && mode.selectedPath) || w.current || w.browsing;
  const changeBtn = isLaunch
    ? `<button type="button" class="launch-choice-change wd-change" data-launch-unfold="workdir"${folded ? '' : ' hidden'}>${text(tr('chat.launchChange'))}</button>`
    : '';
  const selectedRow = isLaunch
    ? `<div class="wd-selected"${folded ? '' : ' hidden'}><code class="wd-path" title="${text(selectedPath)}">${text(selectedPath)}</code></div>`
    : '';
  return (
    `<div class="wd-picker${folded ? ' folded' : ''}" data-browsing="${text(w.browsing)}" data-wd-agent="${text(w.agentId)}" data-wd-mode="${mode.kind}">` +
    `<div class="wd-head"><div class="wd-title-row"><span class="wd-title">${icons.icon.folder ?? ''}<span>${text(tr('workdir.title'))}</span></span>` +
    `<span class="wd-head-right"><span class="wd-badges"><span class="wd-meta">${text(w.agentId)}</span>${hostPill}</span>${changeBtn}</span></div>` +
    `<div class="wd-hint"${folded ? ' hidden' : ''}>${text(tr('workdir.hint'))}</div>${selectedRow}</div>` +
    `<div class="wd-body"${folded ? ' hidden' : ''}>` +
    workdirActionsBar(w, mode, icons) +
    workdirMkdirBar(icons) +
    (w.error ? `<div class="wd-err" role="alert">${text(w.error)}</div>` : '') +
    workdirEntriesBody(w.entries ?? [], mode, icons, w.order === 'frecency') +
    (w.truncated > 0 ? `<div class="wd-more">${text(tr('workdir.truncated', { count: w.truncated }))}</div>` : '') +
    '</div></div>'
  );
}

export function workdirPicker(m: TranscriptMessage, icons: TranscriptIcons): string {
  const w = m.workdir;
  if (!w) return '';
  return workdirPickerHtml(w, icons, { kind: 'msg', msg: text(m.id) });
}

export function handoffActionRow(key: string, m: TranscriptMessage, icons: TranscriptIcons): string {
  const ho = m.handoff;
  if (!ho) return '';
  const label = tr('msg.continueWithAgent', { agent: ho.agentName });
  return (
    `<div class="handoff-acts">` +
    `<button type="button" class="handoff-btn" data-handoff-k="${text(key)}">` +
    `${icons.icon.subagent ?? ''}<span>${text(label)}</span>` +
    '</button></div>'
  );
}

// `view` on a message from an earlier run is the server's word that its file survived the restart
// (`WebRoom.useDownloads`), so history gets the reader too — unlike buttons, which nothing answers.
function renderFileAttachment(m: TranscriptMessage): string {
  const f = m.file;
  if (!f) return '';
  let h = '';
  if (f.image) {
    h += `<img class="shot" src="${text(f.url)}" alt="${text(f.name)}" loading="lazy">`;
  }
  h +=
    `<div class="files"><a href="${text(f.url)}" download` +
    (f.view ? ` data-view="${text(f.view)}"` : '') +
    `>${text(f.name)}</a>`;
  if (f.view) {
    h += `<a class="view" href="${text(f.url)}" download>${text(tr('common.download'))}</a>`;
  }
  return h + '</div>';
}

export interface MsgMarkupContext {
  readonly icons: TranscriptIcons;
  readonly opened: Readonly<Record<string, ToolOpenState | undefined>>;
  readonly canOpenGit: boolean;
  readonly canOpenSideDiff?: boolean;
  readonly showMessageActions?: boolean;
  readonly topicBusy?: boolean;
  readonly hasOutbox: (nonce: string) => boolean;
  readonly isBtwHeld: (key: string, m: TranscriptMessage) => boolean;
  /** The subagent a message is part of: its first message's key, and its state across all of them. */
  readonly subagentRow?: (key: string) => { readonly key: string; readonly p: ParsedSubagent } | undefined;
  readonly btwLineMarkup: (
    key: string,
    m: TranscriptMessage,
    asked: string,
    hist: boolean,
  ) => MsgMarkupResult;
}

function msgClassName(m: TranscriptMessage, hist: boolean, tag: string, isStuck: boolean): string {
  return (
    'm' +
    (m.own ? ' own' : '') +
    (hist ? ' hist' : '') +
    (tag ? ` ${m.kind}` : '') +
    (m._local && m._state === 'sending' ? ' pending' : '') +
    (isStuck ? ' failed' : '')
  );
}

function bubbleHtml(key: string, m: TranscriptMessage, folded: boolean, ctx: MsgMarkupContext): string {
  if (m.kind === 'subagent') return `<div class="b">${subagentMarker(key, m, ctx.icons, ctx.subagentRow?.(key)?.p)}</div>`;
  const cut = foldsTask(m) && !ctx.opened[key]?.all;
  return `<div class="b${cut ? ' cut' : ''}">${folded ? foldLines(key, m.html, ctx.opened) : m.html}</div>`;
}

function msgBodyHtml(
  key: string,
  m: TranscriptMessage,
  hist: boolean,
  folded: boolean,
  ctx: MsgMarkupContext,
): string {
  if (!hist && m.workdir) return workdirPicker(m, ctx.icons);
  const card = m.ask ? askCard(m, m.ask, !hist && Boolean(m.buttons?.length), ctx.icons) : null;
  if (card !== null) return card;
  let h = bubbleHtml(key, m, folded, ctx);
  if (m.file) h += renderFileAttachment(m);
  if (m.turnChanges) h += turnChangeRow(m, ctx.icons, ctx.canOpenGit, Boolean(ctx.canOpenSideDiff));
  if (!hist && m.buttons && m.buttons.length) h += renderMenu(m, ctx.icons);
  if (m.handoff) h += handoffActionRow(key, m, ctx.icons);
  return h;
}

/**
 * A subagent's message after its first — the rest of a card that filled its message, or the card a
 * later turn resumed it in: its line in the transcript is the first one's, which tells all of them.
 */
function continuesSubagent(key: string, m: TranscriptMessage, ctx: MsgMarkupContext): boolean {
  if (m.kind !== 'subagent' || !ctx.subagentRow) return false;
  const row = ctx.subagentRow(key);
  return row !== undefined && row.key !== key;
}

/**
 * A message that is not drawn as one. An answer read in #btw and a subagent's later message keep
 * their node in #log, empty; a compaction is a line across the transcript.
 */
function notABubble(key: string, m: TranscriptMessage, hist: boolean, ctx: MsgMarkupContext): MsgMarkupResult | null {
  if (ctx.isBtwHeld(key, m)) return { cls: 'm aside-held', h: '' };
  if (continuesSubagent(key, m, ctx)) return { cls: 'm sa-cont', h: '' };
  if (m.kind === 'compaction') {
    return { cls: `m compaction${hist ? ' hist' : ''}`, h: `<div class="b">${m.html}</div><div class="t">${text(clock(m.at))}</div>` };
  }
  return null;
}

export function renderMsgMarkup(
  key: string,
  m: TranscriptMessage,
  hist: boolean,
  ctx: MsgMarkupContext,
): MsgMarkupResult {
  const asked = btwAsked(key, m);
  if (asked !== null) return ctx.btwLineMarkup(key, m, asked, hist);
  const other = notABubble(key, m, hist, ctx);
  if (other) return other;

  const kind = m.kind;
  const folded = kind !== undefined && LINE_KINDS.has(kind);
  const subKey = kind && Object.prototype.hasOwnProperty.call(SUB_K, kind) ? SUB_K[kind] : undefined;
  const tag = subKey ? tr(subKey) : '';
  const isStuck = stuck(m);
  const cls = msgClassName(m, hist, tag, isStuck);
  let h = '';
  if (tag) h += `<div class="sub-k">${tag}</div>`;
  if (m.quote && m.quote.html) {
    const jumpAttr = m.quote.id ? ` data-jump-msg="${text(m.quote.id)}" role="button" tabindex="0"` : '';
    h += `<div class="q"${jumpAttr}>${m.quote.html}</div>`;
  }
  h += msgBodyHtml(key, m, hist, folded, ctx);
  if (isStuck) h += failedActions(m, Boolean(m._nonce && ctx.hasOutbox(m._nonce)));
  const reactions =
    m.reactions && m.reactions.length
      ? '  ' + m.reactions.map((e) => reactionMark(e, ctx.icons)).join(' ')
      : '';
  h += `<div class="t">${text(clock(m.at))}${reactions}${linesToggle(key, m, ctx.opened)}</div>`;
  if (ctx.showMessageActions !== false && !(!hist && m.workdir)) {
    h += messageActionsMarkup(key, m, ctx.icons, hist, Boolean(ctx.topicBusy));
  }
  return { cls, h };
}
