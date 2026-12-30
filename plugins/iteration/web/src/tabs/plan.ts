import { registerTab } from '../core/registry.js';
import { mountSegments } from '../core/segments.js';

registerTab({
  id: 'plan',
  order: 20,
  labelKey: 'it.tab.plan',
  mount: (ctx) =>
    mountSegments(ctx, [
      { id: 'plan', labelKey: 'it.part.plan', load: () => import('./plan/body.js') },
      { id: 'deps', labelKey: 'it.part.deps', load: () => import('./plan/dag.js') },
    ]),
});
