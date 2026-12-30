import type { FleetherdUI, UiMenuEntry } from 'fleetherd-webview-sdk';
import { failure, requestId, type Changed, type Summary } from './api.js';
import type { Ctx } from './dom.js';
import type { T } from './i18n.js';

const SIDE_CONTROLS = ['pause', 'resume', 'terminate'] as const;
const ICON: Record<(typeof SIDE_CONTROLS)[number], string> = { pause: 'pause', resume: 'play', terminate: 'stop' };

/** Pause, resume or end, as the side bar item's menu offers them: what the plugin lets the person do now. */
export function controlMenu(ui: FleetherdUI, t: T, s: Summary): UiMenuEntry[] {
  return SIDE_CONTROLS.filter((c) => s.actions?.includes(c)).map((c) => ({ id: c, label: t(c), icon: ui.icon(ICON[c]), ...(c === 'terminate' ? { danger: true } : {}) }));
}

/** Run one of the iteration's own actions. Ending asks first: nothing brings it back. */
export async function control(ctx: Ctx, s: Summary, action: string): Promise<Changed | undefined> {
  const { ui, t, api } = ctx;
  if (action === 'terminate' && !(await ui.openConfirmDialog({ title: t('terminateTitle', { name: s.title || s.id }), body: t('terminateAsk'), confirmLabel: t('terminate'), danger: true }))) {
    return undefined;
  }
  const method = action === 'pause_now' ? 'ui.iteration.pause' : `ui.iteration.${action}`;
  try {
    return await api.call<Changed>(method, { iteration: s.id, requestId: requestId(), ...(action === 'pause_now' ? { now: true } : {}) });
  } catch (err) {
    ui.showToast(api.has(method) ? failure(err, t).message : t('notYet'), { tone: 'err' });
    return undefined;
  }
}
