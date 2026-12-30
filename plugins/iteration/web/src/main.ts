import { defineView } from 'fleetherd-webview-sdk';
import { standing, translator, verdict, type T, type TaskRow } from './labels.js';

const PAGE = 'iterations';
const SIDE = 'iterations-side';

interface Summary {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly reason?: string;
  readonly root: string;
  readonly targetBranch?: string;
  readonly tag?: string;
  readonly baselineOid?: string;
  readonly counts: { readonly total: number; readonly working: number; readonly waiting: number; readonly queued: number; readonly done: number };
}

interface Board {
  readonly iteration: Summary;
  readonly tasks: readonly TaskRow[];
}

interface Agent {
  readonly agentId: string;
  readonly host: string;
}

interface Preview {
  readonly previewId?: string;
  readonly iterationId: string;
  readonly ok: boolean;
  readonly issues: readonly string[];
  readonly repo?: Readonly<Record<string, string>>;
  readonly tag?: string;
  readonly worktrees?: string;
  readonly grant?: { readonly agents?: readonly string[]; readonly commands?: { readonly prepare?: readonly string[] } };
  readonly tasks: readonly { readonly title: string }[];
  readonly existing?: { readonly id: string; readonly state: string };
}

interface Started {
  readonly iterationId?: string;
  readonly state?: string;
  readonly reason?: string;
  readonly changed?: boolean;
  readonly preview?: Preview;
}

type Route = { readonly page: 'list' } | { readonly page: 'create' } | { readonly page: 'iteration'; readonly id: string };

type Child = Node | string | null | undefined | false;

function el(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'className') node.className = String(v);
    else node.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function routeOf(params: Readonly<Record<string, unknown>> | undefined): Route {
  if (typeof params?.iteration === 'string' && params.iteration) return { page: 'iteration', id: params.iteration };
  if (params?.page === 'create') return { page: 'create' };
  return { page: 'list' };
}

const short = (oid?: string): string => (oid ? oid.slice(0, 12) : '');

export default defineView((client, root) => {
  const t = translator(client.locale);
  const host = (root.querySelector('.iter-app') as HTMLElement | null) ?? root;
  let route: Route = client.context.view === SIDE ? { page: 'list' } : routeOf(client.context.params);
  const call = async <R>(method: string, params?: unknown): Promise<R> => (await client.call(method, params)) as R;
  const openIteration = (s: { id: string; title: string }): void =>
    client.openView(PAGE, { params: { iteration: s.id }, key: `iteration:${s.id}`, title: s.title });
  const openCreate = (): void => client.openView(PAGE, { params: { page: 'create' }, key: 'create', title: t('new') });

  let generation = 0;
  const show = (node: Node): void => host.replaceChildren(node);
  const failed = (err: unknown): HTMLElement => el('p', { className: 'iter-error' }, err instanceof Error ? err.message : String(err));

  async function draw(): Promise<void> {
    const mine = ++generation;
    try {
      const node = route.page === 'create' ? await createPage(t) : route.page === 'iteration' ? await boardPage(route.id) : await listPage();
      if (mine === generation) show(node);
    } catch (err) {
      if (mine === generation) show(failed(err));
    }
  }

  async function listPage(): Promise<HTMLElement> {
    const { iterations } = await call<{ iterations: Summary[] }>('ui.iterations.list');
    const items = iterations.map((s) =>
      el('li', {},
        el('button', { className: 'iter-link', type: 'button', onclick: () => openIteration(s) }, s.title || s.id),
        el('span', { className: 'iter-muted' }, ` ${t(`state.${s.state}`)} · ${s.counts.done}/${s.counts.total}`),
      ),
    );
    return el('section', { className: 'iter-list' },
      el('header', {}, el('h2', {}, t('iterations')), el('button', { type: 'button', onclick: openCreate }, t('new'))),
      items.length ? el('ul', {}, ...items) : el('p', { className: 'iter-muted' }, t('none')),
    );
  }

  async function boardPage(id: string): Promise<HTMLElement> {
    const b = await call<Board>('ui.iteration.board', { iteration: id });
    const s = b.iteration;
    client.setTitle(s.title || s.id);
    const rows = b.tasks.map((row) =>
      el('tr', {},
        el('td', {}, row.id),
        el('td', {}, row.workTopicId
          ? el('button', { className: 'iter-link', type: 'button', title: t('open'), onclick: () => client.openTopic(row.workTopicId!) }, row.title)
          : row.title),
        el('td', {}, standing(row, t)),
        el('td', {}, row.agent ?? ''),
        el('td', {}, row.outputRev ? `v${row.outputRev}` : ''),
        el('td', {}, verdict(row, t)),
        el('td', {}, row.delivery ? `${row.delivery.method ?? row.delivery.kind} ${short(row.delivery.to)}` : ''),
      ),
    );
    return el('section', { className: 'iter-board' },
      el('header', {}, el('h2', {}, s.title || s.id), el('span', { className: 'iter-state' }, t(`state.${s.state}`))),
      s.reason ? el('p', { className: 'iter-error' }, s.reason) : null,
      el('p', { className: 'iter-muted' }, `${s.root} · ${s.targetBranch ?? ''}${s.tag ? ` · ${s.tag} ${short(s.baselineOid)}` : ''}`),
      el('table', {}, el('tbody', {}, ...rows)),
    );
  }

  const blankForm = () => ({ createKey: crypto.randomUUID(), title: '', root: '', host: 'local', targetBranch: 'main', worker: '', concurrency: 2, tasksText: '' });
  let form = blankForm();
  let preview: Preview | undefined;
  let note = '';

  async function createPage(tt: T): Promise<HTMLElement> {
    client.setTitle(tt('new'));
    const meta = await call<{ agents: Agent[]; defaults: Record<string, unknown> }>('ui.create.meta');
    if (!form.worker && meta.agents[0]) form.worker = meta.agents[0].agentId;
    const field = (label: string, input: HTMLElement): HTMLElement => el('label', { className: 'iter-field' }, el('span', {}, label), input);
    const text = (key: 'title' | 'root' | 'host' | 'targetBranch'): HTMLElement => {
      const input = el('input', { type: 'text', value: form[key] }) as HTMLInputElement;
      input.addEventListener('input', () => { form[key] = input.value; preview = undefined; });
      return input;
    };
    const worker = el('select', {}, ...meta.agents.map((a) => el('option', { value: a.agentId, selected: a.agentId === form.worker }, `${a.agentId} (${a.host})`))) as HTMLSelectElement;
    worker.addEventListener('change', () => { form.worker = worker.value; preview = undefined; });
    const conc = el('input', { type: 'number', min: 1, max: 16, value: form.concurrency }) as HTMLInputElement;
    conc.addEventListener('input', () => { form.concurrency = Number(conc.value); preview = undefined; });
    const tasks = el('textarea', { rows: 8 }) as HTMLTextAreaElement;
    tasks.value = form.tasksText;
    tasks.addEventListener('input', () => { form.tasksText = tasks.value; preview = undefined; });
    const body = (): Record<string, unknown> => ({
      createKey: form.createKey, title: form.title, root: form.root, host: form.host, targetBranch: form.targetBranch,
      workers: form.worker ? [{ agent: form.worker }] : [], concurrency: form.concurrency, tasksText: form.tasksText,
      verification: 'none', acceptance: 'auto',
    });
    const doPreview = async (): Promise<void> => {
      note = '';
      preview = await call<Preview>('ui.create.preview', body());
      void draw();
    };
    const doStart = async (button: HTMLButtonElement): Promise<void> => {
      if (!preview?.previewId) return;
      button.disabled = true;
      button.textContent = tt('starting');
      const res = await call<Started>('ui.create.start', { createKey: form.createKey, previewId: preview.previewId });
      if (res.changed && res.preview) preview = res.preview;
      note = res.reason ?? '';
      if (res.iterationId && !res.changed) {
        openIteration({ id: res.iterationId, title: form.title });
        if (!res.reason) {
          const { root: keepRoot, host: keepHost, worker: keepWorker } = form;
          form = { ...blankForm(), root: keepRoot, host: keepHost, worker: keepWorker };
          preview = undefined;
        }
      }
      void draw();
    };
    const startButton = el('button', { type: 'button', disabled: !preview?.ok }, tt('start')) as HTMLButtonElement;
    startButton.addEventListener('click', () => void doStart(startButton).catch((err) => show(failed(err))));
    return el('section', { className: 'iter-create' },
      el('h2', {}, tt('new')),
      field(tt('title'), text('title')),
      field(tt('root'), text('root')),
      field(tt('host'), text('host')),
      field(tt('branch'), text('targetBranch')),
      field(tt('worker'), worker),
      field(tt('concurrency'), conc),
      field(tt('tasks'), tasks),
      el('div', { className: 'iter-actions' },
        el('button', { type: 'button', onclick: () => void doPreview().catch((err) => show(failed(err))) }, tt('preview')),
        startButton,
      ),
      note ? el('p', { className: 'iter-error' }, note) : null,
      preview ? previewBlock(preview, tt) : null,
    );
  }

  function previewBlock(p: Preview, tt: T): HTMLElement {
    if (p.issues.length) return el('div', { className: 'iter-issues' }, el('h3', {}, tt('issues')), el('ul', {}, ...p.issues.map((i) => el('li', {}, i))));
    return el('div', { className: 'iter-preview' },
      el('h3', {}, tt('willDo')),
      el('dl', {},
        el('dt', {}, tt('root')), el('dd', {}, `${p.repo?.host ?? ''}:${p.repo?.root ?? ''}`),
        el('dt', {}, tt('baseline')), el('dd', {}, `${p.repo?.targetBranch ?? ''} @ ${short(p.repo?.baseline)}`),
        el('dt', {}, tt('tag')), el('dd', {}, p.tag ?? ''),
        el('dt', {}, tt('worktrees')), el('dd', {}, p.worktrees ?? ''),
        el('dt', {}, tt('agents')), el('dd', {}, (p.grant?.agents ?? []).join(', ')),
        el('dt', {}, tt('commands')), el('dd', {}, ...(p.grant?.commands?.prepare ?? []).map((c) => el('code', {}, c))),
      ),
      el('ol', {}, ...p.tasks.map((x) => el('li', {}, x.title))),
    );
  }

  const refresh = (): void => {
    if (route.page !== 'create') void draw();
  };
  const offs = [
    client.on('changed', refresh),
    client.onMissedEvents(refresh),
    client.onParamsChange((params) => {
      if (client.context.view !== SIDE) route = routeOf(params);
      void draw();
    }),
  ];
  void draw();
  return () => offs.forEach((off) => off());
});
