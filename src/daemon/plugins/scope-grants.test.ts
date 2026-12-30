import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../../core/conversation.js';
import { REVERSE_COMMANDS } from '../../ipc/commands.js';
import type { ButtonSpec, PlatformAdapter } from '../../platform/adapter.js';
import type { ButtonInteraction, ConversationId, MessageRef } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { localWorkspace } from '../workspace.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus } from './events.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import {
  GRANTS_EVENT_SOURCE,
  GRANTS_METHODS,
  GRANTS_SCOPE_CAPABILITY,
  GRANT_EVENT_TYPES,
  PluginScopeGrantManager,
  SCOPE_GRANT_CONFIRM_PREFIX,
  registerGrantsScopeCapability,
  type SessionGrantGate,
} from './scope-grants.js';
import {
  PLUGIN_TOPIC_CONFIRM_PREFIX,
  PluginTopicManager,
  TOPICS_METHODS,
  registerTopicsManageCapability,
} from './topics.js';
import {
  PluginWorkspaceService,
  WORKSPACE_METHODS,
  registerWorkspaceExecCapability,
  registerWorkspaceFilesCapability,
} from './workspace.js';

interface PostedCard {
  address: ConversationAddress;
  text: string;
  buttons: ButtonSpec[];
  edits: string[];
}

function makeFakeClock(startMs = 1_767_000_000_000) {
  let nowMs = startMs;
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  return {
    now: () => nowMs,
    schedule: (fn: () => void, ms: number) => {
      const entry = { at: nowMs + ms, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    advance: (ms: number) => {
      nowMs += ms;
      for (const t of [...timers]) {
        if (!t.cancelled && t.at <= nowMs) {
          t.cancelled = true;
          t.fn();
        }
      }
    },
  };
}

function makeFakeAdapter(opts: { buttons?: boolean } = {}) {
  const cards: PostedCard[] = [];
  let msgSeq = 0;
  const adapter = {
    capabilities: {
      buttons: opts.buttons ?? true,
      editButtons: true,
      thread: true,
    },
    sendButtons: vi.fn(
      async (address: ConversationAddress, text: string, buttons: ButtonSpec[]): Promise<MessageRef> => {
        const ref: MessageRef = {
          address,
          messageId: `card-${++msgSeq}`,
        };
        cards.push({ address, text, buttons, edits: [] });
        return ref;
      }
    ),
    editButtons: vi.fn(async (ref: MessageRef, text: string) => {
      const idx = Number(ref.messageId.split('-')[1]) - 1;
      cards[idx]?.edits.push(text);
    }),
    sendMessage: vi.fn(async () => ({ id: `msg-${++msgSeq}`, address: { channel: 'main' } })),
  } as unknown as PlatformAdapter;
  return { adapter, cards };
}

function makeButtonClick(buttonId: string, user = 'owner-1'): ButtonInteraction {
  return {
    conversation: { platform: 'web', channel: 'main', thread: 'th-1', kind: 'direct', user },
    messageId: 'card-1',
    buttonId,
  };
}

const activeCleanups: Array<() => void> = [];
const inFlightCalls: Array<Promise<unknown>> = [];

function makeHarness(
  baseDir: string,
  repoRoot: string,
  opts: {
    /** A machine the project is on instead: this one, asked the way a host is. */
    host?: string;
    buttons?: boolean;
    clock?: ReturnType<typeof makeFakeClock>;
    validateTools?: (
      pluginId: string,
      tools: readonly string[]
    ) => { ok: true; tools: string[] } | { ok: false; error: string };
    onSend?: (sendOpts: Record<string, unknown>) => void;
    consumeViewApprovalToken?: (pluginId: string, token: string) => boolean;
    consumeSessionCallToken?: (pluginId: string, token: string) => { conversation: string } | undefined;
    sessionGrants?: SessionGrantGate;
    defaultPlatform?: () => { platform: string; channel: string; thread?: string } | undefined;
  } = {}
) {
  const clock = opts.clock ?? makeFakeClock();
  const store = new ConversationStore(path.join(baseDir, 'conversations.json'));
  const eventBus = new PluginEventBus({ clock });
  const ledger = new PluginOperationLedger({ baseDir, clock });
  const fake = makeFakeAdapter({ buttons: opts.buttons ?? true });
  const platforms = new Map<string, PlatformAdapter>([['web', fake.adapter]]);

  let threadSeq = 0;
  const openCalls: Array<Record<string, unknown>> = [];
  const sendCalls: Array<Record<string, unknown>> = [];

  const workspace = new PluginWorkspaceService({
    baseDir,
    allowedRoots: { [opts.host ?? 'local']: [repoRoot] },
    ...(opts.host
      ? { getHosts: () => [opts.host!], workspaceFor: (h, root) => (h === opts.host ? { ...localWorkspace(root), host: h } : undefined) }
      : {}),
    clock: () => clock.now(),
    runLocalBash: vi.fn(async () => ({
      exitCode: 0,
      tail: 'ok\n',
      bytes: 3,
      timedOut: false,
      aborted: false,
    })),
  });

  const scopeGrants = new PluginScopeGrantManager({
    workspace,
    eventBus,
    platforms,
    store,
    clock,
    isUserAllowed: (_platform, userId) => userId === 'owner-1',
    defaultPlatform: opts.defaultPlatform ?? (() => ({ platform: 'web', channel: 'main' })),
    ...(opts.consumeViewApprovalToken ? { consumeViewApprovalToken: opts.consumeViewApprovalToken } : {}),
    ...(opts.consumeSessionCallToken ? { consumeSessionCallToken: opts.consumeSessionCallToken } : {}),
    ...(opts.sessionGrants ? { sessionGrants: opts.sessionGrants } : {}),
  });

  const topics = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: () => true,
    ...(opts.validateTools ? { validateTools: opts.validateTools } : {}),
    platforms,
    clock,
    authorizer: scopeGrants.createWorkSessionAuthorizer(),
    onGrantRevoked: (listener) => scopeGrants.grantStore().onRevoke((g) => listener(g.grantId)),
    isUserAllowed: (_platform, userId) => userId === 'owner-1',
    defaultPlatform: opts.defaultPlatform ?? (() => ({ platform: 'web', channel: 'main' })),
    conversationKeyForMessage: (msg) =>
      `web:t:${msg.conversation.channel}:${msg.conversation.thread ?? 'root'}`,
    openManagedTopic: async (openOpts) => {
      openCalls.push(openOpts as unknown as Record<string, unknown>);
      const thread = `th-${++threadSeq}-${Math.floor(clock.now() / 1000)}`;
      const key: ConversationId = `web:t:${openOpts.channel}:${thread}`;
      const ok = store.setManaged(key, openOpts.agentId, openOpts.managed, {
        platform: openOpts.platform,
        channel: openOpts.channel,
        thread,
      });
      if (!ok) throw new Error('topic already owned');
      if (openOpts.cwd) store.setConversationCwd(key, openOpts.agentId, openOpts.cwd);
      return { key, platform: openOpts.platform, address: { channel: openOpts.channel, thread }, title: openOpts.title ?? openOpts.managed.key };
    },
    sendManagedMessage: async (sendOpts) => {
      sendCalls.push(sendOpts as unknown as Record<string, unknown>);
      opts.onSend?.(sendOpts as unknown as Record<string, unknown>);
      return 'started';
    },
    closeManagedSession: () => {},
  });

  const registry = createPluginCapabilityRegistry({ operations: ledger });
  registerWorkspaceFilesCapability(registry, workspace);
  registerWorkspaceExecCapability(registry, workspace);
  registerGrantsScopeCapability(registry, scopeGrants);
  registerTopicsManageCapability(registry, topics);

  const call = (pluginId: string, method: string, params: Record<string, unknown>, operationId?: string) =>
    (() => {
      const p = (async () => {
      const resolved = registry.resolveForManifest({
        capabilities: {
          required: [GRANTS_SCOPE_CAPABILITY, 'topics.manage', 'workspace.files', 'workspace.exec'],
        },
      });
      const entry = resolved.methods[method];
      if (!entry) throw new Error(`method ${method} not resolved`);
      return await entry.handler(
        operationId ? { ...params, operationId } : params,
        {
          pluginId,
          grantedCapabilities: new Set([
            GRANTS_SCOPE_CAPABILITY,
            'topics.manage',
            'workspace.files',
            'workspace.exec',
          ]),
          signal: new AbortController().signal,
        }
      );
    })();
      p.catch(() => {});
      inFlightCalls.push(p);
      return p;
    })();

  activeCleanups.push(() => {
    topics.dispose();
    scopeGrants.dispose();
  });

  return { clock, store, eventBus, fake, workspace, scopeGrants, topics, call, openCalls, sendCalls };
}

describe('I07 unified startup scope grants', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dispose of activeCleanups.splice(0)) {
      dispose();
    }
    await Promise.allSettled(inFlightCalls.splice(0));
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function mkDirs(): { baseDir: string; repoRoot: string; worktreeDir: string } {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-i07-'));
    const repoRoot = path.join(baseDir, 'repo');
    const worktreeDir = path.join(repoRoot, '.worktrees', 'iter-1-t1');
    fs.mkdirSync(worktreeDir, { recursive: true });
    dirs.push(baseDir);
    return { baseDir, repoRoot, worktreeDir };
  }

  it('approves once via human click, runs all night with 0 cards, and survives gateway/plugin restart', async () => {
    const { baseDir, repoRoot, worktreeDir } = mkDirs();
    const clock = makeFakeClock();
    const h1 = makeHarness(baseDir, repoRoot, { clock });

    const reqPromise = h1.call(
      'alpha',
      GRANTS_METHODS.request,
      {
        scopeId: 'scope-overnight',
        title: 'Overnight batch',
        host: 'local',
        roots: [repoRoot],
        agents: ['coder-a', 'reviewer-a'],
        purposes: ['execute', 'review'],
        commands: {
          prepare: ['echo prep'],
          check: ['echo test'],
          post: ['echo post'],
        },
      },
      'op-grant-1'
    );

    await vi.waitFor(() => expect(h1.fake.cards).toHaveLength(1));
    const card = h1.fake.cards[0]!;
    const approveBtn = card.buttons.find((b) => b.id.endsWith(':approve'))!;
    expect(approveBtn.id.startsWith(SCOPE_GRANT_CONFIRM_PREFIX)).toBe(true);

    // Unauthorized click is ignored; allowed owner approves once.
    expect(h1.scopeGrants.onButton(makeButtonClick(approveBtn.id, 'stranger'))).toBe(true);
    expect(h1.scopeGrants.onButton(makeButtonClick(approveBtn.id, 'owner-1'))).toBe(true);

    const { grant } = (await reqPromise) as { grant: { grantId: string; approvedBy: string } };
    expect(grant.approvedBy).toBe('human');
    expect(h1.fake.cards).toHaveLength(1);

    // Simulate an 8-hour overnight run (16 sessions + follow-up sends + workspace opens/execs): 0 extra cards.
    const openedTopicIds: string[] = [];
    for (let hour = 0; hour < 8; hour++) {
      clock.advance(60 * 60 * 1_000);
      const agentId = hour % 2 === 0 ? 'coder-a' : 'reviewer-a';
      const purpose = hour % 2 === 0 ? 'execute' : 'review';
      const opened = (await h1.call(
        'alpha',
        TOPICS_METHODS.open,
        {
          key: `job-${hour}`,
          agentId,
          cwd: worktreeDir,
          prompt: `Run hour ${hour}`,
          grantId: grant.grantId,
          scopeId: 'scope-overnight',
          purpose,
        },
        `op-open-${hour}`
      )) as { topic: { topicId: string } };
      openedTopicIds.push(opened.topic.topicId);

      await h1.call(
        'alpha',
        TOPICS_METHODS.send,
        {
          topicId: opened.topic.topicId,
          text: `Follow-up ${hour}`,
          grantId: grant.grantId,
          scopeId: 'scope-overnight',
          purpose,
        },
        `op-send-${hour}`
      );

      const ws = (await h1.call(
        'alpha',
        WORKSPACE_METHODS.open,
        { host: 'local', root: worktreeDir, grantId: grant.grantId }
      )) as { workspaceRef: string };
      await h1.call(
        'alpha',
        WORKSPACE_METHODS.exec,
        { workspaceRef: ws.workspaceRef, kind: 'check', command: 'echo test', grantId: grant.grantId }
      );
    }

    // Zero additional confirmation cards all night!
    expect(h1.fake.cards).toHaveLength(1);
    h1.store.flush();
    h1.topics.dispose();
    h1.scopeGrants.dispose();

    // Simulate gateway + plugin restart on the same baseDir.
    clock.advance(5 * 60 * 1_000);
    const h2 = makeHarness(baseDir, repoRoot, { clock });

    // Existing grant is still readable and active after restart.
    const fetched = (await h2.call('alpha', GRANTS_METHODS.get, { grantId: grant.grantId })) as {
      grant: { grantId: string; agents: string[]; purposes: string[] };
    };
    expect(fetched.grant.grantId).toBe(grant.grantId);
    expect(fetched.grant.agents).toEqual(['coder-a', 'reviewer-a']);
    expect(fetched.grant.purposes).toEqual(['execute', 'review']);

    // New work session and follow-up send on pre-restart topic still need 0 cards!
    await h2.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-after-restart',
        agentId: 'coder-a',
        cwd: worktreeDir,
        prompt: 'Continue after restart',
        grantId: grant.grantId,
        scopeId: 'scope-overnight',
        purpose: 'execute',
      },
      'op-open-restart'
    );
    await h2.call(
      'alpha',
      TOPICS_METHODS.send,
      {
        topicId: openedTopicIds[0]!,
        text: 'Resume pre-restart session',
      },
      'op-send-restart'
    );
    const wsAfter = (await h2.call(
      'alpha',
      WORKSPACE_METHODS.open,
      { host: 'local', root: worktreeDir, grantId: grant.grantId }
    )) as { workspaceRef: string };
    await h2.call(
      'alpha',
      WORKSPACE_METHODS.exec,
      { workspaceRef: wsAfter.workspaceRef, kind: 'prepare', command: 'echo prep', grantId: grant.grantId }
    );

    expect(h2.fake.cards).toHaveLength(0);
    h2.topics.dispose();
    h2.scopeGrants.dispose();
  });

  it('blocks out-of-scope agent, impersonated purpose, re-binding, cross-plugin, and dir escape by falling back to confirmation card without affecting valid calls', async () => {
    const { baseDir, repoRoot, worktreeDir } = mkDirs();
    const otherDir = path.join(baseDir, 'other-repo');
    fs.mkdirSync(otherDir, { recursive: true });
    const h = makeHarness(baseDir, repoRoot);

    const grant = h.scopeGrants.approveByHuman({
      pluginId: 'alpha',
      scopeId: 'scope-1',
      host: 'local',
      roots: [repoRoot],
      agents: ['coder-a'],
      purposes: ['execute'],
      commands: { check: ['echo ok'] },
    });

    const cases: Array<{ name: string; pluginId: string; params: Record<string, unknown> }> = [
      {
        name: 'unapproved agent',
        pluginId: 'alpha',
        params: { key: 'k1', agentId: 'rogue-agent', cwd: worktreeDir, grantId: grant.grantId, scopeId: 'scope-1', purpose: 'execute' },
      },
      {
        name: 'impersonated purpose',
        pluginId: 'alpha',
        params: { key: 'k2', agentId: 'coder-a', cwd: worktreeDir, grantId: grant.grantId, scopeId: 'scope-1', purpose: 'deploy' },
      },
      {
        name: 'missing purpose',
        pluginId: 'alpha',
        params: { key: 'k3', agentId: 'coder-a', cwd: worktreeDir, grantId: grant.grantId, scopeId: 'scope-1' },
      },
      {
        name: 'rebound scopeId',
        pluginId: 'alpha',
        params: { key: 'k4', agentId: 'coder-a', cwd: worktreeDir, grantId: grant.grantId, scopeId: 'scope-other', purpose: 'execute' },
      },
      {
        name: 'cross-plugin grantId',
        pluginId: 'beta',
        params: { key: 'k5', agentId: 'coder-a', cwd: worktreeDir, grantId: grant.grantId, scopeId: 'scope-1', purpose: 'execute' },
      },
      {
        name: 'directory outside approved roots',
        pluginId: 'alpha',
        params: { key: 'k6', agentId: 'coder-a', cwd: otherDir, grantId: grant.grantId, scopeId: 'scope-1', purpose: 'execute' },
      },
    ];
    const escapeLink = path.join(repoRoot, 'link-outside');
    fs.symlinkSync(otherDir, escapeLink);
    cases.push({
      name: 'symlink inside approved root pointing outside',
      pluginId: 'alpha',
      params: { key: 'k7', agentId: 'coder-a', cwd: escapeLink, grantId: grant.grantId, scopeId: 'scope-1', purpose: 'execute' },
    });

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const beforeCards = h.fake.cards.length;
      const p = h.call(c.pluginId, TOPICS_METHODS.open, c.params, `op-bad-${i}`);
      await vi.waitFor(() => expect(h.fake.cards).toHaveLength(beforeCards + 1));
      const cancelBtn = h.fake.cards.at(-1)!.buttons.find((b) => b.id.endsWith(':cancel'))!;
      expect(cancelBtn.id.startsWith(PLUGIN_TOPIC_CONFIRM_PREFIX)).toBe(true);
      h.topics.onButton(makeButtonClick(cancelBtn.id, 'owner-1'));
      await expect(p).rejects.toMatchObject({
        code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        data: { reason: 'confirmation_declined' },
      });
    }

    // Valid in-scope call still succeeds with 0 additional cards!
    const cardsBeforeValid = h.fake.cards.length;
    const valid = (await h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'k-valid',
        agentId: 'coder-a',
        cwd: worktreeDir,
        prompt: 'Still works',
        grantId: grant.grantId,
        scopeId: 'scope-1',
        purpose: 'execute',
      },
      'op-valid'
    )) as { topic: { topicId: string } };
    expect(h.fake.cards).toHaveLength(cardsBeforeValid);

    // topics.send trying to switch to an unapproved agent falls back to confirmation card.
    const badSend = h.call(
      'alpha',
      TOPICS_METHODS.send,
      { topicId: valid.topic.topicId, text: 'Switch agent', agentId: 'rogue-agent' },
      'op-bad-send'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(cardsBeforeValid + 1));
    const cancelSend = h.fake.cards.at(-1)!.buttons.find((b) => b.id.endsWith(':cancel'))!;
    h.topics.onButton(makeButtonClick(cancelSend.id, 'owner-1'));
    await expect(badSend).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });

    h.topics.dispose();
    h.scopeGrants.dispose();
  });

  it('revokes sessions, workspaces, commands, and pending queued launches together', async () => {
    const { baseDir, repoRoot, worktreeDir } = mkDirs();
    const h = makeHarness(baseDir, repoRoot);

    const grant = h.scopeGrants.approveByHuman({
      pluginId: 'alpha',
      scopeId: 'scope-revoke',
      host: 'local',
      roots: [repoRoot],
      agents: ['coder-a'],
      purposes: ['execute'],
      commands: { check: ['echo ok'] },
    });

    // Subscribe to gateway.grants events for alpha and beta (isolation check).
    const alphaEvents: string[] = [];
    const betaEvents: string[] = [];
    const makeSubSession = (pluginId: string, out: string[]) => ({
      pluginId,
      closed: false,
      notify: () => {},
      request: async <TResult = unknown>(_method: string, params?: Record<string, unknown>): Promise<TResult> => {
        const payload = params as { event?: { type?: string }; events?: Array<{ type?: string }>; type?: string } | undefined;
        if (payload?.event?.type) out.push(payload.event.type);
        if (payload?.type) out.push(payload.type);
        for (const e of payload?.events ?? []) {
          if (e.type) out.push(e.type);
        }
        return { ack: true } as TResult;
      },
    });
    h.eventBus.subscribe(makeSubSession('alpha', alphaEvents), {
      source: GRANTS_EVENT_SOURCE,
      event: GRANT_EVENT_TYPES.revoked,
    });
    h.eventBus.subscribe(makeSubSession('beta', betaEvents), {
      source: GRANTS_EVENT_SOURCE,
      event: GRANT_EVENT_TYPES.revoked,
    });

    // Open one valid work session and workspace before revocation.
    const opened = (await h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-before-revoke',
        agentId: 'coder-a',
        cwd: worktreeDir,
        grantId: grant.grantId,
        scopeId: 'scope-revoke',
        purpose: 'execute',
      },
      'op-pre-open'
    )) as { topic: { topicId: string } };
    const ws = (await h.call(
      'alpha',
      WORKSPACE_METHODS.open,
      { host: 'local', root: worktreeDir, grantId: grant.grantId }
    )) as { workspaceRef: string };

    // Start a pending/queued launch tied to the same grantId (waiting on confirmation).
    const queuedPending = h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-queued',
        agentId: 'coder-b', // falls back to card, bound to grantId
        cwd: worktreeDir,
        grantId: grant.grantId,
        scopeId: 'scope-revoke',
        purpose: 'execute',
      },
      'op-queued'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));

    // Cross-plugin revoke is refused.
    await expect(
      h.call('beta', GRANTS_METHODS.revoke, { grantId: grant.grantId }, 'op-bad-revoke')
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Revoke the single unified grant.
    expect(h.scopeGrants.revokeByHuman(grant.grantId)).toBe(true);

    // Pending queued launch is immediately cancelled and does NOT start.
    await expect(queuedPending).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });
    expect(h.openCalls).toHaveLength(1);

    // Revoked event reaches alpha only, never beta.
    await vi.waitFor(() => expect(alphaEvents).toEqual([GRANT_EVENT_TYPES.revoked]));
    expect(betaEvents).toEqual([]);

    // Workspace exec is immediately blocked with grant_revoked.
    await expect(
      h.call(
        'alpha',
        WORKSPACE_METHODS.exec,
        { workspaceRef: ws.workspaceRef, kind: 'check', command: 'echo ok', grantId: grant.grantId }
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'grant_revoked' },
    });

    // Post-revocation topics.send on the existing work session is blocked and falls back to confirmation card.
    const postSend = h.call(
      'alpha',
      TOPICS_METHODS.send,
      { topicId: opened.topic.topicId, text: 'Try after revoke' },
      'op-post-send'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    const cancelBtn = h.fake.cards.at(-1)!.buttons.find((b) => b.id.endsWith(':cancel'))!;
    h.topics.onButton(makeButtonClick(cancelBtn.id, 'owner-1'));
    await expect(postSend).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });

    h.topics.dispose();
    h.scopeGrants.dispose();
  });

  it('enforces Security Invariant 6: plugins cannot self-approve, deploy cannot ride startup grants, and no reverse command touches grants', async () => {
    const { baseDir, repoRoot } = mkDirs();
    const h = makeHarness(baseDir, repoRoot);

    // Forged self-approval fields are rejected by strict schema.
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 's1',
          agents: ['coder-a'],
          purposes: ['execute'],
          approvedBy: 'human',
        },
        'op-forge-1'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Deploy commands are rejected on startup grants.
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 's1',
          roots: [repoRoot],
          commands: { deploy: ['npm publish'] },
        },
        'op-forge-2'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Forged skipConfirm on topics.open is rejected.
    await expect(
      h.call(
        'alpha',
        TOPICS_METHODS.open,
        {
          key: 'k-forge',
          agentId: 'coder-a',
          skipConfirm: true,
        },
        'op-forge-3'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Declining grants.request creates 0 grants.
    const declined = h.call(
      'alpha',
      GRANTS_METHODS.request,
      { scopeId: 's-decline', agents: ['coder-a'], purposes: ['execute'] },
      'op-decline'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    const denyBtn = h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':deny'))!;
    h.scopeGrants.onButton(makeButtonClick(denyBtn.id, 'owner-1'));
    await expect(declined).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });
    expect(h.workspace.listGrants('alpha')).toHaveLength(0);

    // No reverse command exposed to agents can create, approve, or modify scope grants.
    const grantReverseCmds = REVERSE_COMMANDS.filter((c) => /grant/i.test(c.usage) || /scope.?grant/i.test(c.description));
    expect(grantReverseCmds).toEqual([]);

    h.topics.dispose();
    h.scopeGrants.dispose();
  });

  it('combines startup scope grant and bound tools in topics.open without leaking half-created topics', async () => {
    const { baseDir, repoRoot, worktreeDir } = mkDirs();
    let failSend = false;
    const allowedTools = new Set(['submit_result', 'report_progress']);
    const h = makeHarness(baseDir, repoRoot, {
      validateTools: (_pluginId, tools) => {
        const bad = tools.filter((t) => !allowedTools.has(t));
        if (bad.length > 0) return { ok: false, error: `undeclared tools: ${bad.join(', ')}` };
        return { ok: true, tools: [...new Set(tools)] };
      },
      onSend: () => {
        if (failSend) throw new Error('simulated dispatch failure');
      },
    });

    // Approve startup scope grant once.
    const reqPromise = h.call(
      'alpha',
      GRANTS_METHODS.request,
      {
        scopeId: 'scope-combo',
        agents: ['coder-a'],
        roots: [repoRoot],
        purposes: ['execute'],
      },
      'op-combo-grant'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    const approveBtn = h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':approve'))!;
    h.scopeGrants.onButton(makeButtonClick(approveBtn.id, 'owner-1'));
    const { grant } = (await reqPromise) as { grant: { grantId: string } };

    // 1. In-scope topics.open with bound tools succeeds with 0 extra confirmation cards and persists tools.
    const opened = (await h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-combo-1',
        agentId: 'coder-a',
        cwd: worktreeDir,
        grantId: grant.grantId,
        scopeId: 'scope-combo',
        purpose: 'execute',
        tools: ['submit_result'],
        prompt: 'Run task 1',
      },
      'op-combo-open-1'
    )) as { topic: { topicId: string; tools?: string[] }; created: boolean };
    expect(opened.created).toBe(true);
    expect(opened.topic.tools).toEqual(['submit_result']);
    expect(h.fake.cards).toHaveLength(1); // still only the initial grant card
    expect(h.store.managedOf(opened.topic.topicId)?.tools).toEqual(['submit_result']);
    expect(h.store.managedOf(opened.topic.topicId)?.grantId).toBe(grant.grantId);

    // 2. Duplicate request (new operationId, same key) returns existing topic without re-opening or extra cards.
    const dup = (await h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-combo-1',
        agentId: 'coder-a',
        cwd: worktreeDir,
        grantId: grant.grantId,
        scopeId: 'scope-combo',
        purpose: 'execute',
        tools: ['submit_result', 'report_progress'],
      },
      'op-combo-open-dup'
    )) as { topic: { topicId: string; tools?: string[] }; created: boolean };
    expect(dup.created).toBe(false);
    expect(dup.topic.topicId).toBe(opened.topic.topicId);
    expect(h.openCalls).toHaveLength(1);
    expect(h.fake.cards).toHaveLength(1);
    expect(h.store.managedOf(opened.topic.topicId)?.tools).toEqual(['submit_result']);

    // 3. Out-of-scope agent falls back to confirmation card; if denied, leaves no topic or bound tools.
    const deniedOpen = h.call(
      'alpha',
      TOPICS_METHODS.open,
      {
        key: 'job-combo-denied',
        agentId: 'coder-other',
        cwd: worktreeDir,
        grantId: grant.grantId,
        scopeId: 'scope-combo',
        purpose: 'execute',
        tools: ['submit_result'],
      },
      'op-combo-open-denied'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    const cancelBtn = h.fake.cards[1]!.buttons.find((b) => b.id.endsWith(':cancel'))!;
    h.topics.onButton(makeButtonClick(cancelBtn.id, 'owner-1'));
    await expect(deniedOpen).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });
    expect(h.store.findManaged('alpha', 'job-combo-denied')).toBeUndefined();

    // 4. Midway dispatch failure rolls back the newly opened topic so no half-created topic with bound tools remains.
    failSend = true;
    await expect(
      h.call(
        'alpha',
        TOPICS_METHODS.open,
        {
          key: 'job-combo-fail',
          agentId: 'coder-a',
          cwd: worktreeDir,
          grantId: grant.grantId,
          scopeId: 'scope-combo',
          purpose: 'execute',
          tools: ['submit_result'],
          prompt: 'Trigger dispatch failure',
        },
        'op-combo-open-fail'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
    expect(h.store.findManaged('alpha', 'job-combo-fail')).toBeUndefined();

    h.topics.dispose();
    h.scopeGrants.dispose();
  });

  it('approves startup scope grant with 0 cards via single-use view approval token and rejects forged or replayed tokens', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-scope-view-base-'));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-scope-view-tok-'));
    const tokens = new Map<string, string>([['valid-view-token-123456', 'alpha']]);
    const h = makeHarness(baseDir, workDir, {
      consumeViewApprovalToken: (pluginId, token) => {
        if (tokens.get(token) !== pluginId) return false;
        tokens.delete(token);
        return true;
      },
    });

    // Forged token fails with PERMISSION_DENIED and creates 0 grants, 0 cards.
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 'iter-view-1',
          roots: [workDir],
          agents: ['coder-a'],
          purposes: ['work'],
          approvalToken: 'forged-token-00000000',
        },
        'op-view-forged'
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'invalid_approval_token' },
    });
    expect(h.fake.cards).toHaveLength(0);
    expect(h.scopeGrants.listGrants('alpha', {})).toHaveLength(0);

    // Wrong plugin cannot consume another plugin's token.
    await expect(
      h.call(
        'beta',
        GRANTS_METHODS.request,
        {
          scopeId: 'iter-view-1',
          roots: [workDir],
          agents: ['coder-a'],
          purposes: ['work'],
          approvalToken: 'valid-view-token-123456',
        },
        'op-view-wrong-plugin'
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'invalid_approval_token' },
    });

    // Valid token for 'alpha' approves immediately with 0 confirmation cards.
    const granted = (await h.call(
      'alpha',
      GRANTS_METHODS.request,
      {
        scopeId: 'iter-view-1',
        roots: [workDir],
        agents: ['coder-a'],
        purposes: ['work'],
        approvalToken: 'valid-view-token-123456',
      },
      'op-view-ok'
    )) as { grant: { grantId: string; approvedBy: string } };
    expect(granted.grant.approvedBy).toBe('human');
    expect(h.fake.cards).toHaveLength(0);

    // Replaying the consumed token is rejected.
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 'iter-view-2',
          roots: [workDir],
          agents: ['coder-a'],
          purposes: ['work'],
          approvalToken: 'valid-view-token-123456',
        },
        'op-view-replay'
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'invalid_approval_token' },
    });

    h.topics.dispose();
    h.scopeGrants.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('persists git targetBranches and allowPush in startup scope grants and displays them on the approval card (I26)', async () => {
    const { baseDir, repoRoot } = mkDirs();
    const h = makeHarness(baseDir, repoRoot);

    // Invalid git params are rejected before posting any card.
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 'scope-git-bad',
          roots: [repoRoot],
          git: { targetBranches: ['../bad'] },
        },
        'op-git-bad-1'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 'scope-git-bad-2',
          roots: [repoRoot],
          git: { allowPush: true },
        },
        'op-git-bad-2'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
    await expect(
      h.call(
        'alpha',
        GRANTS_METHODS.request,
        {
          scopeId: 'scope-git-bad-3',
          roots: [repoRoot],
          git: { allowCheckoutFastForward: true },
        },
        'op-git-bad-3'
      )
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
    for (const [idx, badPrefix] of ['main', '/', '../', 'refs/tags/', 'iter/*'].entries()) {
      await expect(
        h.call(
          'alpha',
          GRANTS_METHODS.request,
          {
            scopeId: `scope-git-bad-prefix-${idx}`,
            roots: [repoRoot],
            git: { branchPrefixes: [badPrefix] },
          },
          `op-git-bad-prefix-${idx}`
        )
      ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
    }
    expect(h.fake.cards).toHaveLength(0);

    // Valid request shows target branches and push flag on the card and persists across reload.
    const pending = h.call(
      'alpha',
      GRANTS_METHODS.request,
      {
        scopeId: 'scope-git-ok',
        roots: [repoRoot],
        git: {
          targetBranches: ['refs/heads/main'],
          branchPrefixes: ['refs/heads/iter/'],
          allowCheckoutFastForward: true,
          allowPush: true,
          pushRemotes: ['origin'],
        },
      },
      'op-git-ok'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    expect(h.fake.cards[0]!.text).toContain('Git target branches: refs/heads/main');
    expect(h.fake.cards[0]!.text).toContain('Git branch prefixes: refs/heads/iter/');
    expect(h.fake.cards[0]!.text).toContain('Git checkout update: fast-forward');
    expect(h.fake.cards[0]!.text).toContain('Git push: enabled (origin)');
    const approveBtn = h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':approve'))!;
    h.scopeGrants.onButton(makeButtonClick(approveBtn.id, 'owner-1'));
    const res = (await pending) as {
      grant: {
        grantId: string;
        git?: {
          targetBranches: string[];
          branchPrefixes?: string[];
          allowCheckoutFastForward?: boolean;
          allowPush?: boolean;
          pushRemotes?: string[];
        };
      };
    };
    expect(res.grant.git).toEqual({
      targetBranches: ['main'],
      branchPrefixes: ['iter/'],
      allowCheckoutFastForward: true,
      allowPush: true,
      pushRemotes: ['origin'],
    });

    h.topics.dispose();
    h.scopeGrants.dispose();

    // Reload persisted grants from disk and verify git block survived restart.
    const h2 = makeHarness(baseDir, repoRoot);
    const reloaded = (await h2.call('alpha', GRANTS_METHODS.get, { grantId: res.grant.grantId })) as {
      grant: {
        git?: {
          targetBranches: string[];
          branchPrefixes?: string[];
          allowCheckoutFastForward?: boolean;
          allowPush?: boolean;
          pushRemotes?: string[];
        };
      };
    };
    expect(reloaded.grant.git).toEqual({
      targetBranches: ['main'],
      branchPrefixes: ['iter/'],
      allowCheckoutFastForward: true,
      allowPush: true,
      pushRemotes: ['origin'],
    });
    h2.topics.dispose();
    h2.scopeGrants.dispose();
  });

  it('routes confirmation cards to defaultPlatform thread when no parent topic is given', async () => {
    const { baseDir, repoRoot } = mkDirs();
    const h = makeHarness(baseDir, repoRoot, {
      defaultPlatform: () => ({ platform: 'web', channel: 'main', thread: 'default-topic' }),
    });

    const pGrant = h.call(
      'alpha',
      GRANTS_METHODS.request,
      { scopeId: 's-default', roots: [repoRoot], agents: ['coder-a'], purposes: ['execute'] },
      'op-default-grant'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    expect(h.fake.cards[0]!.address).toEqual({ channel: 'main', thread: 'default-topic' });
    const cancelGrant = h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':deny'))!;
    h.scopeGrants.onButton(makeButtonClick(cancelGrant.id, 'owner-1'));
    await expect(pGrant).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });

    const pTopic = h.call(
      'alpha',
      TOPICS_METHODS.open,
      { key: 'k-default', agentId: 'coder-a', cwd: repoRoot, prompt: 'hello', purpose: 'execute' },
      'op-default-topic'
    );
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    expect(h.fake.cards[1]!.address).toEqual({ channel: 'main', thread: 'default-topic' });
    const cancelTopic = h.fake.cards[1]!.buttons.find((b) => b.id.endsWith(':cancel'))!;
    h.topics.onButton(makeButtonClick(cancelTopic.id, 'owner-1'));
    await expect(pTopic).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'confirmation_declined' },
    });

    h.topics.dispose();
    h.scopeGrants.dispose();
  });

  it.each(['local', 'h1'])('directories are compared as they are once links are followed (%s)', async (host) => {
    const { baseDir, repoRoot } = mkDirs();
    const outside = path.join(baseDir, 'outside');
    const byLink = path.join(baseDir, 'by-link');
    fs.mkdirSync(outside);
    fs.symlinkSync(repoRoot, byLink);
    fs.symlinkSync(outside, path.join(repoRoot, 'out'));
    const h = makeHarness(baseDir, repoRoot, { host, consumeViewApprovalToken: () => true });
    const { grant } = (await h.call(
      'alpha',
      GRANTS_METHODS.request,
      { scopeId: 's', title: 's', host, roots: [byLink], agents: ['coder-a'], purposes: ['execute'], approvalToken: 'valid-view-token-123456' },
      'op-g'
    )) as { grant: { grantId: string } };
    const open = (key: string, cwd: string): Promise<unknown> =>
      h.call('alpha', TOPICS_METHODS.open, { key, agentId: 'coder-a', cwd, host, prompt: 'go', grantId: grant.grantId, scopeId: 's', purpose: 'execute' }, `op-${key}`);
    await open('k1', byLink);
    await open('k2', path.join(repoRoot, '.worktrees'));
    expect(h.fake.cards).toHaveLength(0);
    const refused = open('k3', path.join(byLink, 'out')).catch((e: unknown) => e);
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    expect(h.sendCalls).toHaveLength(2);
    h.topics.dispose();
    h.scopeGrants.dispose();
    await refused;
  });
});

describe("a grant asked for inside an agent's sessions.call goes by delegation.confirm (invariant 6)", () => {
  const dirs: string[] = [];
  const CONV = 'web:t:main:th-9';
  const AT = { channel: 'main', thread: 'th-9' };

  afterEach(async () => {
    for (const dispose of activeCleanups.splice(0)) dispose();
    await Promise.allSettled(inFlightCalls.splice(0));
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** The call tokens in flight, as session-actions keeps them: one use, its own plugin only. */
  function setup(atOnce: boolean) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-grant-confirm-'));
    const repoRoot = path.join(baseDir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    dirs.push(baseDir);
    const tokens = new Map<string, { pluginId: string; conversation: string }>();
    const gate = {
      where: vi.fn((key: string) => (key === CONV ? { platform: 'web', address: AT } : undefined)),
      startsAtOnce: vi.fn((_key: string, _agents: readonly string[]) => atOnce),
      confirmed: vi.fn((_key: string, _agents: readonly string[]) => {}),
    };
    const h = makeHarness(baseDir, repoRoot, {
      consumeSessionCallToken: (pluginId, token) => {
        const e = tokens.get(token);
        if (!e || e.pluginId !== pluginId) return undefined;
        tokens.delete(token);
        return { conversation: e.conversation };
      },
      sessionGrants: gate,
    });
    const mint = (pluginId = 'alpha'): string => {
      const token = `call-token-${tokens.size}-0123456789`;
      tokens.set(token, { pluginId, conversation: CONV });
      return token;
    };
    const request = (extra: Record<string, unknown>, op: string) =>
      h.call('alpha', GRANTS_METHODS.request, { scopeId: 's', roots: [repoRoot], agents: ['coder-a'], purposes: ['work'], ...extra }, op);
    const records = () =>
      (h.fake.adapter.sendMessage as unknown as { mock: { calls: Array<[ConversationAddress, string]> } }).mock.calls;
    return { h, gate, mint, request, records };
  }

  it('puts its card up in that conversation when a sub-task there would wait, token or not; approving is recorded, cancelling is not', async () => {
    const { h, gate, mint, request, records } = setup(false);
    const asked = request({ sessionCallToken: mint() }, 'op-1');
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(1));
    expect(h.fake.cards[0]!.address).toEqual(AT);
    expect(gate.startsAtOnce).toHaveBeenCalledWith(CONV, ['coder-a']);
    expect(gate.confirmed).not.toHaveBeenCalled();
    h.scopeGrants.onButton(makeButtonClick(h.fake.cards[0]!.buttons.find((b) => b.id.endsWith(':approve'))!.id));
    await asked;
    expect(gate.confirmed).toHaveBeenCalledWith(CONV, ['coder-a']);
    expect(records()).toHaveLength(0);

    const cancelled = request({ sessionCallToken: mint() }, 'op-2');
    await vi.waitFor(() => expect(h.fake.cards).toHaveLength(2));
    h.scopeGrants.onButton(makeButtonClick(h.fake.cards[1]!.buttons.find((b) => b.id.endsWith(':deny'))!.id));
    await expect(cancelled).rejects.toMatchObject({ data: { reason: 'confirmation_declined' } });
    expect(gate.confirmed).toHaveBeenCalledTimes(1);
    expect(h.scopeGrants.listGrants('alpha', {})).toHaveLength(1);
  });

  it('approves without a card when a sub-task there would start at once, and posts the record there without buttons', async () => {
    const { h, mint, request, records } = setup(true);
    const { grant } = (await request({ sessionCallToken: mint() }, 'op-1')) as { grant: { grantId: string } };
    expect(h.fake.cards).toHaveLength(0);
    expect(h.scopeGrants.listGrants('alpha', {}).map((g) => g.grantId)).toEqual([grant.grantId]);
    expect(records()).toHaveLength(1);
    expect(records()[0]![0]).toEqual(AT);
    expect(records()[0]![1]).toContain('coder-a');
    expect(records()[0]![1]).toContain('Approved without asking');
  });

  it('is the card as before, the gate unasked, without a token or with one spent, of another plugin or unknown', async () => {
    const { h, gate, mint, request } = setup(true);
    const spent = mint();
    await request({ sessionCallToken: spent }, 'op-0');
    gate.startsAtOnce.mockClear();
    const tries: Array<Record<string, unknown>> = [{}, { sessionCallToken: spent }, { sessionCallToken: mint('beta') }, { sessionCallToken: 'never-minted-0123456789' }];
    for (const [i, extra] of tries.entries()) {
      const asked = request(extra, `op-${i + 1}`);
      await vi.waitFor(() => expect(h.fake.cards).toHaveLength(i + 1));
      expect(h.fake.cards[i]!.address).toEqual({ channel: 'main' });
      h.scopeGrants.onButton(makeButtonClick(h.fake.cards[i]!.buttons.find((b) => b.id.endsWith(':deny'))!.id));
      await expect(asked).rejects.toMatchObject({ data: { reason: 'confirmation_declined' } });
    }
    expect(gate.startsAtOnce).not.toHaveBeenCalled();
    expect(gate.confirmed).not.toHaveBeenCalled();
  });
});
