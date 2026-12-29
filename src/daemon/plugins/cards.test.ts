import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../../platform/adapter.js';
import type { ButtonInteraction, MessageRef, PluginCard } from '../../types.js';
import { ConversationStore } from '../conversation-store.js';
import { PluginCapabilityRegistry } from './capabilities.js';
import {
  CARDS_EVENT_SOURCE,
  CARDS_METHODS,
  CARD_EVENT_TYPES,
  type CardPostParams,
  MAX_CARDS_PER_PLUGIN,
  PluginCardManager,
  UI_CARDS_CAPABILITY,
  cardActionButtonId,
  cardCancelButtonId,
  cardSubmitButtonId,
  parseCardButtonId,
  registerUiCardsCapability,
} from './cards.js';
import { PluginEventBus, type PluginEvent, type PluginEventSession } from './events.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

function makeFakeSession(pluginId: string): {
  session: PluginEventSession;
  delivered: PluginEvent[];
} {
  const delivered: PluginEvent[] = [];
  const session: PluginEventSession = {
    pluginId,
    closed: false,
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      if (method === 'events.deliver' && params && Array.isArray(params.events)) {
        delivered.push(...(params.events as PluginEvent[]));
      }
      return {} as TResult;
    },
  };
  return { session, delivered };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

interface SentRecord {
  messageId: string;
  text: string;
  buttons: ButtonSpec[];
  pluginCard?: PluginCard;
}

function makeFakeAdapter() {
  let seq = 0;
  const messages = new Map<string, SentRecord>();
  const edits: SentRecord[] = [];
  const adapter = {
    platformType: 'webui',
    capabilities: {
      editMessage: true,
      reaction: true,
      typing: true,
      maxMessageLength: 0,
      thread: true,
      buttons: true,
      editButtons: true,
      formCard: true,
    },
    sendButtons: vi.fn(async (_addr: unknown, text: string, buttons: ButtonSpec[], _screen?: unknown, opts?: SendOptions): Promise<MessageRef> => {
      seq += 1;
      const messageId = `m${seq}`;
      const rec: SentRecord = { messageId, text, buttons: [...buttons], ...(opts?.pluginCard ? { pluginCard: opts.pluginCard } : {}) };
      messages.set(messageId, rec);
      return { address: { channel: 'main', thread: 't1' }, messageId };
    }),
    editButtons: vi.fn(async (ref: MessageRef, text: string, buttons: ButtonSpec[], _screen?: unknown, opts?: SendOptions): Promise<void> => {
      const rec: SentRecord = { messageId: ref.messageId, text, buttons: [...buttons], ...(opts?.pluginCard ? { pluginCard: opts.pluginCard } : {}) };
      messages.set(ref.messageId, rec);
      edits.push(rec);
    }),
  } as unknown as PlatformAdapter;
  return { adapter, messages, edits };
}

function makeButtonEvent(messageId: string, buttonId: string, opts: { user?: string; form?: Record<string, string | number | boolean>; locale?: string } = {}): ButtonInteraction {
  return {
    conversation: {
      platform: 'web',
      channel: 'main',
      thread: 't1',
      user: opts.user ?? 'operator',
      kind: 'direct',
    },
    messageId,
    buttonId,
    ...(opts.form ? { form: opts.form } : {}),
    ...(opts.locale ? { locale: opts.locale } : {}),
  };
}

const tempDirs: string[] = [];

function makeEnv(opts: {
  enabled?: (id: string) => boolean;
  ready?: (id: string) => boolean;
  allowed?: (platform: string, user: string) => boolean;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-cards-'));
  tempDirs.push(dir);
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  store.setManaged('web:main/t1', 'claude', { pluginId: 'iter', key: 'main', role: 'primary', createdAt: 1000 }, { platform: 'web', channel: 'main', thread: 't1' });
  store.setManaged('web:main/t2', 'claude', { pluginId: 'other', key: 'main', role: 'primary', createdAt: 1000 }, { platform: 'web', channel: 'main', thread: 't2' });
  store.recordLane('web:main/normal', 'claude', 'web', { channel: 'main', thread: 'normal' }, 1000);

  const { adapter, messages, edits } = makeFakeAdapter();
  const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
  const eventBus = new PluginEventBus();
  const operations = new PluginOperationLedger({ baseDir: path.join(dir, 'plugin-data') });
  let now = 1_700_000_000_000;
  const stateFile = path.join(dir, 'plugin-cards.json');

  const manager = new PluginCardManager({
    stateFile,
    store,
    platforms,
    eventBus,
    isPluginEnabled: opts.enabled ?? (() => true),
    isPluginReady: opts.ready ?? (() => true),
    pluginDisplayName: (id) => (id === 'iter' ? 'Iteration' : id),
    isUserAllowed: opts.allowed ?? ((_p, u) => u === 'operator'),
    clock: { now: () => now },
  });

  const registry = new PluginCapabilityRegistry({ operations });
  registerUiCardsCapability(registry, manager);
  const resolved = registry.resolveForManifest({
    capabilities: { required: [UI_CARDS_CAPABILITY] },
  });

  const call = async (method: string, params: Record<string, unknown>, pluginId = 'iter') => {
    const entry = resolved.methods[method];
    if (!entry) throw new Error(`missing method ${method}`);
    return entry.handler(params, {
      pluginId,
      grantedCapabilities: new Set([UI_CARDS_CAPABILITY]),
      signal: new AbortController().signal,
    });
  };

  const subscribe = (pluginId: string) => {
    const { session, delivered } = makeFakeSession(pluginId);
    eventBus.subscribe(session, { source: CARDS_EVENT_SOURCE });
    return delivered;
  };

  return {
    dir,
    stateFile,
    store,
    adapter,
    platforms,
    messages,
    edits,
    eventBus,
    manager,
    call,
    subscribe,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('PluginCardManager (R01)', () => {
  it('parses card button IDs accurately', () => {
    expect(parseCardButtonId(cardActionButtonId('crd_1', 'approve'))).toEqual({
      kind: 'btn',
      cardId: 'crd_1',
      actionId: 'approve',
    });
    expect(parseCardButtonId(cardSubmitButtonId('crd_1'))).toEqual({ kind: 'submit', cardId: 'crd_1' });
    expect(parseCardButtonId(cardCancelButtonId('crd_1'))).toEqual({ kind: 'cancel', cardId: 'crd_1' });
    expect(parseCardButtonId('ptc:web:main/t1:pause')).toBeNull();
  });

  it('posts a button card, delivers isolated card.action, and rejects stale clicks after closeOnAction', async () => {
    const env = makeEnv();
    const iterEvents = env.subscribe('iter');
    const otherEvents = env.subscribe('other');

    const res = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-1',
      topicId: 'web:main/t1',
      title: 'Approve deployment?',
      body: 'Ready to ship **v1.2.3**.',
      icon: 'bell',
      tone: 'warning',
      badge: 'Needs decision',
      rows: [{ label: 'Target', value: 'staging' }],
      actions: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      closeOnAction: true,
    })) as { card: { cardId: string; messageId: string; state: string } };

    expect(res.card.state).toBe('open');
    const sent = env.messages.get(res.card.messageId);
    expect(sent?.pluginCard?.pluginId).toBe('iter');
    expect(sent?.pluginCard?.pluginName).toBe('Iteration');
    expect(sent?.buttons).toHaveLength(2);

    // Click Approve once
    const handled = env.manager.onButton(makeButtonEvent(res.card.messageId, cardActionButtonId(res.card.cardId, 'approve')));
    expect(handled).toBe(true);
    await flushMicrotasks();
    expect(iterEvents).toHaveLength(1);
    expect(iterEvents[0]?.type).toBe(CARD_EVENT_TYPES.action);
    expect((iterEvents[0]?.data as Record<string, unknown>)?.actionId).toBe('approve');
    expect(otherEvents).toHaveLength(0);

    // Card is now settled and buttons stripped
    const updated = env.messages.get(res.card.messageId);
    expect(updated?.pluginCard?.state).toBe('resolved');
    expect(updated?.buttons).toEqual([]);

    // Stale second click emits 0 additional events
    env.manager.onButton(makeButtonEvent(res.card.messageId, cardActionButtonId(res.card.cardId, 'reject')));
    await flushMicrotasks();
    expect(iterEvents).toHaveLength(1);
  });

  it('validates form submissions, shows problem on invalid input, and emits card.submitted on valid input', async () => {
    const env = makeEnv();
    const events = env.subscribe('iter');

    const res = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-form',
      topicId: 'web:main/t1',
      title: 'Provide release details',
      form: {
        fields: [
          { key: 'version', label: 'Version', kind: 'text', required: true, minLength: 3 },
          { key: 'retries', label: 'Retries', kind: 'number', integer: true, min: 1, max: 5, required: true },
          { key: 'notify', label: 'Notify team', kind: 'boolean', default: true },
          {
            key: 'env',
            label: 'Environment',
            kind: 'choice',
            required: true,
            options: [
              { label: 'Staging', value: 'staging' },
              { label: 'Production', value: 'prod' },
            ],
          },
        ],
        submitLabel: 'Confirm',
        cancelLabel: 'Skip',
      },
      closeOnAction: true,
    })) as { card: { cardId: string; messageId: string } };

    // Invalid submit (missing required version)
    env.manager.onButton(
      makeButtonEvent(res.card.messageId, cardSubmitButtonId(res.card.cardId), {
        form: { retries: 2, notify: true, env: 'staging' },
        locale: 'en',
      })
    );
    await flushMicrotasks();
    expect(events).toHaveLength(0);
    const afterInvalid = env.messages.get(res.card.messageId);
    expect(afterInvalid?.pluginCard?.state).toBe('open');
    expect(afterInvalid?.pluginCard?.form?.problem).toBeTruthy();

    // Valid submit
    env.manager.onButton(
      makeButtonEvent(res.card.messageId, cardSubmitButtonId(res.card.cardId), {
        form: { version: '2.0.0', retries: 3, notify: false, env: 'prod' },
      })
    );
    await flushMicrotasks();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(CARD_EVENT_TYPES.submitted);
    expect((events[0]?.data as Record<string, unknown>)?.values).toEqual({
      version: '2.0.0',
      retries: 3,
      notify: false,
      env: 'prod',
    });
    const afterValid = env.messages.get(res.card.messageId);
    expect(afterValid?.pluginCard?.state).toBe('resolved');
    expect(afterValid?.pluginCard?.form?.problem).toBeUndefined();
    expect(afterValid?.pluginCard?.form?.submitted).toEqual({
      version: '2.0.0',
      retries: 3,
      notify: false,
      env: 'prod',
    });
    expect(afterValid?.buttons).toEqual([]);
  });

  it('handles form cancel and keeps other cards unblocked when one card is left unanswered', async () => {
    const env = makeEnv();
    const events = env.subscribe('iter');

    const cardA = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-a',
      topicId: 'web:main/t1',
      title: 'Card A (left unanswered)',
      actions: [{ id: 'ok', label: 'OK' }],
    })) as { card: { cardId: string; messageId: string } };

    const cardB = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-b',
      topicId: 'web:main/t1',
      title: 'Card B (form cancelled)',
      form: { fields: [{ key: 'note', label: 'Note', kind: 'text', required: false }] },
      closeOnAction: true,
    })) as { card: { cardId: string; messageId: string } };

    // Cancel Card B while Card A stays untouched
    env.manager.onButton(makeButtonEvent(cardB.card.messageId, cardCancelButtonId(cardB.card.cardId)));
    await flushMicrotasks();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe(CARD_EVENT_TYPES.cancelled);
    expect(events[0]?.object).toBe(cardB.card.cardId);

    // Card A is still open and clickable
    const gotA = env.manager.getCard('iter', cardA.card.cardId);
    expect(gotA.card.state).toBe('open');
  });

  it('survives gateway restart: persisted open cards re-attach buttons and remain clickable', async () => {
    const env = makeEnv();
    const persistentRes = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-persist',
      topicId: 'web:main/t1',
      title: 'Decision needed after restart',
      actions: [{ id: 'accept', label: 'Accept', style: 'primary' }],
      persistent: true,
      closeOnAction: true,
    })) as { card: { cardId: string; messageId: string } };

    const ephemeralRes = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-ephem',
      topicId: 'web:main/t1',
      title: 'Ephemeral card',
      actions: [{ id: 'ok', label: 'OK' }],
      persistent: false,
    })) as { card: { cardId: string; messageId: string } };

    // Simulate gateway restart: new eventBus and new PluginCardManager reading the same stateFile
    const newBus = new PluginEventBus();
    const restarted = new PluginCardManager({
      stateFile: env.stateFile,
      store: env.store,
      platforms: env.platforms,
      eventBus: newBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      isUserAllowed: (_p, u) => u === 'operator',
    });
    const { session: postSession, delivered: postRestartEvents } = makeFakeSession('iter');
    newBus.subscribe(postSession, { source: CARDS_EVENT_SOURCE });

    await restarted.restore();

    // Persistent card has buttons restored; ephemeral card is expired with [] buttons
    expect(env.messages.get(persistentRes.card.messageId)?.buttons).toHaveLength(1);
    expect(env.messages.get(ephemeralRes.card.messageId)?.pluginCard?.state).toBe('expired');
    expect(env.messages.get(ephemeralRes.card.messageId)?.buttons).toEqual([]);

    // Clicking the persistent card after restart succeeds!
    restarted.onButton(makeButtonEvent(persistentRes.card.messageId, cardActionButtonId(persistentRes.card.cardId, 'accept')));
    await flushMicrotasks();
    expect(postRestartEvents).toHaveLength(1);
    expect(postRestartEvents[0]?.type).toBe(CARD_EVENT_TYPES.action);
    expect(postRestartEvents[0]?.object).toBe(persistentRes.card.cardId);
  });

  it('rejects script injection, cross-plugin/unowned topics, unauthorized clicks, and post-disable clicks', async () => {
    let pluginEnabled = true;
    let pluginReady = true;
    const env = makeEnv({
      enabled: () => pluginEnabled,
      ready: () => pluginReady,
    });
    const events = env.subscribe('iter');

    // Script injection rejected
    await expect(
      env.call(CARDS_METHODS.post, {
        operationId: 'op-xss1',
        topicId: 'web:main/t1',
        title: '<script>alert(1)</script>',
      })
    ).rejects.toThrow(PluginRpcError);

    await expect(
      env.call(CARDS_METHODS.post, {
        operationId: 'op-xss2',
        topicId: 'web:main/t1',
        title: 'Click',
        body: '[bad](javascript:alert(1))',
      })
    ).rejects.toThrow(PluginRpcError);

    await expect(
      env.call(CARDS_METHODS.post, {
        operationId: 'op-xss3',
        topicId: 'web:main/t1',
        title: 'Click',
        rows: [{ label: 'x', value: '<img onerror=alert(1)>' }],
      })
    ).rejects.toThrow(PluginRpcError);

    // Unowned normal topic and other plugin's topic rejected
    await expect(
      env.call(CARDS_METHODS.post, {
        operationId: 'op-unowned',
        topicId: 'web:main/normal',
        title: 'Spam',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    await expect(
      env.call(CARDS_METHODS.post, {
        operationId: 'op-other',
        topicId: 'web:main/t2',
        title: 'Cross-plugin',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Post valid card
    const res = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-ok',
      topicId: 'web:main/t1',
      cardKey: 'decision-1',
      title: 'Confirm step',
      actions: [{ id: 'go', label: 'Go' }],
    })) as { card: { cardId: string; messageId: string } };

    // Cross-plugin get/close denied
    expect(() => env.manager.getCard('other', res.card.cardId)).toThrow(PluginRpcError);

    // Unauthorized user click ignored
    env.manager.onButton(makeButtonEvent(res.card.messageId, cardActionButtonId(res.card.cardId, 'go'), { user: 'stranger' }));
    expect(events).toHaveLength(0);

    // Temporarily offline plugin: click explains status without emitting event, card stays open
    pluginReady = false;
    env.manager.onButton({
      ...makeButtonEvent(res.card.messageId, cardActionButtonId(res.card.cardId, 'go')),
      locale: 'zh-CN',
    });
    expect(events).toHaveLength(0);
    expect(env.manager.getCard('iter', res.card.cardId).card.state).toBe('open');
    expect(env.messages.get(res.card.messageId)?.pluginCard?.statusText).toContain('未运行');

    // Stale click arriving after plugin is disabled retires card immediately to unavailable
    const second = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-sec-2',
      topicId: 'web:main/t1',
      title: 'Second Sensitive',
      actions: [{ id: 'go', label: 'Go' }],
    })) as { card: { cardId: string; messageId: string } };
    pluginEnabled = false;
    pluginReady = true;
    env.manager.onButton(makeButtonEvent(second.card.messageId, cardActionButtonId(second.card.cardId, 'go')));
    expect(events).toHaveLength(0);
    expect(env.messages.get(second.card.messageId)?.pluginCard?.state).toBe('unavailable');
    expect(env.messages.get(second.card.messageId)?.buttons).toEqual([]);

    // Plugin disabled: remaining open card retired to unavailable, buttons stripped, clicks fail
    await env.manager.onPluginDisabled('iter');
    expect(env.messages.get(res.card.messageId)?.pluginCard?.state).toBe('unavailable');
    expect(env.messages.get(res.card.messageId)?.buttons).toEqual([]);
    env.manager.onButton(makeButtonEvent(res.card.messageId, cardActionButtonId(res.card.cardId, 'go')));
    expect(events).toHaveLength(0);
  });

  it('deduplicates cards.post via operationId and upserts via cardKey', async () => {
    const env = makeEnv();
    const first = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-dup',
      topicId: 'web:main/t1',
      cardKey: 'review-42',
      title: 'Review #42',
      actions: [{ id: 'approve', label: 'Approve' }],
    })) as { card: { cardId: string; version: number } };

    // Same operationId returns cached result without posting again
    const replay = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-dup',
      topicId: 'web:main/t1',
      cardKey: 'review-42',
      title: 'Review #42',
      actions: [{ id: 'approve', label: 'Approve' }],
    })) as { card: { cardId: string; version: number } };
    expect(replay.card.cardId).toBe(first.card.cardId);
    expect(env.messages.size).toBe(1);

    // New operationId with same cardKey updates in place
    const upserted = (await env.call(CARDS_METHODS.post, {
      operationId: 'op-upsert',
      topicId: 'web:main/t1',
      cardKey: 'review-42',
      title: 'Review #42 (updated)',
      actions: [{ id: 'approve', label: 'Approve' }],
    })) as { card: { cardId: string; version: number } };
    expect(upserted.card.cardId).toBe(first.card.cardId);
    expect(upserted.card.version).toBe(2);
    expect(env.messages.size).toBe(1);

    // List and close
    const listed = (await env.call(CARDS_METHODS.list, { topicId: 'web:main/t1', state: 'open' })) as { cards: unknown[] };
    expect(listed.cards).toHaveLength(1);
    const closed = (await env.call(CARDS_METHODS.close, {
      operationId: 'op-close',
      cardId: first.card.cardId,
      state: 'dismissed',
      statusText: 'Cancelled by plugin',
    })) as { card: { state: string } };
    expect(closed.card.state).toBe('dismissed');
  });

  describe('past the limit', () => {
    /** Posts one after the other, a second apart; `ask` puts a button on it. */
    const poster = (env: ReturnType<typeof makeEnv>) => {
      let n = 0;
      return async (params: Partial<CardPostParams> = {}, ask = false): Promise<string> => {
        env.advance(1000);
        const p = { topicId: 'web:main/t1', title: `card ${++n}`, ...(ask ? { actions: [{ id: 'go', label: 'Go' }] } : {}), ...params };
        return (await env.manager.postCard(p.topicId === 'web:main/t2' ? 'other' : 'iter', p)).card.cardId;
      };
    };
    const kept = async (env: ReturnType<typeof makeEnv>): Promise<string[]> =>
      ((await env.call(CARDS_METHODS.list, {})) as { cards: Array<{ cardId: string }> }).cards.map((c) => c.cardId);

    it('reports and questions both still go out after 200 cards, and a question asked long ago can still be answered', async () => {
      const env = makeEnv();
      const post = poster(env);
      const asked = await post({ closeOnAction: true }, true);
      const reports: string[] = [];
      for (let i = 1; i < MAX_CARDS_PER_PLUGIN; i += 1) reports.push(await post());
      const report = await post();
      const question = await post({}, true);
      const now = await kept(env);
      expect(now).toHaveLength(MAX_CARDS_PER_PLUGIN);
      expect(now).toEqual([asked, ...reports.slice(2), report, question]);
      // In the topic nothing has changed: every message is there, and none was edited.
      expect(env.messages.size).toBe(MAX_CARDS_PER_PLUGIN + 2);
      expect(env.edits).toEqual([]);
      await expect(env.call(CARDS_METHODS.update, { operationId: 'late', cardId: reports[0], title: 'x' })).rejects.toMatchObject({ data: { reason: 'card_not_found' } });
      const delivered = env.subscribe('iter');
      env.manager.onButton(makeButtonEvent('m1', cardActionButtonId(asked, 'go')));
      await vi.waitFor(() => expect(delivered).toMatchObject([{ type: 'card.action', object: asked }]));
      // So it is after a restart.
      const later = new PluginCardManager({ stateFile: env.stateFile, store: env.store, platforms: env.platforms, eventBus: new PluginEventBus() });
      expect(later.listCards('iter', {}).cards).toHaveLength(MAX_CARDS_PER_PLUGIN);
    });

    it('those that go are the longest untouched of what is answered, void or only told; a plugin has its own 200', async () => {
      const env = makeEnv();
      const post = poster(env);
      const theirs = await post({ topicId: 'web:main/t2' });
      const answered = await post({ closeOnAction: true }, true);
      const withdrawn = await post({}, true);
      const expired = await post({}, true);
      const form = await post({ closeOnAction: true, form: { fields: [{ kind: 'text', key: 'k', label: 'K', required: false }] } });
      env.store.setManaged('web:main/gone', 'claude', { pluginId: 'iter', key: 'gone', role: 'primary', createdAt: 1000 }, { platform: 'web', channel: 'main', thread: 'gone' });
      const topicDeleted = await post({ topicId: 'web:main/gone' }, true);
      const pressedOff = await post({ actions: [{ id: 'go', label: 'Go', disabled: true }] });
      const touched = await post();
      const waiting: string[] = [];
      while ((await kept(env)).length < MAX_CARDS_PER_PLUGIN) waiting.push(await post({}, true));
      env.advance(1000);
      env.manager.onButton(makeButtonEvent('m2', cardActionButtonId(answered, 'go')));
      env.advance(1000);
      await env.call(CARDS_METHODS.close, { operationId: 'c1', cardId: withdrawn });
      env.advance(1000);
      await env.call(CARDS_METHODS.close, { operationId: 'c2', cardId: expired, state: 'expired' });
      env.store.clear('web:main/gone');
      env.advance(1000);
      await env.call(CARDS_METHODS.update, { operationId: 'c3', cardId: touched, body: 'more' });
      const order = [topicDeleted, pressedOff, answered, withdrawn, expired, touched];
      for (const next of order) {
        expect(await kept(env)).toContain(next);
        await post({}, true);
        expect(await kept(env)).not.toContain(next);
      }
      // Now all wait: this one is refused by a name of its own, posts nothing, and any answer makes room again.
      const before = await kept(env);
      expect(before).toEqual(expect.arrayContaining([form, ...waiting]));
      const sent = env.messages.size;
      await expect(post()).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.RATE_LIMITED, data: { reason: 'card_limit_reached', limit: MAX_CARDS_PER_PLUGIN } });
      expect(env.messages.size).toBe(sent);
      expect(await kept(env)).toEqual(before);
      env.manager.onButton(makeButtonEvent('m5', cardSubmitButtonId(form), { form: { k: 'v' } }));
      await post();
      expect(env.manager.listCards('other', {}).cards.map((c) => c.cardId)).toEqual([theirs]);
    });

    it('a card that could not be posted costs none, and those posted at the same time take one each', async () => {
      const env = makeEnv();
      const post = poster(env);
      for (let i = 0; i < MAX_CARDS_PER_PLUGIN; i += 1) await post();
      const before = await kept(env);
      vi.mocked(env.adapter.sendButtons!).mockRejectedValueOnce(new Error('offline'));
      await expect(post()).rejects.toThrow();
      expect(await kept(env)).toEqual(before);
      const more = await Promise.all([post(), post(), post()]);
      expect((await kept(env)).slice(0, -3)).toEqual(before.slice(3));
      expect(new Set((await kept(env)).slice(-3))).toEqual(new Set(more));
    });
  });
});
