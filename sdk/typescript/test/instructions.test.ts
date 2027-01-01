import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  INSTRUCTIONS_MANAGE_CAPABILITY,
  INSTRUCTIONS_METHODS,
  getInstructions,
  listInstructionProposals,
  listInstructionVersions,
  proposeInstructions,
  type InstructionsRpcCaller,
} from '../src/instructions.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

test('instructions.manage SDK helpers round-trip the protocol payload fixture', async () => {
  const fixturePath = path.resolve(
    THIS_DIR,
    '../../../../../protocol/gateway-plugins/v1/payloads/instructions-manage.json'
  );
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
    getResult: unknown;
    proposeRequest: {
      content: string;
      reason: string;
      baseVersion: number;
      ttlMs: number;
      proposerRole: 'main';
    };
    proposeResult: unknown;
    listProposalsRequest: { status: 'pending' };
    listProposalsResult: unknown;
    listVersionsResult: unknown;
  };

  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const caller: InstructionsRpcCaller = {
    async request<TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, params });
      if (method === INSTRUCTIONS_METHODS.get) return fixture.getResult as TResult;
      if (method === INSTRUCTIONS_METHODS.propose) return fixture.proposeResult as TResult;
      if (method === INSTRUCTIONS_METHODS.proposals) return fixture.listProposalsResult as TResult;
      if (method === INSTRUCTIONS_METHODS.versions) return fixture.listVersionsResult as TResult;
      throw new Error(`unexpected method ${method}`);
    },
  };

  assert.equal(INSTRUCTIONS_MANAGE_CAPABILITY, 'instructions.manage');
  const active = await getInstructions(caller);
  assert.equal(active.activeVersion, 2);

  const proposed = await proposeInstructions(caller, fixture.proposeRequest);
  assert.equal(proposed.proposal.status, 'pending');

  const proposals = await listInstructionProposals(caller, fixture.listProposalsRequest);
  assert.equal(proposals.proposals.length, 1);

  const versions = await listInstructionVersions(caller);
  assert.equal(versions.versions.length, 1);

  assert.deepEqual(
    calls.map((c) => c.method),
    ['instructions.get', 'instructions.propose', 'instructions.proposals', 'instructions.versions']
  );
});
