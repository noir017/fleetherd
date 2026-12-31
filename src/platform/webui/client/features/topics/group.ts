import type { Topic } from './types.js';

export type GroupableTopic = Pick<Topic, 'id' | 'parent' | 'managed'>;

const displayParentCache = new WeakMap<readonly GroupableTopic[], { len: number; map: ReadonlyMap<string, string> }>();

function compareAnchor(a: GroupableTopic, b: GroupableTopic): number {
  const primaryDiff = Number(b.managed?.role === 'primary') - Number(a.managed?.role === 'primary');
  if (primaryDiff !== 0) return primaryDiff;
  const rootDiff = Number(Boolean(b.managed?.groupRoot)) - Number(Boolean(a.managed?.groupRoot));
  if (rootDiff !== 0) return rootDiff;
  const visDiff =
    Number(a.managed?.visibility === 'collapsed') - Number(b.managed?.visibility === 'collapsed');
  if (visDiff !== 0) return visDiff;
  const aAt = a.managed?.createdAt ?? Number.MAX_SAFE_INTEGER;
  const bAt = b.managed?.createdAt ?? Number.MAX_SAFE_INTEGER;
  if (aAt !== bAt) return aAt - bAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Resolves the sidebar display parent for each topic without mutating real delegation (`Topic.parent`).
 * Real `parent` always takes precedence; otherwise topics sharing `managed.group` collapse under one
 * deterministic group entry (`role === 'primary'` first, then `managed.groupRoot`, then earliest `managed.createdAt`, then `id`).
 */
export function displayParents(topics: readonly GroupableTopic[]): ReadonlyMap<string, string> {
  const cached = displayParentCache.get(topics);
  if (cached && cached.len === topics.length) return cached.map;

  const ids = new Set<string>();
  for (const t of topics) ids.add(t.id);

  const out = new Map<string, string>();
  const groups = new Map<string, GroupableTopic[]>();
  for (const t of topics) {
    if (t.parent && t.parent !== t.id && ids.has(t.parent)) {
      out.set(t.id, t.parent);
      continue;
    }
    const group = t.managed?.group;
    if (!group) continue;
    let members = groups.get(group);
    if (!members) {
      members = [];
      groups.set(group, members);
    }
    members.push(t);
  }

  for (const members of groups.values()) {
    if (members.length < 2) continue;
    let anchor = members[0]!;
    for (let i = 1; i < members.length; i++) {
      const m = members[i]!;
      if (compareAnchor(m, anchor) < 0) anchor = m;
    }
    for (const m of members) {
      if (m.id !== anchor.id) out.set(m.id, anchor.id);
    }
  }

  displayParentCache.set(topics, { len: topics.length, map: out });
  return out;
}

export function displayParentOf(id: string, topics: readonly GroupableTopic[]): string | undefined {
  return displayParents(topics).get(id);
}
