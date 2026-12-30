import { registerTab } from '../core/registry.js';
import { mountSegments } from '../core/segments.js';

registerTab({
  id: 'settings',
  order: 40,
  labelKey: 'it.tab.settings',
  mount: (ctx) =>
    mountSegments(ctx, [
      { id: 'rules', labelKey: 'it.part.rules', load: () => import('./settings/form.js') },
      { id: 'grants', labelKey: 'it.part.grants', load: () => import('./settings/grants.js') },
      { id: 'memory', labelKey: 'it.part.memory', load: () => import('./settings/memory.js') },
    ]),
});
