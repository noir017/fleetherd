import { mountIterationList } from '../core/iter-list.js';
import { registerPage } from '../core/registry.js';

/** The list for the gateway's right panel, 260-360 px wide: a row opens the iteration in the middle. */
registerPage({
  id: 'side-list',
  order: 12,
  mount: (ctx) => mountIterationList(ctx, true),
});
