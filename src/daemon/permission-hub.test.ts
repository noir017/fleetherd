import { describe, expect, it, vi } from 'vitest';
import { secrets } from '../config/redact.js';
import type { AgentPermissionRequest, ConversationId } from '../types.js';
import { HumanPresenceTracker } from './human-presence.js';
import {
  PermissionHub,
  SUPER_AGENT_PLUGIN_ID,
  type PermissionProxyPolicy,
} from './permission-hub.js';

const BASE_REQUEST: AgentPermissionRequest = {
  title: 'Run shell command',
  options: [
    { optionId: 'allow-once', label: 'Allow once', allows: true, always: false },
    { optionId: 'allow-always', label: 'Allow always', allows: true, always: true },
    { optionId: 'reject-once', label: 'Reject', allows: false, always: false },
  ],
};

const WORK_POLICY: PermissionProxyPolicy = {
  enabled: true,
  scope: 'work_sessions',
  allowedAgents: [],
  excludedAgents: [],
  offlineThresholdMs: 30 * 60_000,
};

describe('PermissionHub (Security Invariants #1 & #6)', () => {
  it('enforces single settlement, deadline preservation, withdrawal, and self-approval denial', () => {
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const presence = new HumanPresenceTracker({ clock });
    presence.recordHumanActivity({ source: 'webui:pointer', platform: 'web' });
    now += 31 * 60_000; // offline

    const hub = new PermissionHub({
      presence,
      clock,
      isPluginReady: (id) => id === SUPER_AGENT_PLUGIN_ID,
    });
    const settleExternal = vi.fn(() => true);
    const reqId = hub.register({
      topicId: 'web:main/work-1' as ConversationId,
      agentId: 'worker-a',
      request: BASE_REQUEST,
      timeoutMs: 60 * 60_000,
      isWorkSession: true,
      ownerPluginId: SUPER_AGENT_PLUGIN_ID,
      settleExternal,
    });

    // Self-approval forbidden
    const selfRes = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'self check',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/work-1',
      callerAgentId: 'worker-a',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) expect(selfRes.code).toBe('self_approval_forbidden');

    // Permanent option forbidden
    const permRes = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-always',
      reason: 'try always',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(permRes.ok).toBe(false);
    if (!permRes.ok) expect(permRes.code).toBe('permanent_option_forbidden');

    // Valid single-use approval settles once
    const okRes = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'safe build step',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(okRes.ok).toBe(true);
    expect(settleExternal).toHaveBeenCalledOnce();

    // Duplicate answer fails
    const dupRes = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'reject-once',
      reason: 'late',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.code).toBe('not_found');
  });

  it('fails closed on unknown presence after restart, online human return, expired, withdrawn, and unknown identity', () => {
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const presence = new HumanPresenceTracker({ clock });
    const hub = new PermissionHub({
      presence,
      clock,
      isPluginReady: (id) => id === SUPER_AGENT_PLUGIN_ID,
    });

    const ac = new AbortController();
    const reqId = hub.register({
      topicId: 'web:main/work-2' as ConversationId,
      agentId: 'worker-a',
      request: BASE_REQUEST,
      timeoutMs: 10 * 60_000,
      isWorkSession: true,
      ownerPluginId: SUPER_AGENT_PLUGIN_ID,
      withdrawn: ac.signal,
      settleExternal: () => true,
    });

    // 1) Unknown presence after restart -> presence_unknown
    const r1 = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'restart test',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('presence_unknown');

    // 2) Human activity -> online -> human_online
    presence.recordHumanActivity({ source: 'im:message', platform: 'telegram' });
    const r2 = hub.decide({
      requestId: reqId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'online test',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('human_online');

    // 3) Unverified identity -> identity_unknown
    const r3 = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'forged',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/primary',
      identityVerified: false,
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.code).toBe('identity_unknown');

    // 4) Withdrawn -> withdrawn
    ac.abort();
    const r4 = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'after withdraw',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/primary',
      identityVerified: true,
    });
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.code).toBe('withdrawn');

    // 5) Expired -> expired
    const reqExp = hub.register({
      topicId: 'web:main/work-3' as ConversationId,
      agentId: 'worker-a',
      request: BASE_REQUEST,
      timeoutMs: 5_000,
      isWorkSession: true,
      ownerPluginId: SUPER_AGENT_PLUGIN_ID,
      settleExternal: () => true,
    });
    now += 5_000;
    const r5 = hub.decide({
      requestId: reqExp,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'expired',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/primary',
      identityVerified: true,
    });
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.code).toBe('expired');
  });

  it('enforces scope, human control, private agents, other plugins, escalation, and redaction', () => {
    secrets.add(['sk-super-secret-token-9999']);
    let now = 1_700_000_000_000;
    const clock = { now: () => now };
    const presence = new HumanPresenceTracker({ clock });
    presence.recordHumanActivity({ source: 'webui:pointer', platform: 'web' });
    now += 40 * 60_000;

    let controlStatus: 'active' | 'taken_over' | undefined = 'active';
    const hub = new PermissionHub({
      presence,
      clock,
      isPluginReady: (id) => id === SUPER_AGENT_PLUGIN_ID,
      isPrivateAgent: (id) => id === 'priv-agent',
      controlStatusOfTopic: () => controlStatus,
    });

    // Ordinary topic is out_of_scope for work_sessions
    const ordId = hub.register({
      topicId: 'web:main/ord-1' as ConversationId,
      agentId: 'worker-a',
      request: BASE_REQUEST,
      timeoutMs: 60 * 60_000,
      isWorkSession: false,
      settleExternal: () => true,
    });
    const outScope = hub.decide({
      requestId: ordId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'token sk-super-secret-token-9999',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: WORK_POLICY,
    });
    expect(outScope.ok).toBe(false);
    if (!outScope.ok) {
      expect(outScope.code).toBe('out_of_scope');
      expect(outScope.audit?.reason).not.toContain('sk-super-secret-token-9999');
    }

    // Other plugin is forbidden
    const otherPlugin = hub.decide({
      requestId: ordId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'hijack',
      pluginId: 'other-plugin',
      callerTopicId: 'web:main/other',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: { ...WORK_POLICY, scope: 'all_except' },
    });
    expect(otherPlugin.ok).toBe(false);
    if (!otherPlugin.ok) expect(otherPlugin.code).toBe('proxy_forbidden');

    // Escalate keeps request pending
    const esc = hub.decide({
      requestId: ordId,
      mode: 'duty_proxy',
      decision: 'escalate',
      reason: 'needs human confirmation',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: { ...WORK_POLICY, scope: 'agents', allowedAgents: ['worker-a'] },
    });
    expect(esc.ok).toBe(true);
    expect(hub.listPending().some((p) => p.requestId === ordId)).toBe(true);

    // Taken-over topic refuses proxy
    controlStatus = 'taken_over';
    const taken = hub.decide({
      requestId: ordId,
      mode: 'duty_proxy',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'try while taken over',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      policy: { ...WORK_POLICY, scope: 'agents', allowedAgents: ['worker-a'] },
    });
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.code).toBe('topic_human_controlled');
  });

  it('forbids duty/work background topics from spoofing chat_user and checks plugin readiness', () => {
    const now = 1_700_000_000_000;
    const presence = new HumanPresenceTracker({ clock: { now: () => now } });
    presence.recordHumanActivity({ source: 'webui:pointer', platform: 'web' });
    let pluginReady = true;
    const settled: Array<string | null> = [];
    const hub = new PermissionHub({
      clock: { now: () => now },
      presence,
      isPluginReady: () => pluginReady,
    });
    const reqId = hub.register({
      topicId: 'web:main/work-1' as ConversationId,
      agentId: 'worker-a',
      request: BASE_REQUEST,
      timeoutMs: 60 * 60_000,
      isWorkSession: true,
      ownerPluginId: SUPER_AGENT_PLUGIN_ID,
      settleExternal: (opt) => {
        settled.push(opt);
        return true;
      },
    });

    // Duty or background work topic attempting to spoof chat_user must be rejected.
    const spoofed = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'duty trying to bypass offline policy via chat_user',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/duty-1',
      callerAgentId: 'duty',
      identityVerified: true,
      callerIsBackgroundTopic: true,
    });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.code).toBe('proxy_forbidden');
    expect(settled).toHaveLength(0);

    // Disabled/unready plugin calling chat_user must also be rejected.
    pluginReady = false;
    const unready = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'plugin disabled',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/user-chat',
      callerAgentId: 'super',
      identityVerified: true,
      callerIsBackgroundTopic: false,
    });
    expect(unready.ok).toBe(false);
    if (!unready.ok) expect(unready.code).toBe('plugin_forbidden');
    expect(settled).toHaveLength(0);

    // chat_user without an active human-prompted turn (false or omitted) fails closed.
    pluginReady = true;
    const notHumanFalse = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'scheduled or plugin-triggered turn',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/user-chat',
      callerAgentId: 'super',
      identityVerified: true,
      callerIsBackgroundTopic: false,
      callerAskedByPerson: false,
    });
    expect(notHumanFalse.ok).toBe(false);
    if (!notHumanFalse.ok) expect(notHumanFalse.code).toBe('not_human_turn');

    const notHumanUnwired = hub.decide({
      requestId: reqId,
      mode: 'chat_user',
      decision: 'select',
      optionId: 'allow-once',
      reason: 'askedByPerson not wired',
      pluginId: SUPER_AGENT_PLUGIN_ID,
      callerTopicId: 'web:main/user-chat',
      callerAgentId: 'super',
      identityVerified: true,
      callerIsBackgroundTopic: false,
    });
    expect(notHumanUnwired.ok).toBe(false);
    if (!notHumanUnwired.ok) expect(notHumanUnwired.code).toBe('not_human_turn');
    expect(settled).toHaveLength(0);
  });
});
