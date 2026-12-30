import type { PageContext, Route } from './types.js';

/** One press opens one place: the gateway's middle area when the page sits beside it, else this page. */
export function openRoute(ctx: Pick<PageContext, 'openPage' | 'navigate'>, route: Route): void {
  if (ctx.openPage) ctx.openPage(route);
  else ctx.navigate(route);
}
