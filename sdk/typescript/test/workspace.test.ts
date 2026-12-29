import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  METHOD_NAME_RE,
  WORKSPACE_EXEC_CAPABILITY,
  WORKSPACE_FILES_CAPABILITY,
  WORKSPACE_METHODS,
  type WorkspaceExecReceipt,
  type WorkspaceGitResult,
  type WorkspaceOpenResult,
  type WorkspaceReadFileParams,
  type WorkspaceReadFileResult,
  type WorkspaceStatResult,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

test('workspace method names and capability constants match protocol rules', () => {
  assert.equal(WORKSPACE_FILES_CAPABILITY, 'workspace.files');
  assert.equal(WORKSPACE_EXEC_CAPABILITY, 'workspace.exec');
  for (const method of Object.values(WORKSPACE_METHODS)) {
    assert.match(method, METHOD_NAME_RE);
  }
});

test('workspace protocol payloads conform to TypeScript SDK shapes', () => {
  const filesFixture = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/payloads/workspace-files.json'),
      'utf8'
    )
  ) as {
    openResult: WorkspaceOpenResult;
    statResult: WorkspaceStatResult;
    readFileRequest: WorkspaceReadFileParams;
    readFileResult: WorkspaceReadFileResult;
  };
  assert.equal(filesFixture.openResult.workspaceRef, 'ws_example_01');
  assert.equal(filesFixture.statResult.exists, true);
  assert.equal(filesFixture.readFileRequest.offset, 262144);
  assert.equal(filesFixture.readFileResult.eof, true);
  assert.equal(filesFixture.readFileResult.totalSize, 262149);

  const execFixture = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, 'protocol/gateway-plugins/v1/payloads/workspace-exec.json'),
      'utf8'
    )
  ) as {
    execReceipt: WorkspaceExecReceipt;
    gitResult: WorkspaceGitResult;
  };
  assert.equal(execFixture.execReceipt.status, 'cancelled');
  assert.equal(execFixture.execReceipt.cancelled, true);
  assert.equal(execFixture.gitResult.exitCode, 0);
});
