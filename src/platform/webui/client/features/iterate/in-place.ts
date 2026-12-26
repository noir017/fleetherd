import { t as tr, type MessageKey } from '../../i18n/index.js';
import { trOn } from './words.js';

/** What an iteration's page says otherwise where jobs are done in the directory itself: nothing goes in there, and nothing is thrown away. */
const IN_PLACE: Readonly<Partial<Record<MessageKey, MessageKey>>> = {
  'iterate.accept': 'iterate.here.accept',
  'iterate.again': 'iterate.here.again',
  'iterate.acceptPicked': 'iterate.here.acceptPicked',
  'iterate.refuse': 'iterate.here.refuse',
  'iterate.refuseDo': 'iterate.here.refuse',
  'iterate.refuseWhy': 'iterate.here.refuseWhy',
  'iterate.deleteBody': 'iterate.here.deleteBody',
  'iterate.deleteWaiting': 'iterate.here.deleteWaiting',
  'iterate.addHint': 'iterate.here.addHint',
};

export function trPage(branch: string | undefined, key: MessageKey, params: Readonly<Record<string, string | number>> = {}): string {
  const own = branch === undefined ? IN_PLACE[key] : undefined;
  return own ? tr(own, params) : trOn(branch, key, params);
}
