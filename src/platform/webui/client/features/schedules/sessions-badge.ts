import type { TopicInfo } from '../../plugins/api.js';
import { isOlderProposal } from '../topics/tree.js';
import type { Topic } from '../topics/types.js';

/** A run stopped on a question, or on a proposal not yet old enough to fold. */
function waitsForDecision(t: TopicInfo): boolean {
  return Boolean(t.asking) || t.stage === 'answer' || (t.stage === 'decide' && !isOlderProposal(t as unknown as Topic, Date.now()));
}

/**
 * What the Sessions icon carries. The lazy shell (plugins/lazy-extras.ts) uses it too: a run can wait
 * for the person long before anything loads this feature's code.
 */
export function sessionsBadge(topics: readonly TopicInfo[]): 'dot' | null {
  return topics.some((t) => Boolean(t.scheduled) && waitsForDecision(t)) ? 'dot' : null;
}
