import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readRawConfigIfExists } from '../../src/config/load.js';
import type { Config } from '../../src/config/schema.js';
import { handlePluginManage } from '../../src/daemon/plugins/chat-manage.js';
import {
  PluginInstructionsStore,
  registerInstructionsManageCapability,
} from '../../src/daemon/plugins/instructions.js';
import { buildGatewayPluginsPanel } from '../../src/daemon/plugins/panel.js';
import { registerSessionsActionsCapability } from '../../src/daemon/plugins/session-actions.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from '../../src/daemon/plugins/supervisor.js';
import { defineCapabilityMethod, PluginCapabilityRegistry } from '../../src/daemon/plugins/capabilities.js';
import { NATIVE_TOOLS } from '../../src/ipc/tools.js';
import { z } from 'zod';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 120_000);

const tmpDirs: string[] = [];
const prevEnv = {
  FLEETHERD_CONFIG: process.env.FLEETHERD_CONFIG,
  FLEETHERD_CONFIG_DIR: process.env.FLEETHERD_CONFIG_DIR,
};

function makeIsolatedEnv(): { dir: string; cfgPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s01-'));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    cfgPath,
    [
      'agents:',
      '  - id: claude',
      '    harness: claude',
      '    cwd: /tmp',
      '  - id: codex',
      '    harness: codex',
      '    cwd: /tmp',
      'platforms: {}',
      '',
    ].join('\n'),
    'utf8'
  );
  process.env.FLEETHERD_CONFIG = cfgPath;
  process.env.FLEETHERD_CONFIG_DIR = dir;
  return { dir, cfgPath };
}

afterEach(() => {
  if (prevEnv.FLEETHERD_CONFIG === undefined) delete process.env.FLEETHERD_CONFIG;
  else process.env.FLEETHERD_CONFIG = prevEnv.FLEETHERD_CONFIG;
  if (prevEnv.FLEETHERD_CONFIG_DIR === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
  else process.env.FLEETHERD_CONFIG_DIR = prevEnv.FLEETHERD_CONFIG_DIR;
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitForRunning(supervisor: GatewayPluginSupervisor, pluginId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = supervisor.list().find((s) => s.id === pluginId || s.configId === pluginId);
    if (snap?.state === 'running') return;
    if (snap?.state === 'failed' || snap?.state === 'rejected') {
      throw new Error(`plugin ${pluginId} entered ${snap.state}: ${snap.reason ?? ''}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for plugin ${pluginId} to reach running`);
}

describe('Super Agent S01 end-to-end (isolated gateway, WebUI closed)', () => {
  it('verifies default-off, chat enable/disable/recover, single pinned primary topic, 0 MCP tool growth, settings parity, SQLite persistence, and instructions governance', async () => {
    const { dir } = makeIsolatedEnv();
    const now = 1_735_689_600_000;

    // Minimal in-memory topics.manage registry matching gateway topics.ensure idempotency contract
    // so we can assert pinned primary topic uniqueness across repeated enables without WebUI.
    const topicsByKey = new Map<string, { topicId: string; key: string; agentId: string; title: string; pinned: boolean }>();
    let topicSeq = 0;
    const instructionsStore = new PluginInstructionsStore({
      baseDir: dir,
      clock: { now: () => now },
    });
    const registry = new PluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);
    registerInstructionsManageCapability(registry, instructionsStore);
    registry.register({
      name: 'agents.health',
      methods: {
        'agents.health': defineCapabilityMethod({
          paramsSchema: z.object({}).passthrough(),
          handler: () => ({
            agents: [
              { agentId: 'claude', availability: 'available', activeTurns: 0 },
              { agentId: 'codex', availability: 'available', activeTurns: 0 },
            ],
          }),
        }),
      },
    });
    registry.register({
      name: 'topics.manage',
      methods: {
        'topics.ensure': defineCapabilityMethod({
          paramsSchema: z.object({
            operationId: z.string(),
            key: z.string(),
            role: z.string().optional(),
            agentId: z.string(),
            title: z.string().optional(),
            model: z.string().optional(),
            effort: z.string().optional(),
            pinned: z.boolean().optional(),
          }).passthrough(),
          handler: (params, ctx) => {
            const composite = `${ctx.pluginId}:${params.key}`;
            const existing = topicsByKey.get(composite);
            if (existing) {
              existing.agentId = params.agentId;
              if (params.title) existing.title = params.title;
              if (params.pinned !== undefined) existing.pinned = params.pinned;
              return { topic: existing, created: false };
            }
            topicSeq += 1;
            const created = {
              topicId: `web:main/topic-${topicSeq}`,
              key: params.key,
              agentId: params.agentId,
              title: params.title ?? 'Super Agent',
              pinned: params.pinned === true,
            };
            topicsByKey.set(composite, created);
            return { topic: created, created: true };
          },
        }),
      },
    });

    const baseConfig: GatewayPluginSupervisorConfig = {
      agents: [
        { id: 'claude', harness: 'claude', cwd: '/tmp' },
        { id: 'codex', harness: 'codex', cwd: '/tmp' },
      ] as Config['agents'],
      platforms: {},
      plugins: [],
    };

    const supervisor = new GatewayPluginSupervisor({
      configDir: dir,
      bundledDir: BUNDLED_DIR,
      registry,
      instructionsStore,
      clock: {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t),
        now: () => now,
      },
    });
    const panel = buildGatewayPluginsPanel(supervisor);

    const reloadFromDisk = async (): Promise<{ ok: boolean; summary: string }> => {
      const raw = readRawConfigIfExists() ?? {};
      const plugins = Array.isArray(raw.plugins) ? (raw.plugins as Config['plugins']) : [];
      supervisor.configure({ ...baseConfig, plugins });
      await supervisor.whenIdle();
      return { ok: true, summary: 'reloaded' };
    };

    const ordinaryChat = {
      supervisor,
      bundledDir: BUNDLED_DIR,
      reloadAll: reloadFromDisk,
      callerRole: 'ordinary' as const,
      callerActor: 'chat:ordinary:conv-user',
      callerConversationId: 'web:main/conv-user',
      callerTurn: 1,
    };

    const sessionCtx = {
      conversation: 'web:main/conv-user',
      platform: 'web',
      agent: 'claude',
      turn: 1,
    };

    try {
      // 1. Default disabled: zero processes spawned.
      supervisor.configure(baseConfig);
      await supervisor.whenIdle();
      expect(supervisor.list()).toHaveLength(0);

      // Record global MCP tool list for ordinary sessions BEFORE enabling super-agent.
      const nativeBefore = NATIVE_TOOLS.map((t) => t.name);
      const pluginMcpBefore = supervisor.listMcpTools('web:main/conv-user');

      // 2. Enable super-agent from ordinary chat (WebUI closed).
      const enable1 = await handlePluginManage({ kind: 'plugin-manage', op: 'enable', plugin: 'super-agent' }, ordinaryChat);
      expect(enable1.ok).toBe(true);
      await waitForRunning(supervisor, 'super-agent');

      // 3. Global MCP tool list AFTER enabling must NOT grow.
      expect(NATIVE_TOOLS.map((t) => t.name)).toEqual(nativeBefore);
      expect(supervisor.listMcpTools('web:main/conv-user')).toEqual(pluginMcpBefore);

      // The topic is made after the plugin says it is ready, however long a busy machine takes over it.
      await vi.waitFor(() => expect(topicsByKey.has('super-agent:main')).toBe(true), { timeout: 15_000 });
      const primary1 = topicsByKey.get('super-agent:main');
      expect(primary1).toBeDefined();
      expect(primary1?.pinned).toBe(true);
      expect(topicsByKey.size).toBe(1);

      // 4. Disable and recover from ordinary chat -> still only ONE pinned primary topic.
      const disabled = await handlePluginManage({ kind: 'plugin-manage', op: 'disable', plugin: 'super-agent' }, ordinaryChat);
      expect(disabled.ok).toBe(true);
      expect(
        supervisor.list().find((s) => s.id === 'super-agent' || s.configId === 'super-agent')?.state
      ).toBe('disabled');

      const enable2 = await handlePluginManage({ kind: 'plugin-manage', op: 'enable', plugin: 'super-agent' }, ordinaryChat);
      expect(enable2.ok).toBe(true);
      await waitForRunning(supervisor, 'super-agent');
      const callAction = (action: string, params: Record<string, unknown> = {}) =>
        supervisor.callSessionAction({ pluginId: 'super-agent', action, params, context: sessionCtx });
      // It reads its settings and opens its store after it says it is ready; the topic is the last thing it sees to.
      const started = (): Promise<unknown> =>
        vi.waitFor(async () => expect(await callAction('status')).toMatchObject({ result: { primaryTopic: { topicId: expect.any(String) } } }), {
          timeout: 15_000,
        });
      await started();

      expect(topicsByKey.size).toBe(1);
      expect(topicsByKey.get('super-agent:main')?.topicId).toBe(primary1?.topicId);

      // 5. Settings changed from chat read back identically via WebUI GatewayPluginsPanel + super-agent roles action.
      const badSet = await handlePluginManage(
        {
          kind: 'plugin-manage',
          op: 'set',
          plugin: 'super-agent',
          values: { 'runtime.max_concurrent_work': 999 },
        },
        ordinaryChat
      );
      expect(badSet.ok).toBe(false);
      expect(badSet.code).toBe('validation_failed');

      const goodSet = await handlePluginManage(
        {
          kind: 'plugin-manage',
          op: 'set',
          plugin: 'super-agent',
          values: {
            'roles.main.agent': 'claude',
            'roles.main.effort': 'medium',
            'roles.work.agent': 'codex',
            'runtime.archive_delay_hours': 0,
            'runtime.max_concurrent_work': 5,
          },
        },
        ordinaryChat
      );
      expect(goodSet.ok).toBe(true);

      const webuiDetail = panel.detail('super-agent');
      expect(webuiDetail).toBeDefined();
      const items = webuiDetail?.settings?.groups.flatMap((g) => g.items) ?? [];
      expect(items.find((i) => i.key === 'roles.main.agent')?.value).toBe('claude');
      expect(items.find((i) => i.key === 'roles.work.agent')?.value).toBe('codex');
      expect(items.find((i) => i.key === 'runtime.archive_delay_hours')?.value).toBe(0);
      expect(items.find((i) => i.key === 'runtime.max_concurrent_work')?.value).toBe(5);

      const rolesRes = await callAction('roles');
      expect(rolesRes.ok).toBe(true);
      if (rolesRes.ok) {
        const resolved = (rolesRes.result as { resolved: { main: { agent: string; effort: string }; duty: { agent: string; effort: string; inherited: boolean }; work: { agent: string; effort: string; inherited: boolean } } }).resolved;
        expect(resolved.main.agent).toBe('claude');
        expect(resolved.duty.agent).toBe('claude');
        expect(resolved.duty.effort).toBe('medium');
        expect(resolved.duty.inherited).toBe(true);
        expect(resolved.work.agent).toBe('codex');
        expect(resolved.work.effort).toBe('medium');
        expect(resolved.work.inherited).toBe(false);
      }

      // 6. SQLite persistence across plugin disable/restart.
      const upsertRes = await callAction('records.upsert', {
        id: 'job-1',
        title: 'Audit logs',
        status: 'running',
        summary: 'in progress',
      });
      expect(upsertRes.ok).toBe(true);
      const curRes = await callAction('cursors.set', { name: 'events.inbox', value: 'cursor-101' });
      expect(curRes.ok).toBe(true);
      const rcptRes = await callAction('receipts.record', {
        id: 'rcpt-101',
        kind: 'notify',
        target: 'web:main/conv-user',
        status: 'sent',
      });
      expect(rcptRes.ok).toBe(true);

      // 7. Behavioral instructions: propose -> negative guards -> confirmed apply -> concurrent conflict -> pending draft ignored on restart -> rollback.
      const prop1 = await callAction('instructions.propose', {
        content: 'Always confirm before restarting services.\n',
        reason: 'safety rule',
        ttlMs: 60_000,
      });
      expect(prop1.ok).toBe(true);
      const prop1Id = (prop1.ok ? (prop1.result as { proposal: { id: string; diff: string } }).proposal.id : '');
      expect(prop1Id).toMatch(/^prop_/);
      expect((prop1.ok ? (prop1.result as { proposal: { diff: string } }).proposal.diff : '')).toContain('+Always confirm before restarting services.');

      // Unconfirmed apply refused.
      const unconfirmed = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'apply', proposalId: prop1Id, confirm: false },
        ordinaryChat
      );
      expect(unconfirmed.ok).toBe(false);

      // Duty session self-approval refused.
      const dutyAttempt = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'apply', proposalId: prop1Id, confirm: true },
        { ...ordinaryChat, callerRole: 'duty', callerActor: 'chat:duty:conv-duty', callerConversationId: 'conv-duty', callerTurn: 2 }
      );
      expect(dutyAttempt.ok).toBe(false);
      expect(dutyAttempt.code).toBe('duty_cannot_self_approve');

      // Same-conversation same-turn self-approval refused (proposerConversationId + proposerTurn propagated from SessionActionContext).
      const sameTurnAttempt = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'apply', proposalId: prop1Id, confirm: true },
        { ...ordinaryChat, callerConversationId: 'web:main/conv-user', callerTurn: 1 }
      );
      expect(sameTurnAttempt.ok).toBe(false);
      expect(sameTurnAttempt.code).toBe('same_turn_self_approval');

      // Concurrent proposal on same baseVersion=0.
      const prop2 = await callAction('instructions.propose', {
        content: 'Competing rule\n',
        reason: 'competing',
        baseVersion: 0,
      });
      expect(prop2.ok).toBe(true);
      const prop2Id = prop2.ok ? (prop2.result as { proposal: { id: string } }).proposal.id : '';

      // Confirmed apply of prop1 succeeds.
      const applied1 = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'apply', proposalId: prop1Id, confirm: true },
        { ...ordinaryChat, callerTurn: 2 }
      );
      expect(applied1.ok).toBe(true);

      // Competing same-base proposal prop2 is now rejected!
      const applied2 = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'apply', proposalId: prop2Id, confirm: true },
        { ...ordinaryChat, callerTurn: 3 }
      );
      expect(applied2.ok).toBe(false);

      // Submit an unconfirmed draft v2, then restart super-agent.
      const draftV2 = await callAction('instructions.propose', {
        content: 'Unconfirmed draft v2\n',
        reason: 'pending only',
      });
      expect(draftV2.ok).toBe(true);

      // Restart super-agent (disable -> enable) and verify SQLite + active-only instructions survive!
      await handlePluginManage({ kind: 'plugin-manage', op: 'disable', plugin: 'super-agent' }, ordinaryChat);
      await handlePluginManage({ kind: 'plugin-manage', op: 'enable', plugin: 'super-agent' }, ordinaryChat);
      await waitForRunning(supervisor, 'super-agent');
      await started();

      const gotRec = await callAction('records.get', { id: 'job-1' });
      expect(gotRec.ok).toBe(true);
      if (gotRec.ok) {
        expect((gotRec.result as { found: boolean; record: { summary: string } }).found).toBe(true);
        expect((gotRec.result as { record: { summary: string } }).record.summary).toBe('in progress');
      }
      const gotCur = await callAction('cursors.get', { name: 'events.inbox' });
      expect(gotCur.ok).toBe(true);
      if (gotCur.ok) {
        expect((gotCur.result as { cursor: { value: string } }).cursor.value).toBe('cursor-101');
      }
      const gotRcpts = await callAction('receipts.list', { kind: 'notify' });
      expect(gotRcpts.ok).toBe(true);
      if (gotRcpts.ok) {
        expect((gotRcpts.result as { receipts: Array<{ id: string }> }).receipts).toHaveLength(1);
      }

      // Active instructions after restart must be v1 ONLY (NOT draftV2).
      const instrAfterRestart = await callAction('instructions.status');
      expect(instrAfterRestart.ok).toBe(true);
      if (instrAfterRestart.ok) {
        const active = (instrAfterRestart.result as { active: { activeVersion: number; content: string; pendingCount: number } }).active;
        expect(active.activeVersion).toBe(1);
        expect(active.content).toBe('Always confirm before restarting services.\n');
        expect(active.pendingCount).toBe(1);
      }

      // Rollback to v0 (plugin default instructions) with confirm=true.
      const rb = await handlePluginManage(
        { kind: 'plugin-manage', op: 'instructions', plugin: 'super-agent', subop: 'rollback', targetVersion: 0, confirm: true },
        { ...ordinaryChat, callerTurn: 4 }
      );
      expect(rb.ok).toBe(true);
      const instrAfterRb = await callAction('instructions.status');
      expect(instrAfterRb.ok).toBe(true);
      if (instrAfterRb.ok) {
        const active = (instrAfterRb.result as { active: { activeVersion: number; content: string } }).active;
        expect(active.activeVersion).toBe(2);
        expect(active.content).toContain('plugin-actions super-agent');
        expect(active.content).toContain('tasks.delegate');
      }
    } finally {
      await supervisor.stop();
    }
  }, 30_000);
});
