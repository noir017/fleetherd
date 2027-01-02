import type { ManagedTopicMeta, StoredDescendantTopic, TurnChangeTurnSummary } from '../workbench.js';
import type { Topic } from './topics.js';

export const DEFAULT_TURN_CHANGES_LIMIT = 30;
export const MAX_TURN_CHANGES_LIMIT = 200;

export interface DescendantTopicInfo {
  readonly id: string;
  readonly title: string;
  readonly openable: boolean;
}

interface AnchorCandidate {
  readonly id: string;
  readonly managed?: ManagedTopicMeta;
}

function compareAnchor(a: AnchorCandidate, b: AnchorCandidate): number {
  const primaryDiff = Number(b.managed?.role === 'primary') - Number(a.managed?.role === 'primary');
  if (primaryDiff !== 0) return primaryDiff;
  const rootDiff = Number(Boolean(b.managed?.groupRoot)) - Number(Boolean(a.managed?.groupRoot));
  if (rootDiff !== 0) return rootDiff;
  const visDiff = Number(a.managed?.visibility === 'collapsed') - Number(b.managed?.visibility === 'collapsed');
  if (visDiff !== 0) return visDiff;
  const aAt = a.managed?.createdAt ?? Number.MAX_SAFE_INTEGER;
  const bAt = b.managed?.createdAt ?? Number.MAX_SAFE_INTEGER;
  if (aAt !== bAt) return aAt - bAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function addChildEdge(children: Map<string, string[]>, parentId: string, childId: string): void {
  if (!parentId || !childId || parentId === childId) return;
  let list = children.get(parentId);
  if (!list) {
    list = [];
    children.set(parentId, list);
  }
  list.push(childId);
}

function buildLiveChildrenIndex(
  liveTopics: readonly Topic[],
  liveById: ReadonlyMap<string, Topic>,
  managedOf: (topicId: string) => ManagedTopicMeta | undefined,
): Map<string, string[]> {
  const children = new Map<string, string[]>();
  const groups = new Map<string, AnchorCandidate[]>();
  for (const t of liveTopics) {
    if (t.parent && t.parent !== t.id) {
      addChildEdge(children, t.parent, t.id);
      if (liveById.has(t.parent)) continue;
    }
    const managed = managedOf(t.id);
    if (!managed?.group) continue;
    let members = groups.get(managed.group);
    if (!members) {
      members = [];
      groups.set(managed.group, members);
    }
    members.push({ id: t.id, managed });
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    let anchor = members[0]!;
    for (let i = 1; i < members.length; i++) {
      const m = members[i]!;
      if (compareAnchor(m, anchor) < 0) anchor = m;
    }
    for (const m of members) {
      if (m.id !== anchor.id) addChildEdge(children, anchor.id, m.id);
    }
  }
  return children;
}

/**
 * Collects all direct and indirect descendant topics of `rootId` on this page,
 * guarding against cycles. Includes both `Topic.parent` sub-agents and plugin
 * work topics grouped under `rootId` via `managed.group`, plus any persisted
 * descendant topics removed from the sidebar that still have stored records.
 */
export function collectDescendantTopics(
  rootId: string,
  liveTopics: readonly Topic[],
  managedOf: (topicId: string) => ManagedTopicMeta | undefined,
  storedDescendants: readonly StoredDescendantTopic[] = [],
): Map<string, DescendantTopicInfo> {
  const liveById = new Map<string, Topic>();
  for (const t of liveTopics) liveById.set(t.id, t);

  const children = buildLiveChildrenIndex(liveTopics, liveById, managedOf);

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const out = new Map<string, DescendantTopicInfo>();

  for (const stored of storedDescendants) {
    if (!stored.topicId || stored.topicId === rootId || visited.has(stored.topicId)) continue;
    visited.add(stored.topicId);
    queue.push(stored.topicId);
    const live = liveById.get(stored.topicId);
    out.set(stored.topicId, {
      id: stored.topicId,
      title: live?.title ?? stored.title ?? stored.topicId,
      openable: live !== undefined,
    });
  }

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const childId of children.get(cur) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      queue.push(childId);
      const live = liveById.get(childId);
      if (live) out.set(childId, { id: childId, title: live.title, openable: true });
    }
  }

  return out;
}

export function sortAndPaginateTurns(
  turns: TurnChangeTurnSummary[],
  skip: number,
  limit: number,
): { turns: TurnChangeTurnSummary[]; more?: true } {
  turns.sort((a, b) => {
    if (b.at !== a.at) return b.at - a.at;
    if (b.turn !== a.turn) return b.turn - a.turn;
    const atId = a.topicId ?? '';
    const btId = b.topicId ?? '';
    return atId < btId ? -1 : atId > btId ? 1 : 0;
  });
  const page = turns.slice(skip, skip + limit);
  const more = skip + page.length < turns.length;
  return { turns: page, ...(more ? { more: true as const } : {}) };
}
