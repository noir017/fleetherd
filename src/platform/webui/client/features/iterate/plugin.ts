import type { IteratePanelRow } from '../../../../workbench.js';
import { toDisposable } from '../../base/lifecycle.js';
import { createMenu } from '../../components/index.js';
import { onLocaleChange, t as tr } from '../../i18n/index.js';
import { definePlugin, type WebuiPlugin } from '../../plugins/api.js';
import { createIterateActions } from './actions.js';
import { createIterateEditor } from './editor.js';
import { IterateStore } from './store.js';
import { ITERATE_EDITOR_KIND, ITERATE_VIEW_ID, type IterateButton, type IterateEditorInput, type IteratePanelComponent, type IteratePluginDeps } from './types.js';
import { createIterateView, type IterateViewState } from './view.js';
import { iterateIdOf } from './words.js';

type Part = IteratePanelComponent & { refreshLocale(): void; shows?(id: string): boolean };

/** The iterations: their list on the right side, one's page, and what the strip over the composer runs. */
export function createIteratePlugin(deps: IteratePluginDeps = {}): WebuiPlugin {
  const drawn = new Set<Part>();

  return definePlugin({
    id: 'iterate',
    activate(ctx) {
      const doc = deps.doc ?? document;
      const store = new IterateStore(ctx);
      const actions = createIterateActions(ctx, store, deps);
      const viewState: IterateViewState = { filter: 'all', attnOpen: true, scrollTop: 0 };
      const menu = createMenu({ overlays: deps.overlays, doc, win: deps.win ?? window });
      ctx.subscriptions.add(store);
      ctx.subscriptions.add(menu);

      const kept = <T extends Part>(made: T): T => {
        drawn.add(made);
        const dispose = made.dispose.bind(made);
        made.dispose = () => {
          drawn.delete(made);
          dispose();
        };
        return made;
      };
      const repaint = (): void => {
        for (const part of drawn) part.refreshLocale();
      };
      /** Its page or one of its topics is on screen, that of a finished job too, which `row.topics` leaves out. */
      const inFront = (row: IteratePanelRow): boolean => {
        const front = deps.getOnScreen?.() ?? [];
        return [...drawn].some((part) => part.shows?.(row.id)) || ctx.topics.list().some((t) => front.includes(t.id) && iterateIdOf(t) === row.id);
      };

      ctx.activity.register({ id: ITERATE_VIEW_ID, title: tr('iter.title'), icon: 'iterate', view: ITERATE_VIEW_ID, order: 22 });
      ctx.views.register({
        id: ITERATE_VIEW_ID,
        title: tr('iter.title'),
        icon: 'iterate',
        part: 'secondary',
        component: () => kept(createIterateView(ctx, store, actions, deps, inFront, viewState)),
      });
      ctx.editors.register({
        kind: ITERATE_EDITOR_KIND,
        title: (input) => {
          const { id, duplicateFrom, title } = (input ?? {}) as IterateEditorInput;
          if (id) return store.row(id)?.name ?? title ?? tr('iter.title');
          if (duplicateFrom) return title ?? tr('iterate.duplicate');
          return tr('iter.new');
        },
        component: () => kept(createIterateEditor(ctx, store, actions, deps, repaint)),
      });

      ctx.commands.register('iterate.new', () => ctx.editors.open(ITERATE_EDITOR_KIND, {}, { id: 'iterate:new' }), { title: tr('iter.new') });
      ctx.commands.register('iterate.refresh', () => store.load(), { title: tr('common.refresh') });
      ctx.commands.register('iterate.open', (id, tab, job) => actions.open(String(id), tab as string | undefined, job as number | undefined));
      ctx.commands.register('iterate.op', (id, op) => actions.say(String(id), { op: op as IterateButton }));
      ctx.commands.register('iterate.clear', async (id) => {
        if (!store.row(String(id))) await store.load();
        const row = store.row(String(id));
        if (row) await actions.clear(row);
      });
      ctx.commands.register('iterate.menu', async (id, anchor) => {
        if (!store.row(String(id))) await store.load();
        const row = store.row(String(id));
        const at = anchor as HTMLElement;
        if (row && at.isConnected) menu.open(at, actions.menu(row, 'page'));
      });

      ctx.subscriptions.add(toDisposable(onLocaleChange(repaint)));
      ctx.events.on('topic.list', ({ topics }) => store.follow(topics));
      ctx.events.on('topic.active', repaint);
      ctx.events.on('stream.state', ({ state }) => {
        if (state === 'open') void store.load();
      });
      store.follow(ctx.topics.list());
    },
    deactivate() {
      drawn.clear();
    },
  });
}
