import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GRANTS_METHODS,
  getScopeGrant,
  listScopeGrants,
  requestScopeGrant,
  revokeScopeGrant,
  type GrantRpcCaller,
} from '../src/index.js';

test('SDK grants.scope helpers forward request, get, list, and revoke', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const caller: GrantRpcCaller = {
    async request<TResult = unknown>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      return { ok: true } as TResult;
    },
  };

  await requestScopeGrant(caller, {
    operationId: 'op-req-1',
    scopeId: 'wf-1',
    agents: ['coder-a'],
    purposes: ['execute'],
    roots: ['/tmp/repo'],
    commands: { check: ['npm test'] },
    git: { targetBranches: ['main'], allowCheckoutFastForward: true },
  });
  assert.deepEqual(calls.at(-1), {
    method: GRANTS_METHODS.request,
    params: {
      operationId: 'op-req-1',
      scopeId: 'wf-1',
      agents: ['coder-a'],
      purposes: ['execute'],
      roots: ['/tmp/repo'],
      commands: { check: ['npm test'] },
      git: { targetBranches: ['main'], allowCheckoutFastForward: true },
    },
  });

  await getScopeGrant(caller, { grantId: 'grant_1' });
  assert.deepEqual(calls.at(-1), {
    method: GRANTS_METHODS.get,
    params: { grantId: 'grant_1' },
  });

  await listScopeGrants(caller, { scopeId: 'wf-1', includeRevoked: true });
  assert.deepEqual(calls.at(-1), {
    method: GRANTS_METHODS.list,
    params: { scopeId: 'wf-1', includeRevoked: true },
  });

  await revokeScopeGrant(caller, { operationId: 'op-rev-1', grantId: 'grant_1' });
  assert.deepEqual(calls.at(-1), {
    method: GRANTS_METHODS.revoke,
    params: { operationId: 'op-rev-1', grantId: 'grant_1' },
  });
});
