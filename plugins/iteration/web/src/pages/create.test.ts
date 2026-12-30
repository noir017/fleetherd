import assert from 'node:assert/strict';
import test from 'node:test';

import '../i18n/create.js';
import '../i18n/d2a.js';
import { translate } from '../core/i18n.js';
import { getPage, listListActions } from '../core/registry.js';
import type { PageContext } from '../core/types.js';
import {
  DRAFT_STORAGE_KEY,
  addRoleCandidate,
  buildDraftPayload,
  buildHostValidationIssues,
  clearDraft,
  defaultDraft,
  findCrossHostRoleAgents,
  loadDraft,
  moveRoleCandidate,
  removeRoleCandidate,
  resolveAgentHost,
  resolveDraftHost,
  saveDraft,
  splitCommandLines,
  type CreateMetaAgent,
  type StorageLike,
} from './create.js';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('create module self-registers page and list action', () => {
  assert.ok(getPage('create'), 'expected create page registered');
  const actions = listListActions();
  assert.ok(
    actions.some((a) => a.id === 'new-iteration'),
    'expected new-iteration list action registered',
  );
});

test('draft persistence saves, restores, and clears cleanly', () => {
  const storage = createMemoryStorage();
  const initial = loadDraft(storage);
  assert.equal(initial.restored, false);
  assert.equal(initial.draft.template, 'checklist');

  const d = defaultDraft();
  d.title = 'Payments cleanup';
  d.directory = '/tmp/repo';
  d.checklistText = 'T1: First\nT2: Second -> T1';
  d.roles.worker = [{ agentId: 'codex' }];
  saveDraft(d, storage);

  assert.ok(storage.getItem(DRAFT_STORAGE_KEY), 'expected draft stored');
  const restored = loadDraft(storage);
  assert.equal(restored.restored, true);
  assert.equal(restored.draft.title, 'Payments cleanup');
  assert.equal(restored.draft.directory, '/tmp/repo');
  assert.equal(restored.draft.roles.worker[0]?.agentId, 'codex');

  clearDraft(storage);
  const afterClear = loadDraft(storage);
  assert.equal(afterClear.restored, false);
  assert.equal(afterClear.draft.title, '');
});

test('role candidate helpers deduplicate, reorder, and remove', () => {
  let list = addRoleCandidate([], 'agent-a');
  list = addRoleCandidate(list, 'agent-b');
  list = addRoleCandidate(list, 'agent-a'); // duplicate ignored
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-a', 'agent-b'],
  );

  list = moveRoleCandidate(list, 1, -1);
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-b', 'agent-a'],
  );

  list = removeRoleCandidate(list, 0);
  assert.deepEqual(
    list.map((x) => x.agentId),
    ['agent-a'],
  );
});

test('buildDraftPayload normalizes command lines and omits empty lines', () => {
  const d = defaultDraft();
  d.title = 'Demo';
  d.directory = '/repo';
  d.prepareCommandsText = '  npm ci \n\n  npm run build  ';
  d.checkCommandsText = 'npm test\r\n';
  d.roles.worker = [{ agentId: 'w1' }];
  d.roles.reviewer = [{ agentId: 'r1' }];

  const payload = buildDraftPayload(d);
  assert.deepEqual(payload.commands.prepare, ['npm ci', 'npm run build']);
  assert.deepEqual(payload.commands.check, ['npm test']);
  assert.deepEqual(payload.commands.post, []);
  assert.deepEqual(splitCommandLines('\n  a \n\n b \n'), ['a', 'b']);
  assert.deepEqual(payload.roles.worker, [{ agentId: 'w1' }]);
  assert.deepEqual(payload.roles.manager, []);
});

const TEST_AGENTS: readonly CreateMetaAgent[] = [
  { agentId: 'worker-remote', host: 'devbox', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'reviewer-remote', host: 'devbox', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'worker-other', host: 'box-b', hostStatus: 'online', availability: 'available', quotaStatus: 'known' },
  { agentId: 'worker-local', host: 'local', hostStatus: 'local', availability: 'available', quotaStatus: 'known' },
  { agentId: 'legacy-local', hostStatus: 'local', availability: 'available', quotaStatus: 'known' },
  { agentId: 'unhosted-remote', hostStatus: 'online', availability: 'available', quotaStatus: 'unknown' },
];

test('resolveAgentHost and resolveDraftHost handle remote, local, switching, conflict, and missing metadata', () => {
  assert.equal(resolveAgentHost('worker-remote', TEST_AGENTS), 'devbox');
  assert.equal(resolveAgentHost('worker-local', TEST_AGENTS), 'local');
  assert.equal(resolveAgentHost('legacy-local', TEST_AGENTS), 'local');
  assert.equal(resolveAgentHost('codex@buildbox', []), 'buildbox');
  assert.equal(resolveAgentHost('unhosted-remote', TEST_AGENTS), '');
  assert.equal(resolveAgentHost('ghost-agent', TEST_AGENTS), '');

  // Empty workers -> undetermined (not silently local)
  const d = defaultDraft();
  assert.equal(d.host, '');
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'none', host: '' });

  // Remote same-host workers + reviewer
  d.roles.worker = [{ agentId: 'worker-remote' }];
  d.roles.reviewer = [{ agentId: 'reviewer-remote' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'devbox', isRemote: true });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, 'devbox');
  assert.deepEqual(findCrossHostRoleAgents('devbox', d.roles, TEST_AGENTS), []);

  // Mixing remote worker with local reviewer is detected
  d.roles.reviewer = [{ agentId: 'worker-local' }];
  assert.deepEqual(findCrossHostRoleAgents('devbox', d.roles, TEST_AGENTS), [
    { agentId: 'worker-local', host: 'local' },
  ]);

  // Mixing two workers on different hosts -> conflict
  d.roles.worker = [{ agentId: 'worker-remote' }, { agentId: 'worker-other' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), {
    kind: 'conflict',
    host: 'devbox',
    hosts: ['devbox', 'box-b'],
  });

  // Removing conflicting worker restores single host; removing all clears host
  d.roles.worker = removeRoleCandidate(d.roles.worker, 1);
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'devbox', isRemote: true });
  d.roles.worker = removeRoleCandidate(d.roles.worker, 0);
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'none', host: '' });

  // Switching to local worker resolves to local
  d.roles.worker = [{ agentId: 'worker-local' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), { kind: 'resolved', host: 'local', isRemote: false });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, 'local');

  // Missing host metadata does not silently fall back to local
  d.roles.worker = [{ agentId: 'unhosted-remote' }];
  assert.deepEqual(resolveDraftHost(d, TEST_AGENTS), {
    kind: 'missing',
    host: '',
    missingAgents: ['unhosted-remote'],
  });
  assert.equal(buildDraftPayload(d, TEST_AGENTS).host, '');

  const tEn = (key: string, vars?: Record<string, string | number>) => translate('en', key, vars);
  const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
  const missingIssuesEn = buildHostValidationIssues(
    resolveDraftHost(d, TEST_AGENTS),
    d.roles,
    TEST_AGENTS,
    true,
    [],
    tEn,
  );
  assert.equal(missingIssuesEn.length, 1);
  assert.equal(missingIssuesEn[0]?.code, 'host_unknown');
  assert.match(missingIssuesEn[0]?.message ?? '', /unhosted-remote/);

  const missingIssuesZh = buildHostValidationIssues(
    resolveDraftHost(d, TEST_AGENTS),
    d.roles,
    TEST_AGENTS,
    true,
    [],
    tZh,
  );
  assert.equal(missingIssuesZh.length, 1);
  assert.match(missingIssuesZh[0]?.messageZh ?? '', /unhosted-remote/);
});

// Minimal template tree inspector for exercising mounted create page SDK calls without a browser DOM.
interface RenderedTemplate {
  readonly __tpl: true;
  readonly strings: TemplateStringsArray;
  readonly values: readonly unknown[];
}

function isRenderedTemplate(v: unknown): v is RenderedTemplate {
  return Boolean(v && typeof v === 'object' && (v as RenderedTemplate).__tpl === true);
}

function flattenTemplateText(v: unknown): string {
  if (v === null || v === undefined || typeof v === 'boolean') return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map(flattenTemplateText).join('');
  if (isRenderedTemplate(v)) {
    let out = '';
    for (let i = 0; i < v.strings.length; i++) {
      out += v.strings[i] ?? '';
      if (i < v.values.length) {
        const val = v.values[i];
        if (typeof val !== 'function') out += flattenTemplateText(val);
      }
    }
    return out;
  }
  return '';
}

function findRoleBox(root: unknown, role: string): RenderedTemplate | undefined {
  if (Array.isArray(root)) {
    for (const item of root) {
      const found = findRoleBox(item, role);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRenderedTemplate(root)) return undefined;
  if ((root.strings[0] ?? '').includes('data-role=') && root.values[0] === role) {
    return root;
  }
  for (const val of root.values) {
    const found = findRoleBox(val, role);
    if (found) return found;
  }
  return undefined;
}

function findBinding(root: unknown, markerRegex: RegExp, attrPrefix: string): unknown {
  if (Array.isArray(root)) {
    for (const item of root) {
      const found = findBinding(item, markerRegex, attrPrefix);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRenderedTemplate(root)) return undefined;
  for (let i = 0; i < root.values.length; i++) {
    const chunk = root.strings[i] ?? '';
    const prev = root.strings.slice(0, i + 1).join('');
    if (markerRegex.test(prev) && chunk.trimEnd().endsWith(attrPrefix)) {
      return root.values[i];
    }
    const nested = findBinding(root.values[i], markerRegex, attrPrefix);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test('mounted create page sends resolved remote/local host to ui.create.preview and ui.create.start, and blocks mixed/missing hosts', async () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  const storage = createMemoryStorage();
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ replaceChildren: () => {} }),
  };
  (globalThis as { window?: unknown }).window = { localStorage: storage };

  try {
    // Seed a restored draft with stale host='local' while worker+reviewer are on remote 'devbox'.
    const staleDraft = defaultDraft();
    staleDraft.host = 'local';
    staleDraft.title = 'Remote project';
    staleDraft.directory = '/srv/repo';
    staleDraft.checklistText = 'T1: Ship feature';
    staleDraft.roles.worker = [{ agentId: 'worker-remote' }];
    staleDraft.roles.reviewer = [{ agentId: 'reviewer-remote' }];
    saveDraft(staleDraft, storage);

    const previewCalls: Record<string, unknown>[] = [];
    const startCalls: Record<string, unknown>[] = [];
    let latestTree: unknown = null;
    let navigated: unknown = null;

    const page = getPage('create');
    assert.ok(page, 'expected create page');

    const ctx: PageContext = {
      sdk: {
        call: async (method: string, params?: unknown) => {
          if (method === 'ui.create.meta') {
            return {
              agents: TEST_AGENTS,
              agentsAvailable: true,
              templates: [{ id: 'checklist', enabled: true, comingSoon: false, requiresManager: false }],
              revision: 1,
              latestSeq: 1,
            };
          }
          if (method === 'ui.create.preview') {
            const p = (params ?? {}) as Record<string, unknown>;
            previewCalls.push(p);
            const host = typeof p.host === 'string' && p.host ? p.host : 'local';
            const roles = (p.roles ?? {}) as {
              worker?: { agentId: string }[];
              reviewer?: { agentId: string }[];
              manager?: { agentId: string }[];
            };
            const allAgents = [
              ...(roles.worker ?? []).map((x) => ({ agentId: x.agentId, roles: ['worker'] })),
              ...(roles.reviewer ?? []).map((x) => ({ agentId: x.agentId, roles: ['reviewer'] })),
              ...(roles.manager ?? []).map((x) => ({ agentId: x.agentId, roles: ['manager'] })),
            ];
            const issues: { field: string; code: string; message: string; messageZh: string }[] = [];
            for (const ag of allAgents) {
              const agHost = resolveAgentHost(ag.agentId, TEST_AGENTS);
              if (agHost && agHost !== host) {
                issues.push({
                  field: 'roles',
                  code: 'agent_host_mismatch',
                  message: `Selected agent "${ag.agentId}" runs on "${agHost}", not on "${host}".`,
                  messageZh: `Mismatch ${ag.agentId}`,
                });
              }
            }
            return {
              valid: issues.length === 0 && (roles.worker?.length ?? 0) > 0,
              issues,
              parsed: { valid: true, tasks: [{ line: 1, id: 'T1', title: 'Ship feature' }], edges: [], errors: [] },
              summary: {
                title: String(p.title ?? ''),
                template: 'checklist',
                taskCount: 1,
                edgeCount: 0,
                host,
                directory: String(p.directory ?? ''),
                workspaceMode: 'worktree',
                targetBranch: 'main',
                agents: allAgents,
                purposes: ['work', 'verify'],
                commands: {},
                maxConcurrency: 2,
                workerDailyTokenLimit: 0,
                managerDailyTokenLimit: 0,
                verificationMode: 'all',
                acceptanceMode: 'on_demand',
                planReviewMode: 'first_review',
              },
              requiresReauth: [],
              noReauthNeeded: [],
            };
          }
          if (method === 'ui.create.start') {
            const p = (params ?? {}) as Record<string, unknown>;
            startCalls.push(p);
            return { iterationId: 'iter-1', grantId: 'grant-1', status: 'running', taskCount: 1, revision: 2, latestSeq: 2 };
          }
          return { ok: true };
        },
      } as unknown as PageContext['sdk'],
      ui: {
        html: (strings: TemplateStringsArray, ...values: unknown[]): RenderedTemplate => ({
          __tpl: true,
          strings,
          values,
        }),
        render: (tpl: unknown) => {
          latestTree = tpl;
        },
        renderTag: (opts: { label: string }) => `[tag:${opts.label}]`,
        renderNotice: (opts: { message: string }) => `[notice:${opts.message}]`,
        showToast: () => {},
        icon: () => '',
      } as unknown as PageContext['ui'],
      container: { replaceChildren: () => {} } as unknown as HTMLElement,
      route: { page: 'create' },
      locale: 'en',
      t: (key, vars) => translate('en', key, vars),
      navigate: (route) => {
        navigated = route;
      },
      recordCursor: () => {},
      onPush: () => () => {},
    };

    const handle = await page.mount(ctx);
    await flushMicrotasks();

    // 1. Restored remote draft resolves to 'devbox' and previews with host='devbox'.
    assert.equal(previewCalls.length, 1);
    assert.equal(previewCalls[0]?.host, 'devbox');
    const textAfterRemoteLoad = flattenTemplateText(latestTree);
    assert.ok(textAfterRemoteLoad.includes('devbox'), 'expected target host devbox rendered on page');
    assert.ok(textAfterRemoteLoad.includes('devbox (Remote)'), 'expected target host in pre-start summary');
    assert.equal(findBinding(latestTree, /data-testid="start-iteration-btn"/, '?disabled='), false);

    // 2. Switching worker to local while reviewer is still remote -> mixed host blocks Start.
    const workerBox = findRoleBox(latestTree, 'worker');
    assert.ok(workerBox, 'expected worker role box');
    const removeWorker = findBinding(workerBox, /×\s*<\/button>$/m, '@click=') ??
      findBinding(workerBox, /title=/, '@click=');
    // Find the remove button handler specifically (3rd button in role actions, after moveUp & moveDown).
    const roleListItems = findBinding(workerBox, /class="iter-role-actions"/, '@click=');
    assert.ok(removeWorker || roleListItems);
    const workerActionHandlers: (() => void)[] = [];
    const collectClicks = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach(collectClicks);
        return;
      }
      if (!isRenderedTemplate(node)) return;
      for (let i = 0; i < node.values.length; i++) {
        if ((node.strings[i] ?? '').trimEnd().endsWith('@click=') && typeof node.values[i] === 'function') {
          workerActionHandlers.push(node.values[i] as () => void);
        }
        collectClicks(node.values[i]);
      }
    };
    collectClicks(workerBox);
    const removeWorkerBtn = workerActionHandlers.at(-1);
    assert.ok(typeof removeWorkerBtn === 'function', 'expected worker remove handler');
    removeWorkerBtn();
    await flushMicrotasks();
    assert.equal(previewCalls.at(-1)?.host, '');
    assert.equal(findBinding(latestTree, /data-testid="start-iteration-btn"/, '?disabled='), true);

    const workerBoxAfterRemove = findRoleBox(latestTree, 'worker');
    const addWorkerSelect = findBinding(workerBoxAfterRemove, /<select/, '@change=') as
      | ((e: { target: { value: string } }) => void)
      | undefined;
    assert.ok(typeof addWorkerSelect === 'function', 'expected worker select handler');
    addWorkerSelect({ target: { value: 'worker-local' } });
    await flushMicrotasks();
    assert.equal(previewCalls.at(-1)?.host, 'local');
    assert.equal(findBinding(latestTree, /data-testid="start-iteration-btn"/, '?disabled='), true);

    // 3. Clicking Start while mixed-host is blocked does not call ui.create.start.
    const startHandlerMixed = findBinding(latestTree, /data-testid="start-iteration-btn"/, '@click=') as () => void;
    startHandlerMixed();
    await flushMicrotasks();
    assert.equal(startCalls.length, 0);

    // 4. Switching reviewer to local -> same-host local passes and ui.create.start receives host='local'.
    const reviewerBox = findRoleBox(latestTree, 'reviewer');
    assert.ok(reviewerBox, 'expected reviewer role box');
    const reviewerActionHandlers: (() => void)[] = [];
    const collectRevClicks = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach(collectRevClicks);
        return;
      }
      if (!isRenderedTemplate(node)) return;
      for (let i = 0; i < node.values.length; i++) {
        if ((node.strings[i] ?? '').trimEnd().endsWith('@click=') && typeof node.values[i] === 'function') {
          reviewerActionHandlers.push(node.values[i] as () => void);
        }
        collectRevClicks(node.values[i]);
      }
    };
    collectRevClicks(reviewerBox);
    const removeReviewerBtn = reviewerActionHandlers.at(-1);
    assert.ok(typeof removeReviewerBtn === 'function', 'expected reviewer remove handler');
    removeReviewerBtn();
    await flushMicrotasks();
    const reviewerBoxAfterRemove = findRoleBox(latestTree, 'reviewer');
    const addReviewerSelect = findBinding(reviewerBoxAfterRemove, /<select/, '@change=') as
      | ((e: { target: { value: string } }) => void)
      | undefined;
    assert.ok(typeof addReviewerSelect === 'function', 'expected reviewer select handler');
    addReviewerSelect({ target: { value: 'worker-local' } });
    await flushMicrotasks();
    assert.equal(previewCalls.at(-1)?.host, 'local');
    assert.equal(findBinding(latestTree, /data-testid="start-iteration-btn"/, '?disabled='), false);
    const startHandlerLocal = findBinding(latestTree, /data-testid="start-iteration-btn"/, '@click=') as () => void;
    startHandlerLocal();
    await flushMicrotasks();
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0]?.host, 'local');
    assert.deepEqual(navigated, { page: 'detail', iterationId: 'iter-1' });

    handle.dispose();

    // 5. Fresh mount with remote same-host draft -> ui.create.start receives host='devbox'.
    saveDraft(staleDraft, storage);
    startCalls.length = 0;
    const handle2 = await page.mount(ctx);
    await flushMicrotasks();
    assert.equal(findBinding(latestTree, /data-testid="start-iteration-btn"/, '?disabled='), false);
    const startHandlerRemote = findBinding(latestTree, /data-testid="start-iteration-btn"/, '@click=') as () => void;
    startHandlerRemote();
    await flushMicrotasks();
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0]?.host, 'devbox');
    handle2.dispose();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
  }
});
