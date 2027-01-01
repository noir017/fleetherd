import { icon } from '../../../../icons.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import { EFFORT_OPT_ID } from './model-pop.js';
import type { AgentStatus, QuotaPool, StatusLive, StatusOption, StatusPermissions } from './types.js';

export interface StatusRenderOptions {
  readonly fallbackOptions: readonly StatusOption[];
  readonly fallbackPermissions?: StatusPermissions | null;
  readonly openModel: boolean;
  readonly openOptId: string | null;
  /** The model and effort switches are drawn in the composer's box (modelChips), not here. */
  readonly modelElsewhere?: boolean;
}

export interface BareStatusRenderOptions {
  readonly agent: string;
  readonly model: string;
  readonly effort?: string | null;
  readonly options: readonly StatusOption[];
  readonly permissions?: StatusPermissions | null;
  readonly openModel: boolean;
  readonly openOptId: string | null;
  readonly loading?: boolean;
  readonly probeError?: string;
  readonly modelElsewhere?: boolean;
}

// Same units as core/runtime-footer.ts formatTokens / formatWindow so status and reply footer match.
export function stTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : `${Math.round(n / 1000)}k`;
}

export function stWindow(n: number): string {
  return n >= 1e6
    ? `${(Math.floor(n / 1e5) / 10).toFixed(1).replace(/\.0$/, '')}M`
    : `${Math.floor(n / 1000)}k`;
}

export function stLeft(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 1) return '<1m';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  if (d > 0) return `${d}d${h ? ` ${h}h` : ''}`;
  if (h > 0) return `${h}h${mm ? ` ${mm}m` : ''}`;
  return `${m}m`;
}

/** A running clock: `8s`, `2m 05s`, `1h 03m`. Never negative (the page's clock may run behind). */
export function stElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const two = (n: number) => `${n < 10 ? '0' : ''}${n}`;
  if (m < 60) return `${m}m ${two(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${two(m % 60)}m`;
}

export function stClock(at: number): string {
  const dt = new Date(at);
  const hh = dt.getHours();
  const mm = dt.getMinutes();
  return `${hh < 10 ? '0' : ''}${hh}:${mm < 10 ? '0' : ''}${mm}`;
}

const POOL_FAMILIES: Readonly<Record<string, string>> = { '3p': '3P', gemini: 'Gemini', claude: 'Claude', codex: 'Codex', usd: 'USD', credits: 'Credits' };

const WINDOW_SHORT: Readonly<Record<string, string>> = { weekly: 'wk', daily: 'day', monthly: 'mo' };

/** `5h`, `weekly`, `monthly`: a last segment that names a window, not a word of the pool's name. */
const isWindow = (w: string): boolean => w in WINDOW_SHORT || /^\d+[a-z]+$/.test(w);

// `claude-opus` → `Claude Opus`: a known family's sub-pool is title-cased; any other family stays as sent.
// An id that does not end in a window (`aws-quick-agent-hours`) is shown whole, its words spaced.
export function poolLabel(id: string): string {
  const cut = id.lastIndexOf('-');
  const tail = cut > 0 ? id.slice(cut + 1) : '';
  if (tail && !isWindow(tail)) return id.replace(/-/g, ' ');
  let fam = cut > 0 ? id.slice(0, cut) : id;
  const [head = '', ...rest] = fam.split('-');
  const known = POOL_FAMILIES[head];
  if (known) fam = [known, ...rest.map((w) => w.charAt(0).toUpperCase() + w.slice(1))].join(' ');
  const win = WINDOW_SHORT[tail] ?? tail;
  return win ? `${fam} ${win}` : fam;
}

export function hasCountdown(s: AgentStatus | null | undefined): boolean {
  if (!s) return false;
  if (s.cacheExpiresAt) return true;
  const pools = s.quota ?? [];
  for (const pool of pools) {
    if (pool.resetsAt) return true;
  }
  return false;
}

export function seg(cls: string, title: string, html: string): string {
  return (
    `<span class="st${cls ? ` ${cls}` : ''}"` +
    `${title ? ` title="${text(title)}"` : ''}>${html}</span>`
  );
}

/**
 * The agent's name. `--n` is its length, so a phone can shrink a long name to a floor without
 * stretching a short one up to it (composer.css: `min(56px, n ch + padding)`).
 */
export function agentChip(agent: string): string {
  return `<span class="st-agent" style="--n:${[...agent].length}">${text(agent)}</span>`;
}

export function modelChip(label: string, expanded: boolean): string {
  return (
    `<button type="button" class="st-model" aria-haspopup="dialog" aria-expanded="${expanded ? 'true' : 'false'}"` +
    ` title="${text(tr('status.switchModelTitle'))}"><span class="st-mtext">${text(label)}</span></button>`
  );
}

export function optChip(o: StatusOption, openOptId: string | null): string {
  const val = o.value !== undefined && o.value !== null ? String(o.value) : '';
  const body =
    `<span class="st-olabel">${text(o.name)}</span>` +
    `${val ? ` <span class="st-mtext">${text(val)}</span>` : ''}`;
  const note = o.note ? `\n${o.note}` : '';
  if (o.fixed) {
    return (
      `<button type="button" class="st-model st-opt fixed" disabled data-opt="${text(o.id)}"` +
      ` title="${text(tr('status.optFixedTitle', { name: o.name, val, note }))}">${body}</button>`
    );
  }
  const open = openOptId === o.id;
  return (
    `<button type="button" class="st-model st-opt" data-opt="${text(o.id)}" aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}"` +
    ` title="${text(tr('status.optSwitchTitle', { name: o.name, note }))}">${body}</button>`
  );
}

/**
 * The reasoning-effort switch, right after the model's: nothing when the current model has no
 * levels. A gauge stands for the word "Effort", as the shield does for "Permissions" below.
 */
export function effortChip(level: string | null | undefined, open: boolean): string {
  if (!level) return '';
  return (
    `<span class="st-sep"> \u00b7 </span>` +
    `<button type="button" class="st-model st-opt st-eff" data-effort="1" aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}"` +
    ` title="${text(tr('status.effortTitle'))}" aria-label="${text(tr('status.effortAria', { level }))}">` +
    `${icon('gauge', 'st-picon')}<span class="st-mtext">${text(level)}</span></button>`
  );
}

/** The model and effort switches as the composer's box holds them: no separator, no gauge. */
export function modelChips(model: string | undefined, effort: string | null | undefined, openModel: boolean, openOptId: string | null): string {
  return modelChip(model || tr('status.model'), openModel) + effortChip(effort, openOptId === EFFORT_OPT_ID);
}

export function permChip(p: StatusPermissions | null | undefined, open: boolean): string {
  if (!p || !p.level) return '';
  // A shield stands for the word "Permissions", which took a whole chip's width on a phone; the
  // aria-label says it again for a screen reader.
  return (
    `<span class="st-sep"> \u00b7 </span>` +
    `<button type="button" class="st-model st-opt st-perm" data-perm="1" aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}"` +
    ` title="${text(tr('status.permTitle'))}" aria-label="${text(tr('status.permAria', { level: p.level }))}">` +
    `${icon('shield', 'st-picon')}<span class="st-mtext">${text(p.level)}</span></button>`
  );
}

export function optChips(
  list: readonly StatusOption[] | undefined,
  openOptId: string | null,
): string {
  let h = '';
  for (const item of list ?? []) {
    h += `<span class="st-sep"> \u00b7 </span>${optChip(item, openOptId)}`;
  }
  return h;
}

function clampPct(n: number): number {
  return Math.min(100, Math.max(0, Math.round(n * 100)));
}

function compactsIn(left: number): string {
  return left >= 1000 ? tr('status.compactIn', { tokens: stTokens(left) }) : tr('status.compactSoon');
}

/**
 * The meter fills against the window, as the footer counts it; with a compaction point inside the
 * window (T3 Code's ThreadDetailsContext) a tick marks it, and warn/bad measure against it instead,
 * because that is the wall the context actually hits.
 */
function renderContextSegment(context: NonNullable<AgentStatus['context']>): string {
  const pct = clampPct(context.used / context.size);
  const at = context.compactAt && context.compactAt > 0 && context.compactAt < context.size ? context.compactAt : 0;
  const load = clampPct(context.used / (at || context.size));
  const cls = load >= 80 ? 'bad' : load >= 50 ? 'warn' : '';
  const tick = at ? `<span class="st-tick" style="left:${((at / context.size) * 100).toFixed(1)}%"></span>` : '';
  const near = at && load >= 80 ? `<span class="st-near">${text(compactsIn(at - context.used))}</span>` : '';
  const tip =
    tr('status.contextTip', { used: context.used.toLocaleString(), size: context.size.toLocaleString() }) +
    (at ? `\n${tr('status.compactTip', { tokens: at.toLocaleString() })}` : '');
  return seg(
    cls,
    tip,
    `<i class="st-meter"><i style="width:${pct}%"></i>${tick}</i>${pct}%` +
      `<span class="st-x">${stTokens(context.used)}/${stWindow(context.size)}</span>${near}`,
  );
}

/**
 * `Step 12 · Bash (8s)`: the turn in flight, its clock counting from the last tool's start (or the
 * turn's, before any). `data-since` is what the controller's one-second tick re-reads.
 */
export function renderLiveSegment(live: StatusLive, now: number): string {
  const since = live.toolAt ?? live.startedAt;
  const clock = `<span class="st-live-t" data-since="${since}">${stElapsed(now - since)}</span>`;
  const head =
    live.tool && live.steps > 0
      ? `${text(tr('status.liveStep', { n: live.steps }))} \u00b7 <span class="st-live-tool">${text(live.tool)}</span> (${clock})`
      : `${text(tr('status.liveWorking'))} (${clock})`;
  const tip =
    tr('status.liveTip', { elapsed: stElapsed(now - live.startedAt) }) +
    (live.tool && live.detail ? `\n${live.tool}: ${live.detail}` : '');
  // One flex item: `.st`'s gap would otherwise space the parentheses away from the clock.
  return seg('st-live', tip, `<span class="st-live-dot" aria-hidden="true"></span><span class="st-live-x">${head}</span>`);
}

function renderCostSegment(cost: { readonly amount: number; readonly currency: string }): string {
  const label =
    cost.currency === 'USD'
      ? `$${cost.amount.toFixed(2)}`
      : text(`${cost.amount.toFixed(2)} ${cost.currency}`);
  return seg(
    'st-cost',
    tr('status.costTip', { amount: cost.amount.toFixed(4), currency: cost.currency }),
    label,
  );
}

function renderCacheSegment(cacheExpiresAt: number, now: number): string {
  const left = cacheExpiresAt - now;
  const clock = stClock(cacheExpiresAt);
  if (left > 0) {
    return seg(
      left < 5 * 60000 ? 'st-cache warn' : 'st-cache',
      tr('status.cacheTip', { clock }),
      text(tr('status.cacheLeft', { left: stLeft(left) })),
    );
  }
  return seg('st-cache', tr('status.cacheExpiredTip', { clock }), text(tr('status.cacheExpired')));
}

export function renderQuotaSegments(
  pools: readonly QuotaPool[],
  now: number,
  open: boolean,
): string[] {
  const anyActive = pools.some((p) => Boolean(p.active));
  const accounts = new Set<string>();
  for (const p of pools) {
    if (p.account) accounts.add(p.account);
  }
  const multiAcct = accounts.size > 1;
  const shown = pools.filter((p) => open || !anyActive || p.active);
  const oneFamily = new Set(shown.map((p) => splitPool(p.id)[0])).size === 1;
  return shown.map((p) => quotaSegment(p, now, multiAcct, anyActive && !p.active, oneFamily));
}

/** A label's family and its window apart: what a phone leaves out when every pool shown is of one family. */
function splitPool(id: string): readonly [family: string, window: string] {
  const label = poolLabel(id);
  const cut = label.lastIndexOf(' ');
  return cut > 0 ? [label.slice(0, cut + 1), label.slice(cut + 1)] : ['', label];
}

/** `4h 3m` with its smaller unit marked, for a phone to leave out. */
function leftHtml(left: string): string {
  const cut = left.indexOf(' ');
  return cut < 0 ? text(left) : `${text(left.slice(0, cut))}<span class="st-fine">${text(left.slice(cut))}</span>`;
}

function quotaSegment(p: QuotaPool, now: number, multiAcct: boolean, off: boolean, oneFamily: boolean): string {
  // Past its reset the window has refilled, whatever the reading said: never a `<1m` frozen at zero.
  const refilled = p.resetsAt !== undefined && p.resetsAt <= now;
  const rp = refilled ? 100 : Math.round(p.remaining * 100);
  const reset = refilled ? text(tr('status.quotaRefilled')) : p.resetsAt && rp < 100 ? leftHtml(stLeft(p.resetsAt - now)) : '';
  const acctPrefix = multiAcct && p.account ? `${p.account.split('@')[0] ?? ''} ` : '';
  const when = p.resetsAt
    ? tr(refilled ? 'status.refilled' : 'status.refills', { when: new Date(p.resetsAt).toLocaleString() })
    : '';
  const read = p.readAt ? tr('status.quotaReadAt', { ago: stLeft(now - p.readAt) }) : '';
  const tip = [p.account, p.detail, when, read].filter(Boolean).join(' \u00b7 ');
  const level = rp <= 15 ? 'bad' : rp <= 40 ? 'warn' : '';
  const [family, window] = splitPool(p.id);
  const label =
    `<span>${text(acctPrefix)}${oneFamily && family ? `<span class="st-fine">${text(family)}</span>` : text(family)}${text(window)} ${rp}%` +
    `${reset ? `<span class="st-reset"> (${reset})</span>` : ''}</span>`;
  return seg(`${level}${off ? ' off' : ''}`, tip, label);
}

export function statusSegments(
  s: AgentStatus,
  now: number,
  open: boolean,
  opts: StatusRenderOptions,
): string {
  const out: string[] = [];
  const whoHtml =
    agentChip(s.agent) +
    (opts.modelElsewhere ? '' : `<span class="st-sep"> \u00b7 </span>${modelChips(s.model, s.effort, opts.openModel, opts.openOptId)}`) +
    permChip(s.permissions ?? opts.fallbackPermissions, opts.openOptId === '__permissions__') +
    optChips(s.options ?? opts.fallbackOptions, opts.openOptId);
  out.push(seg('st-who', '', whoHtml));
  const info: string[] = [];
  if (s.live) {
    info.push(renderLiveSegment(s.live, now));
  }
  if (s.context && s.context.size > 0) {
    info.push(renderContextSegment(s.context));
  }
  if (s.cost) {
    info.push(renderCostSegment(s.cost));
  }
  if (s.cacheExpiresAt) {
    info.push(renderCacheSegment(s.cacheExpiresAt, now));
  }
  if (s.quota && s.quota.length > 0) {
    info.push(...renderQuotaSegments(s.quota, now, open));
  }
  if (info.length > 0) {
    out.push(`<span class="st-info">${info.join('')}</span>`);
  }
  return out.join('');
}

export function renderBareStatus(opts: BareStatusRenderOptions): string {
  const bareWho =
    (opts.agent ? agentChip(opts.agent) : '') +
    (opts.modelElsewhere
      ? ''
      : `${opts.agent ? '<span class="st-sep"> \u00b7 </span>' : ''}${modelChips(opts.model, opts.effort, opts.openModel, opts.openOptId)}`) +
    permChip(opts.permissions, opts.openOptId === '__permissions__') +
    optChips(opts.options, opts.openOptId);
  let out = seg('st-who', '', bareWho);
  if (opts.loading) {
    out += `<span class="st st-probe-wait"><span class="set-spin" aria-hidden="true"></span>${text(tr('status.preparing'))}</span>`;
  } else if (opts.probeError) {
    out +=
      `<button type="button" class="st st-probe-err" title="${text(tr('status.probeRetryTitle'))}">` +
      `${icon('failed', 'st-picon')}` +
      `<span class="st-probe-text">${text(tr('status.probeFailed', { reason: opts.probeError }))}</span>` +
      `${icon('refresh', 'st-picon st-probe-retry')}</button>`;
  }
  return out;
}
