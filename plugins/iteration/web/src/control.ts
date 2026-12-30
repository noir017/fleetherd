import type { FleetherdUI, UiMenuEntry } from 'fleetherd-webview-sdk';
import { failure, requestId, type Changed, type Summary } from './api.js';
import type { Ctx } from './dom.js';
import type { T } from './i18n.js';

const SIDE_CONTROLS = ['pause', 'pause_now', 'resume', 'terminate'] as const;
const PAUSE_CONTROLS = ['pause', 'pause_now'] as const;
const ICON: Record<(typeof SIDE_CONTROLS)[number], string> = { pause: 'pause', pause_now: 'pauseAll', resume: 'play', terminate: 'stop' };
const LABEL: Record<(typeof SIDE_CONTROLS)[number], string> = { pause: 'pauseAfter', pause_now: 'pauseNow', resume: 'resume', terminate: 'terminate' };

/** Pause, resume or end, as the side bar item's menu offers them: what the plugin lets the person do now. */
export function controlMenu(ui: FleetherdUI, t: T, s: Summary): UiMenuEntry[] {
  return SIDE_CONTROLS.filter((c) => s.actions?.includes(c)).map((c) => ({ id: c, label: t(LABEL[c]), icon: ui.icon(ICON[c]), ...(c === 'terminate' ? { danger: true } : {}) }));
}

/** Pause choices for the iteration page's pause button: finish current work or stop immediately. */
export function pauseMenu(ui: FleetherdUI, t: T, s: Summary): UiMenuEntry[] {
  return PAUSE_CONTROLS.filter((c) => s.actions?.includes(c)).map((c) => ({ id: c, label: t(LABEL[c]), icon: ui.icon(ICON[c]) }));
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
