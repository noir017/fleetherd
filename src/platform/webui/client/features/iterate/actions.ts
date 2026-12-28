import type { IteratePanelItem, IteratePanelOp, IteratePanelRow } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, type TemplateResult } from '../../base/html.js';
import { type MenuEntry, openConfirmDialog, openDialog } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import type { IterateStore } from './store.js';
import { ITERATE_EDITOR_KIND, type IteratePluginDeps } from './types.js';
import { iterateCanGo, iterateDrafting, iterateGo, iterateJobs } from './words.js';
import { trPage } from './in-place.js';

/**
 * What a person can do to an iteration, once: the list's row menu, the strip over the composer and
 * the iteration's page all offer these.
 */
export interface IterateActions {
  open(id: string, tab?: string, job?: number): void;
  openTopic(row: IteratePanelRow): void;
  duplicate(row: IteratePanelRow): void;
  /** Undefined once it is done; otherwise why it was not. */
  run(id: string, op: IteratePanelOp): Promise<string | undefined>;
  /** The same for a button with no place of its own to say it. */
  say(id: string, op: IteratePanelOp): Promise<void>;
  /** Asks for a reason first, which may be left out. `n`: which of the jobs under way. */
  skip(row: IteratePanelRow, n: number): void;
  /** Asks first: what was only said in that conversation is gone. */
  clear(row: IteratePanelRow): Promise<void>;
  /** Asks whether the routine that says this is to go. */
  dropRoutine(what: string): Promise<boolean>;
  /** `other`: of its page and its topic, the one the person is not at, which the menu leads to. */
  menu(row: IteratePanelRow, other: 'page' | 'topic'): MenuEntry[];
}

export function createIterateActions(ctx: PluginContext, store: IterateStore, deps: IteratePluginDeps): IterateActions {
  const doc = deps.doc ?? document;
  const dialog = { overlays: deps.overlays, doc };

  const run = async (id: string, op: IteratePanelOp): Promise<string | undefined> => {
    const result = await store.op(id, op);
    return result.ok ? undefined : result.error;
  };
  const say = async (id: string, op: IteratePanelOp): Promise<void> => {
    const failed = await run(id, op);
    if (failed) deps.notify?.(failed);
  };

  const skip = (row: IteratePanelRow, n: number): void => {
    const job = iterateJobs(row).find((l) => l.n === n);
    if (!job) return;
    let reason = '';
    openDialog({
      ...dialog,
      title: tr('iterate.skipTitle', { n: job.n }),
      body: html`<p class="it-dlg-what">${job.title}</p>
        <label class="fh-fld-label" for="it-skip-why">${tr('iterate.skipWhy')}</label>
        <textarea
          id="it-skip-why"
          class="it-field"
          rows="3"
          @input=${(ev: Event) => (reason = (ev.currentTarget as HTMLTextAreaElement).value)}
        ></textarea>`,
      confirmLabel: tr('iterate.skipDo'),
      danger: true,
      onConfirm: async () => {
        const now = store.row(row.id);
        if (!now || !iterateJobs(now).some((l) => l.n === n)) throw new Error(tr('iterate.skipGone', { n: job.n }));
        const failed = await run(row.id, { op: 'skip', item: n, ...(reason.trim() ? { reason: reason.trim() } : {}) });
        if (failed) throw new Error(failed);
      },
    });
  };

  const clear = async (row: IteratePanelRow): Promise<void> => {
    const yes = await openConfirmDialog({ ...dialog, title: tr('iterate.clearTitle'), body: tr('iterate.clearBody'), confirmLabel: tr('iterate.clearDo') });
    if (yes) await say(row.id, { op: 'clear' });
  };

  const end = async (row: IteratePanelRow): Promise<void> => {
    const yes = await openConfirmDialog({
      ...dialog,
      title: tr('iterate.endTitle', { name: row.name }),
      body: iterateJobs(row).length ? tr('iterate.endBodyJob', { n: iterateJobs(row).map((l) => l.n).join(', ') }) : tr('iterate.endBody'),
      confirmLabel: tr('iterate.endDo'),
    });
    if (yes) await say(row.id, { op: 'end' });
  };

  /** To be read and copied: the files are the person's to delete now. */
  const leftBehind = (left: string | undefined): void => {
    if (left) openDialog({ ...dialog, title: tr('iterate.deleteLeft'), body: html`<p class="it-dlg-text it-dlg-left">${left}</p>`, confirmLabel: tr('common.close'), showCancel: false });
  };

  /** `changed`: what was listed before is not what would go any more. */
  const remove = async (row: IteratePanelRow, changed = false): Promise<void> => {
    // Read now, not from the list: what is listed here is what goes.
    const found = await store.detail(row.id);
    if (!found.ok) {
      deps.notify?.(found.error);
      return;
    }
    const { shelf } = found.detail;
    const jobs = shelf.filter(isWaiting);
    const branch = row.project.branch;
    const body: TemplateResult = html`${changed ? html`<p class="it-dlg-warn is-first">${tr('iterate.deleteChanged')}</p>` : ''}<p class="it-dlg-text">${trPage(branch, 'iterate.deleteBody')}</p>
      ${jobs.length
        ? html`<p class="it-dlg-warn">${trPage(branch, 'iterate.deleteWaiting', { count: jobs.length })}</p>
            <ul class="it-dlg-list">
              ${jobs.map((i) => html`<li><b>${tr('iter.job', { n: i.n })}</b> ${i.title}</li>`)}
            </ul>`
        : ''}
      ${row.after?.ran !== undefined ? html`<p class="it-dlg-warn">${tr('iterate.after.deleted')}</p>` : ''}
      ${shelf.length > jobs.length ? html`<p class="it-dlg-warn">${trPage(branch, 'iterate.deleteTaken', { count: shelf.length - jobs.length })}</p>` : ''}`;
    openDialog({
      ...dialog,
      title: tr('iterate.deleteTitle', { name: row.name }),
      body,
      confirmLabel: tr('common.delete'),
      danger: true,
      onConfirm: async () => {
        const result = await store.op(row.id, { op: 'delete', waiting: jobs.map((i) => i.n) });
        if (result.ok) return leftBehind(result.left);
        if (!result.conflict) throw new Error(result.error);
        void remove(row, true);
      },
    });
  };

  const open = (id: string, tab?: string, job?: number): void =>
    ctx.editors.open(
      ITERATE_EDITOR_KIND,
      { id, ...(tab ? { tab } : {}), ...(job === undefined ? {} : { job }), title: store.row(id)?.name ?? tr('iter.title') },
      { id: `iterate:${id}` },
    );
  const openTopic = (row: IteratePanelRow): void => {
    if (row.topics.main) ctx.topics.open(row.topics.main);
  };
  const duplicate = (row: IteratePanelRow): void => openDuplicate(ctx, row);

  return {
    open, openTopic, duplicate, run, say, skip, clear,
    dropRoutine: async (what) => Boolean(await openConfirmDialog({ ...dialog, title: tr('iterate.when.dropTitle', { what }), body: tr('iterate.when.dropBody'), confirmLabel: tr('common.delete') })),
    menu(row, other) {
      const skips = (of: IteratePanelRow): MenuEntry[] =>
        iterateJobs(of).map(({ n }, _i, all) => ({ id: all.length > 1 ? `iterate.skip.${n}` : 'iterate.skip', label: all.length > 1 ? tr('iterate.skipJob', { n }) : tr('iterate.skip'), icon: icon('cross'), onSelect: () => skip(of, n) }));
      const op = (id: 'pause' | 'resume' | 'go' | 'clear', label: string, glyph: string, title?: string): MenuEntry => ({
        id: `iterate.${id}`,
        label,
        icon: glyph,
        ...(title ? { title } : {}),
        onSelect: () => void say(row.id, { op: id }),
      });
      const running = row.status === 'running';
      const now: MenuEntry[] = [
        ...(iterateCanGo(row) ? [op('go', iterateGo(row), icon('bolt'), tr(iterateGo(row) === tr('iter.go') ? 'iterate.goTitle' : 'iterate.when.goTitle'))] : []),
        ...(running ? [op('pause', tr('iter.pause'), icon('pause'))] : []),
        ...(row.status === 'paused' ? [op('resume', tr('iter.resume'), icon('play'))] : []),
        ...(row.status === 'ended' ? [op('resume', tr('iter.restart'), icon('play'))] : []),
        ...(running ? skips(row) : []),
        ...(row.status === 'draft' && !iterateDrafting(row) ? [op('clear', tr('iterate.redraft'), icon('refresh'))] : []),
        ...(running || row.status === 'paused' ? [{ id: 'iterate.clear', label: tr('iterate.clearTalk'), icon: icon('refresh'), onSelect: () => void clear(row) }] : []),
      ];
      const places: MenuEntry[] = [
        ...(other === 'page' ? [{ id: 'iterate.page', label: tr('iterate.page'), icon: icon('iterate'), onSelect: () => open(row.id) }] : []),
        ...(other === 'topic' && row.topics.main
          ? [{ id: 'iterate.topic', label: tr('iterate.topic'), icon: icon('chat'), onSelect: () => openTopic(row) }]
          : []),
        { id: 'iterate.duplicate', label: tr('iterate.duplicate'), icon: icon('copy'), onSelect: () => duplicate(row) },
      ];
      const last: MenuEntry[] = [
        ...(row.status === 'ended' ? [] : [{ id: 'iterate.end', label: tr('iterate.end'), icon: icon('stop'), onSelect: () => void end(row) }]),
        { id: 'iterate.delete', label: tr('iterate.delete'), icon: icon('trash'), danger: true, onSelect: () => void remove(row) },
      ];
      const groups = [now, places, last].filter((g) => g.length > 0);
      return groups.flatMap((g, i) => (i > 0 ? [{ kind: 'separator' as const }, ...g] : g));
    },
  };
}

/** Whether a finished job still waits for the person's yes or no. */
export function isWaiting(item: IteratePanelItem): boolean {
  return item.state === 'waiting' || item.state === 'blocked';
}

function openDuplicate(ctx: PluginContext, row: IteratePanelRow): void {
  ctx.editors.open(ITERATE_EDITOR_KIND, { duplicateFrom: row.id, title: tr('iterate.duplicateTitle', { name: row.name }) }, { id: `iterate:duplicate:${row.id}` });
}
