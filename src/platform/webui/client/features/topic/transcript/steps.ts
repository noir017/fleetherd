import { t as tr, type MessageKey } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type { ToolOpenState, TranscriptIcons } from './types.js';

/** One row of a tool bubble, read back from the markup web-markdown.ts renderWebToolLines wrote. */
export interface Step {
  /** The tool's short name (daemon toolLabel); empty for a thought. */
  readonly name: string;
  /** What it was called with, as drawn: a file read twice is one file. */
  readonly target: string;
  readonly thought: boolean;
  /** It carries its finish mark. A thought never does. */
  readonly done: boolean;
  readonly failed: boolean;
}

const ROW = '<div class="tl';

/** The bubble's rows, each with what hangs under it (a verbose call's arguments). */
function splitRows(html: string): string[] {
  const inner = html.startsWith('<div class="tools">') ? html.slice('<div class="tools">'.length, -'</div>'.length) : html;
  return inner.split(/(?=<div class="tl[ "])/).filter((row) => row.startsWith(ROW));
}

function readStep(row: string): Step {
  const thought = row.includes('tl-th');
  const at = row.indexOf('<span class="tl-s">');
  const mark = at < 0 ? '' : row.slice(at);
  const call = (at < 0 ? row : row.slice(0, at)).replace(/<\/div>[\s\S]*$/, '');
  // The name follows the last icon: a subagent's `↳` and name come before the tool's own.
  const plain = call.slice(call.lastIndexOf('</svg>') + 1).replace(/^[^<]*>/, '').replace(/<[^>]*>/g, '').trim();
  const cut = plain.indexOf(':');
  return {
    thought,
    name: thought ? '' : (cut < 0 ? plain : plain.slice(0, cut)).replace(/^[^\p{L}]+/u, ''),
    target: cut < 0 ? '' : plain.slice(cut + 1).trim(),
    done: at >= 0,
    failed: /ic-cross|✗/.test(mark),
  };
}

export const readSteps = (html: string): Step[] => splitRows(html).map(readStep);

/** What a card's tools are at: the one still running, else the newest, by what it is for where that was said. Escaped. */
export function stepNow(html: string): string {
  const rows = splitRows(html);
  const row = rows.filter((r) => !r.includes('tl-th') && !r.includes('<span class="tl-s">')).pop() ?? rows[rows.length - 1];
  if (row === undefined) return '';
  const step = readStep(row);
  return /<span class="tl-n">([^<]*)<\/span>/.exec(row)?.[1] ?? (step.thought ? text(tr('msg.thought')) : step.name);
}

type Work = 'read' | 'search' | 'edit' | 'run' | 'fetch' | 'other';

const WORK: Readonly<Record<string, Work>> = {
  Read: 'read',
  Grep: 'search',
  Glob: 'search',
  WebSearch: 'search',
  Edit: 'edit',
  Write: 'edit',
  Delete: 'edit',
  Move: 'edit',
  Bash: 'run',
  WebFetch: 'fetch',
};

const SAID: Readonly<Record<Work, readonly [one: MessageKey, many: MessageKey]>> = {
  read: ['steps.readOne', 'steps.readMany'],
  search: ['steps.searchOne', 'steps.searchMany'],
  edit: ['steps.editOne', 'steps.editMany'],
  run: ['steps.runOne', 'steps.runMany'],
  fetch: ['steps.fetchOne', 'steps.fetchMany'],
  other: ['steps.otherOne', 'steps.otherMany'],
};

/** What the steps came to, in words: files by how many, everything else by how often. */
export function stepsSaid(steps: readonly Step[]): string {
  const calls: Record<Work, string[]> = { read: [], search: [], edit: [], run: [], fetch: [], other: [] };
  for (const step of steps) if (!step.thought) calls[WORK[step.name] ?? 'other'].push(step.target);
  const said = (Object.keys(SAID) as Work[]).flatMap((work) => {
    const count = work === 'read' || work === 'edit' ? new Set(calls[work]).size : calls[work].length;
    return count === 0 ? [] : [count === 1 ? tr(SAID[work][0]) : tr(SAID[work][1], { count })];
  });
  return said.length ? said.join(tr('steps.join')) : tr('steps.thoughtMany', { count: steps.length });
}

export interface StepsView {
  /** The line that stands for the rows, or '' where there is only one. */
  readonly head: string;
  /** The rows still drawn. */
  readonly body: string;
  /** The rows are all drawn, because the person opened them. */
  readonly open: boolean;
}

/**
 * A run of tools, folded: one line says what was done and how much of it failed. While it goes on
 * (`live`) the step being taken stays in view under that line. `html` is the bubble with its rows
 * already numbered (markup.ts foldLines), so a row keeps its number whichever are drawn.
 */
export function foldSteps(
  key: string,
  html: string,
  st: ToolOpenState | undefined,
  live: boolean,
  icons: TranscriptIcons,
  duration?: string,
): StepsView {
  const rows = splitRows(html);
  const steps = rows.map(readStep);
  if (rows.length < 2) return { head: '', body: html, open: false };
  const open = Boolean(st?.steps);
  const shown = (i: number): boolean => live && (i === rows.length - 1 || !(steps[i]?.done || steps[i]?.thought));
  const told = open ? steps : steps.filter((_, i) => !shown(i));
  const body = `<div class="tools">${rows.filter((_, i) => open || shown(i)).join('')}</div>`;
  if (told.length === 0) return { head: '', body, open };
  const failed = told.filter((step) => step.failed).length;
  const lead = live ? `<span class="sa-spin" aria-hidden="true"></span><b>${text(tr('steps.working'))}</b>` : `<b>${text(tr('steps.done'))}</b>`;
  const dur = !live && duration ? ` · <span class="steps-dur">${text(duration)}</span>` : '';
  // Not a <button>: one cannot break across lines, and the time would be pushed to the far edge.
  const head =
    `<span class="steps-sum" role="button" tabindex="0" data-steps="${text(key)}" aria-expanded="${open}">` +
    `${lead} ${text(stepsSaid(told))}` +
    (failed ? ` · <em>${text(failed === 1 ? tr('steps.failedOne') : tr('steps.failedMany', { count: failed }))}</em>` : '') +
    dur +
    `${icons.icon.chevronRight ?? ''}</span>`;
  return { head, body: open || live ? body : '', open };
}
