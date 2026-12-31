import { failure, requestId, type MemoryListResult, type MemoryNote, type MemoryNoteResult, type MemoryRevision, type MemorySource, type Summary } from './api.js';
import { div } from './dom.js';
import { extend } from './i18n.js';
import type { TabEnv } from './iteration.js';
import { fetchMemoryDefault, memo } from './memo.js';
import { clock } from './model.js';

extend({
  zh: {
    'm.title': '记忆',
    'm.hint': '独立保存这个迭代的经验与决定并保留来源；修改记忆不会改变方向、任务设置或触发派工。',
    'm.searchPh': '按关键词筛选记忆',
    'm.showArchived': '显示已归档',
    'm.add': '新增记忆',
    'm.none': '还没有记忆',
    'm.key': '键名',
    'm.keyPh': '例如 pitfall/sql-lock 或 decision/api-format',
    'm.noteTitle': '标题',
    'm.noteTitlePh': '简短标题（可选）',
    'm.category': '分类',
    'm.categoryPh': '例如 decision、lesson、pitfall（可选）',
    'm.tags': '标签',
    'm.tagsPh': '逗号分隔（可选）',
    'm.content': '内容',
    'm.contentPh': '记录经验、踩坑或已确认的局部决定',
    'm.sourceNote': '来源说明',
    'm.sourceNotePh': '可选，记录来源依据或上下文',
    'm.pinned': '置顶',
    'm.save': '保存',
    'm.saved': '已保存记忆',
    'm.edit': '编辑',
    'm.archive': '归档',
    'm.restore': '恢复',
    'm.delete': '删除',
    'm.archived': '已归档',
    'm.deleted': '已删除',
    'm.restored': '已恢复',
    'm.history': '历史',
    'm.hideHistory': '收起历史',
    'm.noHistory': '没有修订记录',
    'm.source': '来源：{v}',
    'm.needKeyContent': '键名和内容不能为空',
    'm.author.human': '人',
    'm.author.agent': 'Agent',
    'm.op.put': '写入',
    'm.op.archive': '归档',
    'm.op.restore': '恢复',
    'm.op.delete': '删除',
  },
  en: {
    'm.title': 'Memory',
    'm.hint': 'Stores experience and decisions for this iteration with provenance; editing memory never changes direction, task settings, or dispatch.',
    'm.searchPh': 'Search memory notes',
    'm.showArchived': 'Show archived',
    'm.add': 'Add note',
    'm.none': 'No memory notes yet',
    'm.key': 'Key',
    'm.keyPh': 'e.g. pitfall/sql-lock or decision/api-format',
    'm.noteTitle': 'Title',
    'm.noteTitlePh': 'Short title (optional)',
    'm.category': 'Category',
    'm.categoryPh': 'e.g. decision, lesson, pitfall (optional)',
    'm.tags': 'Tags',
    'm.tagsPh': 'Comma-separated (optional)',
    'm.content': 'Content',
    'm.contentPh': 'Record lessons, pitfalls, or local decisions',
    'm.sourceNote': 'Provenance note',
    'm.sourceNotePh': 'Optional context or reference for where this came from',
    'm.pinned': 'Pinned',
    'm.save': 'Save',
    'm.saved': 'Memory saved',
    'm.edit': 'Edit',
    'm.archive': 'Archive',
    'm.restore': 'Restore',
    'm.delete': 'Delete',
    'm.archived': 'Archived',
    'm.deleted': 'Deleted',
    'm.restored': 'Restored',
    'm.history': 'History',
    'm.hideHistory': 'Hide history',
    'm.noHistory': 'No revisions yet',
    'm.source': 'Source: {v}',
    'm.needKeyContent': 'Key and content are required',
    'm.author.human': 'Person',
    'm.author.agent': 'Agent',
    'm.op.put': 'Saved',
    'm.op.archive': 'Archived',
    'm.op.restore': 'Restored',
    'm.op.delete': 'Deleted',
  },
});

interface Draft {
  key: string;
  title: string;
  category: string;
  tags: string;
  content: string;
  sourceNote: string;
  pinned: boolean;
  editingExisting: boolean;
  expectedVersion?: number;
}

const emptyDraft = (): Draft => ({
  key: '',
  title: '',
  category: '',
  tags: '',
  content: '',
  sourceNote: '',
  pinned: false,
  editingExisting: false,
});

export interface MemoryPart {
  update(summary: Summary, seq: number): void;
  shown(): void;
}

export function mountMemory(env: TabEnv, host: HTMLElement): MemoryPart {
  const { ui, t, api, locale } = env.ctx;
  const root = div('itp-mem');
  host.replaceChildren(root);

  const cached = memo.memory.get(env.iteration);
  let notes: MemoryNote[] = cached ? [...cached.data.notes] : [];
  let loaded = !!cached;
  let error = '';
  let query = '';
  let includeArchived = false;
  let summary: Summary | undefined;
  let seq = cached?.seq ?? -1;
  let busy = false;
  let draft: Draft | undefined;
  const openRevs = new Map<string, readonly MemoryRevision[]>();

  const canWrite = (): boolean => summary?.state !== 'terminated' && api.has('ui.iteration.memory.put');
  const canDelete = (): boolean => summary?.state !== 'terminated' && api.has('ui.iteration.memory.delete');

  const formatSource = (src: MemorySource): string => [src.kind, src.ref, src.note].filter(Boolean).join(' · ');
  const authorLabel = (author: string, id?: string): string => {
    const base = author === 'human' ? t('m.author.human') : author === 'agent' ? t('m.author.agent') : author;
    return id ? `${base} (${id})` : base;
  };
  const opLabel = (op: string): string => {
    const key = `m.op.${op}`;
    const label = t(key);
    return label === key ? op : label;
  };

  function startEdit(n: MemoryNote): void {
    draft = {
      key: n.key,
      title: n.title ?? '',
      category: n.category ?? '',
      tags: (n.tags ?? []).join(', '),
      content: n.content,
      sourceNote: n.source?.note ?? '',
      pinned: n.pinned,
      editingExisting: true,
      expectedVersion: n.version,
    };
    draw();
  }

  async function saveDraft(): Promise<void> {
    if (!draft) return;
    const key = draft.key.trim();
    const content = draft.content.trim();
    if (!key || !content) {
      ui.showToast(t('m.needKeyContent'), { tone: 'err' });
      return;
    }
    const tags = draft.tags
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    busy = true;
    draw();
    try {
      await api.call('ui.iteration.memory.put', {
        iteration: env.iteration,
        key,
        ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
        ...(draft.category.trim() ? { category: draft.category.trim() } : {}),
        ...(tags.length ? { tags } : {}),
        content: draft.content,
        pinned: draft.pinned,
        sourceKind: 'human',
        ...(draft.sourceNote.trim() ? { sourceNote: draft.sourceNote.trim() } : {}),
        ...(draft.expectedVersion !== undefined ? { expectedVersion: draft.expectedVersion } : {}),
        requestId: requestId(),
      });
      ui.showToast(t('m.saved'), { tone: 'ok' });
      draft = undefined;
      openRevs.delete(key);
      await load(true);
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    busy = false;
    draw();
  }

  async function mutateNote(n: MemoryNote, mode: 'archive' | 'restore' | 'delete'): Promise<void> {
    busy = true;
    draw();
    try {
      await api.call('ui.iteration.memory.delete', {
        iteration: env.iteration,
        key: n.key,
        mode,
        expectedVersion: n.version,
        requestId: requestId(),
      });
      const toastKey = mode === 'archive' ? 'm.archived' : mode === 'restore' ? 'm.restored' : 'm.deleted';
      ui.showToast(t(toastKey), { tone: 'ok' });
      openRevs.delete(n.key);
      if (draft?.editingExisting && draft.key === n.key) draft = undefined;
      await load(true);
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    busy = false;
    draw();
  }

  async function toggleRevisions(key: string): Promise<void> {
    if (openRevs.has(key)) {
      openRevs.delete(key);
      draw();
      return;
    }
    try {
      const res = await api.optional<MemoryNoteResult>('ui.iteration.memory.list', {
        iteration: env.iteration,
        key,
      });
      if (res) openRevs.set(key, res.revisions ?? []);
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    draw();
  }

  function renderForm(): unknown {
    if (!draft) return ui.nothing;
    const d = draft;
    return ui.html`<div class="itp-mem-form">
      <div class="itp-override-row">
        <input class="fh-input" type="text" placeholder=${t('m.keyPh')} aria-label=${t('m.key')} ?disabled=${d.editingExisting || busy} .value=${d.key} @input=${(ev: Event) => { d.key = (ev.target as HTMLInputElement).value; }}>
        <input class="fh-input" type="text" placeholder=${t('m.noteTitlePh')} aria-label=${t('m.noteTitle')} ?disabled=${busy} .value=${d.title} @input=${(ev: Event) => { d.title = (ev.target as HTMLInputElement).value; }}>
      </div>
      <div class="itp-override-row">
        <input class="fh-input" type="text" placeholder=${t('m.categoryPh')} aria-label=${t('m.category')} ?disabled=${busy} .value=${d.category} @input=${(ev: Event) => { d.category = (ev.target as HTMLInputElement).value; }}>
        <input class="fh-input" type="text" placeholder=${t('m.tagsPh')} aria-label=${t('m.tags')} ?disabled=${busy} .value=${d.tags} @input=${(ev: Event) => { d.tags = (ev.target as HTMLInputElement).value; }}>
      </div>
      <textarea class="fh-textarea itp-text" rows="4" placeholder=${t('m.contentPh')} aria-label=${t('m.content')} ?disabled=${busy} .value=${d.content} @input=${(ev: Event) => { d.content = (ev.target as HTMLTextAreaElement).value; }}></textarea>
      <div class="itp-override-row">
        <input class="fh-input" type="text" placeholder=${t('m.sourceNotePh')} aria-label=${t('m.sourceNote')} ?disabled=${busy} .value=${d.sourceNote} @input=${(ev: Event) => { d.sourceNote = (ev.target as HTMLInputElement).value; }}>
        <label class="itp-mem-check"><input type="checkbox" ?disabled=${busy} .checked=${d.pinned} @change=${(ev: Event) => { d.pinned = (ev.target as HTMLInputElement).checked; }}>${t('m.pinned')}</label>
      </div>
      <div class="itp-acts">
        <button type="button" class="fh-btn fh-btn--primary" data-mem-save ?disabled=${busy} @click=${() => void saveDraft()}>${t('m.save')}</button>
        <button type="button" class="fh-btn fh-btn--ghost" ?disabled=${busy} @click=${() => { draft = undefined; draw(); }}>${t('cancel')}</button>
      </div>
    </div>`;
  }

  function renderNote(n: MemoryNote): unknown {
    const revs = openRevs.get(n.key);
    const srcText = formatSource(n.source);
    return ui.html`<li class=${`itp-mem-item${n.archived ? ' is-archived' : ''}`} data-mem-key=${n.key}>
      <div class="itp-mem-head">
        <span class="itp-mem-title">${n.title || n.key}</span>
        <span class="itp-id">${n.key}</span>
        <span class="itp-id">v${n.version}</span>
        ${n.category ? ui.html`<span class="itp-chip">${n.category}</span>` : ui.nothing}
        ${n.pinned ? ui.html`<span class="itp-chip is-ok">${t('m.pinned')}</span>` : ui.nothing}
        ${n.archived ? ui.html`<span class="itp-chip">${t('m.archived')}</span>` : ui.nothing}
        ${(n.tags ?? []).map((tag) => ui.html`<span class="itp-muted">#${tag}</span>`)}
      </div>
      <div class="itp-pre-wrap itp-mem-body">${n.content}</div>
      <div class="itp-mem-meta">
        <span>${t('m.source', { v: srcText || authorLabel(n.updatedBy, n.updatedById) })}</span>
        <span>${authorLabel(n.updatedBy, n.updatedById)} · ${clock(n.updatedAt, locale)}</span>
      </div>
      <div class="itp-acts">
        ${canWrite() ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" data-mem-edit=${n.key} ?disabled=${busy} @click=${() => startEdit(n)}>${t('m.edit')}</button>` : ui.nothing}
        <button type="button" class="fh-btn fh-btn--ghost" data-mem-revs=${n.key} ?disabled=${busy} @click=${() => void toggleRevisions(n.key)}>${revs ? t('m.hideHistory') : t('m.history')}</button>
        ${canDelete()
          ? ui.html`<button type="button" class="fh-btn fh-btn--ghost" data-mem-toggle=${n.key} ?disabled=${busy} @click=${() => void mutateNote(n, n.archived ? 'restore' : 'archive')}>${n.archived ? t('m.restore') : t('m.archive')}</button>
              <button type="button" class="fh-btn fh-btn--ghost" data-mem-delete=${n.key} ?disabled=${busy} @click=${() => void mutateNote(n, 'delete')}>${t('m.delete')}</button>`
          : ui.nothing}
      </div>
      ${revs
        ? revs.length
          ? ui.html`<ol class="itp-mem-revs">${revs.map(
              (r) => ui.html`<li>
                <span class="itp-id">v${r.version}</span>
                <span>${opLabel(r.op)}</span>
                <span class="itp-muted">${authorLabel(r.author, r.authorId)}</span>
                ${formatSource(r.source) ? ui.html`<span class="itp-muted">${formatSource(r.source)}</span>` : ui.nothing}
                <span class="itp-h-time">${clock(r.createdAt, locale)}</span>
              </li>`,
            )}</ol>`
          : ui.html`<div class="itp-muted">${t('m.noHistory')}</div>`
        : ui.nothing}
    </li>`;
  }

  function draw(): void {
    const has = api.has('ui.iteration.memory.list');
    ui.render(
      ui.html`<section class="itp-sect">
        <h3 class="itp-group-title">${t('m.title')}
          ${canWrite() && !draft ? ui.html`<button type="button" class="fh-btn fh-btn--secondary itp-push" data-mem-add @click=${() => { draft = emptyDraft(); draw(); }}>${t('m.add')}</button>` : ui.nothing}
        </h3>
        <div class="itp-muted">${t('m.hint')}</div>
        ${error ? ui.renderNotice({ tone: 'warn', message: error }) : ui.nothing}
        ${!has
          ? ui.html`<div class="itp-muted">${t('notYet')}</div>`
          : ui.html`<div class="itp-toolbar-row">
              <input class="fh-input itp-mem-search" type="search" placeholder=${t('m.searchPh')} .value=${query} @input=${(ev: Event) => { query = (ev.target as HTMLInputElement).value; }} @keydown=${(ev: KeyboardEvent) => { if (ev.key === 'Enter') void load(); }} @change=${() => void load()}>
              <label class="itp-mem-check"><input type="checkbox" .checked=${includeArchived} @change=${(ev: Event) => { includeArchived = (ev.target as HTMLInputElement).checked; void load(); }}>${t('m.showArchived')}</label>
            </div>
            ${renderForm()}
            ${!loaded ? ui.html`<div class="itp-muted">${t('loading')}</div>` : notes.length === 0 ? ui.html`<div class="itp-muted">${t('m.none')}</div>` : ui.html`<ul class="itp-mem-list">${notes.map(renderNote)}</ul>`}`}
      </section>`,
      root,
    );
  }

  async function load(force = false): Promise<void> {
    try {
      const curSeq = env.board()?.seq ?? (seq >= 0 ? seq : 0);
      const res =
        !query.trim() && !includeArchived
          ? await fetchMemoryDefault(api, env.iteration, curSeq, force)
          : await api.optional<MemoryListResult>('ui.iteration.memory.list', {
              iteration: env.iteration,
              ...(query.trim() ? { query: query.trim() } : {}),
              ...(includeArchived ? { includeArchived: true } : {}),
            });
      if (res) notes = [...res.notes];
      error = '';
    } catch (err) {
      error = failure(err, t).message;
    }
    loaded = true;
    draw();
  }

  draw();
  void load();
  return {
    update(s, nextSeq) {
      summary = s;
      if (nextSeq !== seq) {
        const first = seq === -1;
        seq = nextSeq;
        if (!first && !draft) void load();
      }
      if (!draft) draw();
    },
    shown() {
      const curSeq = env.board()?.seq ?? seq;
      if (!draft && (!loaded || query.trim() || includeArchived || memo.memory.get(env.iteration)?.seq !== curSeq)) void load();
    },
  };
}
