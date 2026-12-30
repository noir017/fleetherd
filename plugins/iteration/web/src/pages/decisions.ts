import { mountIterationList } from '../core/iter-list.js';
import { registerPage } from '../core/registry.js';

/** What every iteration waits for, done in place: the list with its to-dos open. Kept for links from before. */
registerPage({
  id: 'decisions',
  order: 15,
  mount: (ctx) => mountIterationList(ctx, false, true),
});
