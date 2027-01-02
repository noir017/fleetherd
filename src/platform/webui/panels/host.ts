import type { ConversationRef } from '../../../core/conversation.js';
import type { TopicStore } from '../topics.js';

/** A topic id no topic has yet: what a dry-run setup and the launcher's agent list are asked about. */
export const UNOPENED_TOPIC = '00000000';

export interface PanelHost {
  readonly topics: TopicStore;
  conversation(topicId: string): ConversationRef;
}
