import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { PLUGIN_CARD_ICONS, type PluginCard } from '../../types.js';
import { renderWebPluginCard } from '../web-markdown.js';
import { diskTranscriptStore } from './index.js';
import { message, open, sync, tick } from './page.dom.test-helpers.js';
import { TopicStore, WebRoom } from './room.js';

describe('webui page: gateway plugin topic cards (R01)', () => {
  const T = 'a1b2c3d4';

  function cardMsg(
    id: string,
    card: PluginCard,
    buttons: Array<{ id: string; label: string }> = [],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      ...message(id, renderWebPluginCard(card)),
      pluginCard: card,
      buttons,
      ...extra,
    };
  }

  it('renders a button card with inline SVG icon, attribution, rows, and posts api/click', async () => {
    const h = await open();
    const card: PluginCard = {
      cardId: 'crd_1',
      pluginId: 'iter',
      pluginName: 'Iteration',
      title: 'Approve deployment?',
      subtitle: 'Staging -> Production',
      body: 'Ready to ship **v2.1.0**.',
      icon: 'bell',
      tone: 'warning',
      badge: 'Needs decision',
      rows: [{ label: 'Target', value: 'prod-us-east' }],
      actions: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      state: 'open',
      version: 1,
    };
    const buttons = [
      { id: 'pcd:crd_1:btn:approve', label: 'Approve' },
      { id: 'pcd:crd_1:btn:reject', label: 'Reject' },
    ];
    await h.emit(sync(T, [cardMsg('m1', card, buttons)], [T]));

    const el = h.doc.querySelector<HTMLElement>('#log .pcard')!;
    expect(el).not.toBeNull();
    expect(el.dataset.cardId).toBe('crd_1');
    expect(el.dataset.pluginId).toBe('iter');
    expect(el.dataset.tone).toBe('warning');
    expect(el.dataset.st).toBe('open');
    expect(el.querySelector('.pcard-ic svg')).not.toBeNull();
    expect(el.querySelector('.pcard-title')!.textContent).toBe('Approve deployment?');
    expect(el.querySelector('.pcard-sub')!.textContent).toBe('Staging -> Production');
    expect(el.querySelector('.pcard-src')!.textContent).toBe('Iteration');
    expect(el.querySelector('.pcard-badge')!.textContent).toBe('Needs decision');
    expect(el.querySelector('.pcard-body')!.innerHTML).toContain('<strong>v2.1.0</strong>');
    expect(el.querySelector('.pcard-rk')!.textContent).toBe('Target');
    expect(el.querySelector('.pcard-rv')!.textContent).toBe('prod-us-east');

    await h.click('#log .pcard-btn[data-btn="pcd:crd_1:btn:approve"]');
    expect(h.calls.find((c) => c.path === 'api/click')?.body).toEqual({
      topic: T,
      messageId: 'm1',
      buttonId: 'pcd:crd_1:btn:approve',
    });
  });

  it('shows the title, button and status text in the language of the page, and follows a switch', async () => {
    const h = await open();
    const card: PluginCard = {
      cardId: 'crd_l',
      pluginId: 'iter',
      title: { default: 'Browser · Docs', 'zh-CN': '浏览器 · Docs' },
      actions: [
        { id: 'view', label: { default: 'View browser', 'zh-CN': '查看浏览器' }, openView: { view: 'viewer' } },
        { id: 'ok', label: { default: 'Done', 'zh-CN': '完成' } },
      ],
      statusText: { default: 'Waiting', 'zh-CN': '等待中' },
      state: 'open',
      version: 1,
    };
    const shown = (): Array<string | null> =>
      [...h.doc.querySelectorAll('#log .pcard-title, #log .pcard-btn, #log .pcard-foot')].map((el) => el.textContent);
    await h.emit(sync(T, [cardMsg('m1', card, [{ id: 'pcd:crd_l:btn:ok', label: 'Done' }])], [T]));
    expect(shown()).toEqual(['Browser · Docs', 'View browser', 'Done', 'Waiting']);
    await h.click('[data-status-id="status.locale"]');
    expect(shown()).toEqual(['浏览器 · Docs', '查看浏览器', '完成', '等待中']);
  });

  it('draws every icon a card may name', async () => {
    const h = await open();
    const cards = PLUGIN_CARD_ICONS.map((icon, i) =>
      cardMsg(`m${i}`, { cardId: `crd_${i}`, pluginId: 'iter', title: icon, icon, state: 'open', version: 1 }),
    );
    await h.emit(sync(T, cards, [T]));
    const drawn = [...h.doc.querySelectorAll<HTMLElement>('#log .pcard')]
      .filter((el) => el.querySelector('.pcard-ic svg'))
      .map((el) => el.querySelector('.pcard-title')!.textContent);
    expect(drawn).toEqual([...PLUGIN_CARD_ICONS]);
  });

  it("opens the plugin's own view from a card button, in this topic, without a click for the gateway", async () => {
    const opened: unknown[] = [];
    const h = await open({
      extras: {
        createGatewayPluginsPlugin: () => ({
          id: 'gateway-plugins',
          activate(ctx: { commands: { register(id: string, run: (req: unknown) => void): void } }) {
            ctx.commands.register('gateway-plugins.openView', (req) => {
              opened.push(JSON.parse(JSON.stringify(req)));
            });
          },
        }),
      },
    });
    const card: PluginCard = {
      cardId: 'crd_view',
      pluginId: 'demo',
      title: 'Sign-in needed',
      actions: [
        { id: 'open', label: 'Open', style: 'primary', openView: { view: 'viewer', params: { page: 'p"1' }, key: 'p1' } },
        { id: 'off', label: 'Off', disabled: true, openView: { view: 'viewer' } },
      ],
      state: 'open',
      version: 1,
    };
    await h.emit(sync(T, [cardMsg('m1', card)], [T]));
    const buttons = [...h.doc.querySelectorAll<HTMLButtonElement>('#log .pcard-btn')];
    expect(buttons.map((b) => [b.textContent, b.disabled])).toEqual([['Open', false], ['Off', true]]);
    expect(h.doc.querySelector('#log .pcard-foot')).toBeNull();

    await h.click('#log .pcard-btn[data-card-view="open"]');
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened).toEqual([
      { plugin: 'demo', title: 'Sign-in needed', view: 'viewer', params: { page: 'p"1' }, key: 'p1', topic: T },
    ]);
    expect(h.calls.some((c) => c.path === 'api/click')).toBe(false);

    await h.emit({ t: 'msg', msg: cardMsg('m1', { ...card, state: 'expired', version: 2 }) });
    expect(h.doc.querySelector('#log .pcard-btn')).toBeNull();
  });

  it('validates and submits a form card, supports cancel, and renders settled submitted values', async () => {
    const h = await open();
    const formCard: PluginCard = {
      cardId: 'crd_form',
      pluginId: 'iter',
      pluginName: 'Iteration',
      title: 'Release parameters',
      form: {
        fields: [
          { key: 'tag', label: 'Tag', kind: 'text', required: true },
          { key: 'canary', label: 'Canary %', kind: 'number', integer: true, required: true, default: 10 },
          { key: 'notify', label: 'Notify', kind: 'boolean', required: false, default: true },
        ],
        submitLabel: 'Ship it',
        cancelLabel: 'Hold off',
      },
      state: 'open',
      version: 1,
    };
    const buttons = [
      { id: 'pcd:crd_form:submit', label: 'Ship it' },
      { id: 'pcd:crd_form:cancel', label: 'Hold off' },
    ];
    await h.emit(sync(T, [cardMsg('m2', formCard, buttons)], [T]));

    const form = h.doc.querySelector<HTMLFormElement>('#log .pcard form.ask-form');
    expect(form).not.toBeNull();
    expect(form?.getAttribute('data-submit-btn')).toBe('pcd:crd_form:submit');
    expect(form?.getAttribute('data-cancel-btn')).toBe('pcd:crd_form:cancel');

    // Submit empty required field -> blocked client-side, no api/click
    const EventCtor = h.doc.defaultView!.Event;
    form!.dispatchEvent(new EventCtor('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(h.calls.filter((c) => c.path === 'api/click')).toHaveLength(0);
    expect(form!.querySelector('.ask-fd.bad')).not.toBeNull();

    // Fill tag and submit
    const tagInput = form!.querySelector<HTMLInputElement>('input.ask-in');
    tagInput!.value = 'v2.2.0';
    tagInput!.dispatchEvent(new EventCtor('input', { bubbles: true }));
    form!.dispatchEvent(new EventCtor('submit', { bubbles: true, cancelable: true }));
    await tick();

    const click = h.calls.find((c) => c.path === 'api/click');
    expect(click?.body).toEqual({
      topic: T,
      messageId: 'm2',
      buttonId: 'pcd:crd_form:submit',
      form: { tag: 'v2.2.0', canary: 10, notify: true },
    });

    // Server resolves card -> form replaced by settled values
    const settledCard: PluginCard = {
      ...formCard,
      state: 'resolved',
      version: 2,
      form: { ...formCard.form!, submitted: { tag: 'v2.2.0', canary: 10, notify: true } },
      statusText: 'Submitted by operator',
    };
    await h.emit({ t: 'msg', msg: cardMsg('m2', settledCard, []) });
    expect(h.doc.querySelector('#log .pcard form.ask-form')).toBeNull();
    expect(h.doc.querySelector('#log .pcard .ask-vs')?.textContent).toContain('v2.2.0');
    expect(h.doc.querySelector('#log .pcard .pcard-st')?.textContent).toBe('Completed');
    expect(h.doc.querySelector('#log .pcard .pcard-foot')?.textContent).toBe('Submitted by operator');
  });

  it('keeps restored persistent cards clickable across restart epochs (hist=true) and disables closed cards', async () => {
    const h = await open();
    const persistedCard: PluginCard = {
      cardId: 'crd_restart',
      pluginId: 'iter',
      title: 'Pending decision from before restart',
      actions: [{ id: 'proceed', label: 'Proceed', style: 'primary' }],
      state: 'open',
      version: 1,
    };
    const closedCard: PluginCard = {
      cardId: 'crd_closed',
      pluginId: 'iter',
      title: 'Already retired',
      actions: [{ id: 'proceed', label: 'Proceed' }],
      state: 'unavailable',
      version: 2,
    };
    // g: 0 is earlier than sync epoch (hist = true)
    await h.emit(
      sync(
        T,
        [
          cardMsg('m_old', persistedCard, [{ id: 'pcd:crd_restart:btn:proceed', label: 'Proceed' }], { g: 0 }),
          cardMsg('m_dead', closedCard, [], { g: 0 }),
        ],
        [T],
      ),
    );

    // Persisted open card with restored buttons is still clickable even though hist=true!
    const liveBtn = h.doc.querySelector<HTMLButtonElement>('#log .pcard[data-card-id="crd_restart"] .pcard-btn');
    expect(liveBtn).not.toBeNull();
    expect(liveBtn?.disabled).toBe(false);
    await h.click('#log .pcard[data-card-id="crd_restart"] .pcard-btn');
    expect(h.calls.find((c) => c.path === 'api/click')?.body).toEqual({
      topic: T,
      messageId: 'm_old',
      buttonId: 'pcd:crd_restart:btn:proceed',
    });

    // Closed/unavailable card has no action buttons and shows unavailable hint
    expect(h.doc.querySelector('#log .pcard[data-card-id="crd_closed"] .pcard-btn')).toBeNull();
    expect(h.doc.querySelector('#log .pcard[data-card-id="crd_closed"] .pcard-foot')?.textContent).toBe(
      'This plugin is currently disabled.',
    );
  });

  it('escapes HTML/script payloads in card metadata fields and persists pluginCard through diskTranscriptStore', async () => {
    const h = await open();
    const tricky: PluginCard = {
      cardId: 'crd_xss',
      pluginId: 'iter',
      pluginName: '<b>Evil</b>',
      title: '<img src=x onerror=alert(1)>',
      subtitle: '<script>window.__xss=1</script>',
      badge: '<em>tag</em>',
      rows: [{ label: '<a>k</a>', value: '<svg onload=alert(1)>' }],
      statusText: '<iframe src="javascript:alert(1)">',
      state: 'open',
      version: 1,
    };
    await h.emit(sync(T, [cardMsg('m_xss', tricky, [])], [T]));
    const el = h.doc.querySelector('#log .pcard')!;
    expect(el.querySelector('script, img, iframe, svg')).toBeNull();
    expect(el.querySelector('.pcard-title')?.textContent).toBe('<img src=x onerror=alert(1)>');

    // Transcript disk round-trip
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-pcard-disk-'));
    try {
      const makeRoom = (): WebRoom => {
        const room = new WebRoom(
          { ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'web' },
          new TopicStore(path.join(tmp, 'topics.json')),
        );
        room.useTranscripts(diskTranscriptStore(path.join(tmp, 'transcripts')));
        return room;
      };
      const room1 = makeRoom();
      const topicId = room1.topics.create('plugin').id;
      const diskCard: PluginCard = {
        cardId: 'crd_disk',
        pluginId: 'iter',
        title: { default: 'Persisted card', 'zh-CN': '留存的卡片' },
        statusText: { default: 'Waiting', 'zh-CN': '等待中' },
        actions: [
          { id: 'ok', label: { default: 'OK', 'zh-CN': '好' }, style: 'primary' },
          { id: 'open', label: 'Open', openView: { view: 'viewer', params: { page: 'p1' }, key: 'p1' } },
        ],
        state: 'open',
        version: 1,
      };
      room1.post(topicId, {
        own: false,
        html: renderWebPluginCard(diskCard),
        pluginCard: diskCard,
        buttons: [{ id: 'pcd:crd_disk:btn:ok', label: 'OK' }],
      }, 'Persisted card');
      room1.dispose();

      const room2 = makeRoom();
      const events: Array<{ t: string; messages?: Array<{ pluginCard?: PluginCard }> }> = [];
      room2.subscribe(topicId, (_id, ev) => events.push(ev as { t: string; messages?: Array<{ pluginCard?: PluginCard }> }))();
      const loaded = events[0]?.messages?.find((m) => m.pluginCard?.cardId === 'crd_disk');
      room2.dispose();
      expect(loaded?.pluginCard?.title).toEqual(diskCard.title);
      expect(loaded?.pluginCard?.statusText).toEqual(diskCard.statusText);
      expect(loaded?.pluginCard?.actions).toEqual(diskCard.actions);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
