import { registerPage } from '../core/registry.js';
import type { PageContext, PageHandle } from '../core/types.js';

export * from '../core/create-draft.js';

/** The form is loaded when it is opened: nobody pays for it on the way to their tasks. */
registerPage({
  id: 'create',
  order: 30,
  async mount(ctx: PageContext): Promise<PageHandle> {
    const page = await import('./create/body.js');
    return page.mount(ctx);
  },
});
