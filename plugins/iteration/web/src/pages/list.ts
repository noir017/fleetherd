import { mountIterationList } from '../core/iter-list.js';
import { registerPage } from '../core/registry.js';

registerPage({
  id: 'list',
  order: 10,
  mount: (ctx) => mountIterationList(ctx, false),
});
