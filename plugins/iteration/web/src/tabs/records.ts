import { registerTab } from '../core/registry.js';
import { mountSegments } from '../core/segments.js';

registerTab({
  id: 'records',
  order: 30,
  labelKey: 'it.tab.records',
  mount: (ctx) =>
    mountSegments(ctx, [
      { id: 'history', labelKey: 'it.part.history', load: () => import('./records/history.js') },
      { id: 'usage', labelKey: 'it.part.usage', load: () => import('./records/usage.js') },
    ]),
});
