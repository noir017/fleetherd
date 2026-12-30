import type { UiMenuEntry } from 'fleetherd-webview-sdk';
import { failure, requestId, type Changed, type Summary } from './api.js';
import type { Ctx } from './dom.js';
import type { T } from './i18n.js';

const CONTROLS = ['pause', 'resume', 'terminate'] as const;
export type Control = (typeof CONTROLS)[number];
export const CONTROL_ICON: Record<Control, string> = { pause: 'pause', resume: 'play', terminate: 'stop' };

/** What the plugin lets the person do to the whole iteration now. */
export const controlsOf = (s: Summary): Control[] => CONTROLS.filter((c) => s.actions?.includes(c));

export function controlMenu(t: T, s: Summary): UiMenuEntry[] {
  return controlsOf(s).map((c) => ({ id: c, label: t(c), title: t(`${c}Hint`), icon: CONTROL_ICON[c], ...(c === 'terminate' ? { danger: true } : {}) }));
}

/** Pause, resume or end an iteration. Ending asks first: nothing brings it back. */
export async function control(ctx: Ctx, s: Summary, action: Control): Promise<Changed | undefined> {
  const { ui, t, api } = ctx;
  if (action === 'terminate' && !(await ui.openConfirmDialog({ title: t('terminateTitle', { name: s.title || s.id }), body: t('terminateHint'), confirmLabel: t('terminate'), danger: true }))) {
    return undefined;
  }
  try {
    return await api.call<Changed>(`ui.iteration.${action}`, { iteration: s.id, requestId: requestId() });
  } catch (err) {
    ui.showToast(failure(err, t).message, { tone: 'err' });
    return undefined;
  }
}
