import type { TabContext } from './types.js';

/** Why something waits, for the person: the plugin records it in English or as a code. */
export function waitReasonText(raw: string | undefined, t: TabContext['t']): string {
  const text = (raw ?? '').trim();
  if (!text) return '';
  if (/^(waiting_human_|unknown_external_)[a-z_]+$/.test(text)) {
    const known = t(`wait.${text}`);
    return known === `wait.${text}` ? text : known;
  }
  const low = text.toLowerCase();
  if (low.includes('all_confirm') || low.includes('every task') || low.includes('human confirmation for all')) {
    return t('dec.reason.allConfirm');
  }
  if (low === 'waiting_human_acceptance' || low === 'pending_accept') {
    return t('dec.reason.waitingHumanAccept');
  }
  if (low.includes('human_confirm_marked') || low.includes('marked for human')) {
    return t('dec.reason.humanMarked');
  }
  if (low.includes('rework_exhausted') || low.includes('rework attempts exhausted')) {
    return t('dec.reason.reworkExhausted');
  }
  if (low.includes('manager_escalat') || low.includes('escalated')) {
    return t('dec.reason.managerEscalated');
  }
  if (low.includes('no_available_worker') || low.includes('no_available_reviewer') || low.includes('no available')) {
    return t('dec.reason.noAvailableAgent');
  }
  return text;
}
