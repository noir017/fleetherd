import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type { AgentElicitation, AgentPermissionRequest, AskCard, ButtonInteraction, ElicitAnswer, MessageRef } from '../types.js';
import type { CallOffReason } from './conversation-context.js';
import { DaemonMenus, elicitCard, permissionCard, questionCard, settledCard, type MenuDeps } from './daemon-menus.js';

/**
 * A question's card (AskCard) rides beside its text on the post and on every edit after it, so a
 * platform that draws it (the web UI) always has the question's current state — and one that does
 * not still gets exactly the text it got before.
 */

const ADDRESS = { channel: 'main', thread: 't1' };
const CONV = 'web#main#t1';

interface Post {
  text: string;
  buttons: ButtonSpec[];
  opts?: SendOptions;
}

function rig(caps: { editButtons?: boolean; forms?: boolean; locale?: 'en' | 'zh-CN' } = {}) {
  const sends: Post[] = [];
  const edits: Post[] = [];
  const textEdits: string[] = [];
  let n = 0;
  const adapter = {
    platform: 'web',
    platformType: 'webui',
    capabilities: { buttons: true, editButtons: caps.editButtons ?? true, editMessage: true, forms: caps.forms ?? false },
    sendButtons: async (_a: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      sends.push({ text, buttons, ...(opts ? { opts } : {}) });
      return { address: ADDRESS, messageId: `m${++n}` } as MessageRef;
    },
    editButtons: async (_r: MessageRef, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      edits.push({ text, buttons, ...(opts ? { opts } : {}) });
    },
    editMessage: async (_r: MessageRef, text: string) => {
      textEdits.push(text);
    },
    sendMessage: async () => ({ address: ADDRESS, messageId: `m${++n}` }),
  } as unknown as PlatformAdapter;
  const menus = new DaemonMenus({
    config: { locale: caps.locale ?? 'en' },
    platforms: new Map([['web', adapter]]),
    registry: { reclaimAfterAskTimeout: () => {} },
    voice: { onClick: () => false },
    schedules: undefined,
    delegation: { childChanged: () => {} },
    offlineNames: () => new Map(),
  } as unknown as MenuDeps);
  const click = (buttonId: string): void => menus.onButton({ buttonId } as ButtonInteraction);
  const lastCard = (list: Post[]): AskCard | undefined => list.at(-1)?.opts?.ask;
  return { adapter, menus, sends, edits, textEdits, click, lastCard };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const FORM: AgentElicitation = {
  message: 'A form',
  questions: [
    {
      key: 'question_0',
      prompt: 'Which fruit?',
      options: [
        { label: 'Apple', value: 'apple', description: 'Crisp' },
        { label: 'Pear', value: 'pear' },
      ],
      multi: false,
    },
    {
      key: 'question_1',
      prompt: 'Which drinks?',
      options: [
        { label: 'Tea', value: 'tea' },
        { label: 'Coffee', value: 'coffee' },
        { label: 'Juice', value: 'juice' },
      ],
      multi: true,
      customKey: 'question_1_custom',
    },
  ],
};

const PERMISSION: AgentPermissionRequest = {
  title: 'Bash: ```rm -rf build```',
  detail: '- a\n+ b',
  options: [
    { optionId: 'allow', label: 'Allow', allows: true },
    { optionId: 'reject', label: 'Reject', allows: false },
  ],
};

afterEach(() => {
  vi.useRealTimers();
});

describe('ask cards', () => {
  it('an elicitation posts each round as a card, and repaints it as it is ticked and answered', async () => {
    const r = rig();
    const done = r.menus.onElicitRequest(CONV, r.adapter, ADDRESS, FORM);
    await settle();
    expect(r.lastCard(r.sends)).toEqual({
      variant: 'question',
      prompt: 'Which fruit?',
      step: { n: 1, of: 2 },
      options: [{ label: 'Apple', description: 'Crisp' }, { label: 'Pear' }],
      multi: false,
      acceptsText: false,
      state: 'open',
    });
    // The text other platforms get is unchanged by it.
    expect(r.sends[0]?.text).toBe('(1/2) Which fruit?\n\n**Apple** — Crisp');

    r.click(r.sends[0]!.buttons[0]!.id);
    await settle();
    expect(r.lastCard(r.edits)).toMatchObject({ state: 'answered', picked: [0], step: { n: 1, of: 2 } });
    expect(r.edits.at(-1)?.buttons).toEqual([]);

    const second = r.sends[1]!;
    expect(second.opts?.ask).toMatchObject({ step: { n: 2, of: 2 }, multi: true, acceptsText: true, picked: [], state: 'open' });
    // Done with nothing ticked says so on the card rather than settling.
    r.click(second.buttons[3]!.id);
    await settle();
    expect(r.lastCard(r.edits)).toMatchObject({ state: 'open', picked: [], emptyDone: true });

    r.click(second.buttons[2]!.id);
    r.click(second.buttons[0]!.id);
    await settle();
    const ticked = r.lastCard(r.edits);
    expect(ticked).toMatchObject({ state: 'open', picked: [0, 2] });
    expect(ticked?.emptyDone).toBeUndefined();

    r.click(second.buttons[3]!.id);
    const answer: ElicitAnswer = await done;
    expect(answer).toEqual({ action: 'accept', content: { question_0: 'apple', question_1: ['tea', 'juice'] } });
    const settled = r.lastCard(r.edits);
    expect(settled).toMatchObject({ state: 'answered', picked: [0, 2] });
    expect(settled?.emptyDone).toBeUndefined();
  });

  it('a typed reply settles the card with what was typed', async () => {
    const r = rig();
    const asked = r.menus.askButtons(r.adapter, ADDRESS, 'When?', ['Mon', 'Fri'], 60_000, CONV, {
      card: questionCard('When?', ['Mon', 'Fri']),
    });
    await settle();
    expect(r.menus.answerPendingAskWithText(CONV, 'next Tuesday')).toBe(true);
    await expect(asked).resolves.toEqual({ kind: 'text', text: 'next Tuesday' });
    expect(r.lastCard(r.edits)).toEqual({
      variant: 'question',
      prompt: 'When?',
      options: [{ label: 'Mon' }, { label: 'Fri' }],
      multi: false,
      acceptsText: true,
      state: 'answered',
      typed: 'next Tuesday',
    });
  });

  it('a permission request carries its change, its colours and its deadline, and times out as such', async () => {
    vi.useFakeTimers();
    const r = rig();
    const card = permissionCard(PERMISSION, 120_000);
    expect(card).toEqual({
      variant: 'permission',
      prompt: 'Bash: ``rm -rf build``',
      detail: '- a\n+ b',
      options: [
        { label: 'Allow', allows: true },
        { label: 'Reject', allows: false },
      ],
      multi: false,
      acceptsText: false,
      timeoutMin: 2,
      state: 'open',
    });
    const asked = r.menus.askButtons(r.adapter, ADDRESS, 'text', ['Allow', 'Reject'], 120_000, CONV, { acceptsText: false, card });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(asked).resolves.toEqual({ kind: 'timeout' });
    expect(r.lastCard(r.edits)).toMatchObject({ variant: 'permission', state: 'timeout' });
  });

  it('a question called off says why', async () => {
    const r = rig();
    const asked = r.menus.askButtons(r.adapter, ADDRESS, 'Go on?', ['Yes'], 60_000, CONV, { card: questionCard('Go on?', ['Yes']) });
    await settle();
    expect(r.menus.cancelPendingAsks(CONV, 'stopped')).toBe(1);
    await expect(asked).resolves.toBeNull();
    expect(r.lastCard(r.edits)).toMatchObject({ state: 'cancelled', reason: 'The agent was stopped' });
  });

  it('hands back the way to draw a tapped card once more, buttons gone, and no way where there is no card', async () => {
    const r = rig();
    const card = questionCard('Send?', ['Send', 'Cancel']);
    const asked = r.menus.askButtons(r.adapter, ADDRESS, 'Send?', ['Send', 'Cancel'], 60_000, CONV, { card, acceptsText: false });
    await settle();
    r.click(r.sends[0]!.buttons[0]!.id);
    const outcome = await asked;
    expect(r.lastCard(r.edits)).toMatchObject({ state: 'answered', picked: [0] });
    if (outcome?.kind !== 'option') throw new Error('not answered');
    outcome.redraw?.({ state: 'failed', reason: 'gone' });
    expect(r.edits.at(-1)).toEqual({ text: 'Send?\n\n→ Selected: Send', buttons: [], opts: { ask: { ...card, state: 'failed', picked: [0], reason: 'gone' } } });

    const bare = r.menus.askButtons(r.adapter, ADDRESS, 'Go?', ['Yes'], 60_000, CONV, {});
    await settle();
    r.click(r.sends[1]!.buttons[0]!.id);
    await expect(bare).resolves.toEqual({ kind: 'option', labels: ['Yes'] });
  });

  it('a question asked without a card, or on a platform that cannot repaint buttons, goes as before', async () => {
    const r = rig();
    void r.menus.askButtons(r.adapter, ADDRESS, 'Start?', ['Start', 'Cancel'], 60_000, CONV, { kind: 'dispatch', acceptsText: false });
    await settle();
    expect(r.sends[0]?.opts).toEqual({ kind: 'dispatch', acceptsText: false });
    r.click(r.sends[0]!.buttons[0]!.id);
    await settle();
    expect(r.edits.at(-1)?.opts).toBeUndefined();

    // A button-only ask without a card or kind (such as an iteration-setting confirmation) still tells the platform typing does not answer it.
    void r.menus.askButtons(r.adapter, ADDRESS, 'Change settings?', ['Apply', 'Cancel'], 60_000, CONV, { acceptsText: false });
    await settle();
    expect(r.sends[1]?.opts).toEqual({ acceptsText: false });

    const plain = rig({ editButtons: false });
    const asked = plain.menus.askButtons(plain.adapter, ADDRESS, 'Go?', ['Yes'], 60_000, CONV, { card: questionCard('Go?', ['Yes']) });
    await settle();
    plain.click(plain.sends[0]!.buttons[0]!.id);
    await expect(asked).resolves.toEqual({ kind: 'option', labels: ['Yes'] });
    expect(plain.textEdits).toEqual(['Go?\n\n→ Selected: Yes']);
  });
});

describe('what is called off says why in the language of the gateway', () => {
  const WHY: Record<CallOffReason, { en: string; 'zh-CN': string }> = {
    stopped: { en: 'The agent was stopped', 'zh-CN': 'Agent 被停止了' },
    interrupted: { en: 'The agent was interrupted', 'zh-CN': 'Agent 被打断了' },
    rewound: { en: 'The conversation was rewound', 'zh-CN': '对话被回退了' },
    'agent process ended': { en: 'The agent process was ended', 'zh-CN': 'Agent 进程被结束了' },
    'context cleared': { en: 'The context was cleared', 'zh-CN': '上下文被清除了' },
    'stopped from the topic that opened it': { en: 'The agent was stopped from the topic that opened this one', 'zh-CN': 'Agent 随上级话题一起被停止了' },
    'stopped from the iteration page': { en: 'The agent was stopped from the iteration page', 'zh-CN': 'Agent 在迭代页面上被停止了' },
    'its job is over': { en: 'The job this topic was working on is over', 'zh-CN': '这个话题负责的活已经结束了' },
    'its conversation is cleared': { en: 'The context was cleared', 'zh-CN': '上下文被清除了' },
    'its check is called off': { en: 'The check this topic was doing was called off', 'zh-CN': '这个话题负责的检查被取消了' },
    'the iteration moved on': { en: 'The iteration has moved on', 'zh-CN': '迭代已经往下走了' },
    'its iteration is deleted': { en: 'The iteration was deleted', 'zh-CN': '迭代被删除了' },
  };
  const reasons = Object.keys(WHY) as CallOffReason[];
  const RELAY: AskCard = {
    ...questionCard('It is done', ['Send', 'Cancel']),
    variant: 'relay',
    target: { title: 'Icons', agent: 'cc' },
    acceptsText: false,
  };
  /** Each kind of card as it is asked, and what its agent is told once it is called off. */
  const KINDS: Record<AskCard['variant'], { ask: (r: ReturnType<typeof rig>) => Promise<unknown>; told: unknown }> = {
    question: { ask: (r) => r.menus.askButtons(r.adapter, ADDRESS, 'Go on?', ['Yes'], 60_000, CONV, { card: questionCard('Go on?', ['Yes']) }), told: null },
    relay: { ask: (r) => r.menus.askButtons(r.adapter, ADDRESS, 'Send?', ['Send', 'Cancel'], 60_000, CONV, { acceptsText: false, card: RELAY }), told: null },
    permission: { ask: (r) => r.menus.onPermissionRequest(CONV, r.adapter, ADDRESS, PERMISSION), told: { kind: 'cancelled' } },
    form: {
      ask: (r) => r.menus.onElicitRequest(CONV, r.adapter, ADDRESS, { message: 'Sign in', questions: [], fields: [{ key: 'account', label: 'Account', required: true, kind: 'text' }] }),
      told: { action: 'cancel' },
    },
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(['en', 'zh-CN'] as const)('%s', (locale) => {
    it.each(Object.keys(KINDS) as Array<AskCard['variant']>)('on the card of a %s and in the text beside it; the log and the agent get what they got', async (variant) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      for (const reason of reasons) {
        const r = rig({ locale, forms: true });
        const asked = KINDS[variant].ask(r);
        await settle();
        expect(r.menus.cancelPendingAsks(CONV, reason)).toBe(1);
        await expect(asked).resolves.toEqual(KINDS[variant].told);
        const why = WHY[reason][locale];
        expect(r.lastCard(r.edits)).toMatchObject({ variant, state: 'cancelled', reason: why });
        expect(r.edits.at(-1)?.text).toBe(`${r.sends[0]!.text}\n\n(${why})`);
        expect(log).toHaveBeenCalledWith(`[ask] ${CONV}: 1 question(s) called off (${reason})`);
      }
    });

    it('for a round that was still being posted, and where a message can only have its text edited', async () => {
      const r = rig({ locale });
      const answer = r.menus.onElicitRequest(CONV, r.adapter, ADDRESS, FORM);
      await settle();
      r.click(r.sends[0]!.buttons[0]!.id);
      // The second question is on its way: nothing is on screen to call off.
      expect(r.menus.cancelPendingAsks(CONV, 'stopped')).toBe(0);
      await expect(answer).resolves.toEqual({ action: 'cancel' });
      expect(r.lastCard(r.edits)).toMatchObject({ step: { n: 2, of: 2 }, state: 'cancelled', reason: WHY.stopped[locale] });

      const plain = rig({ locale, editButtons: false });
      void plain.menus.askButtons(plain.adapter, ADDRESS, 'Go on?', ['Yes'], 60_000, CONV);
      await settle();
      plain.menus.cancelPendingAsks(CONV, 'rewound');
      expect(plain.textEdits).toEqual([`Go on?\n\n(${WHY.rewound[locale]})`]);
    });
  });
});

describe('settledCard', () => {
  const open = elicitCard(FORM.questions[1]!, 1, 2, true);

  it('drops what only an open card says, and names the choice by index', () => {
    const ticking = { ...open, picked: [1], emptyDone: true };
    expect(settledCard(ticking, { kind: 'option', labels: ['Juice', 'Tea'] }, ['Tea', 'Coffee', 'Juice'], { state: 'cancelled' })).toEqual({
      ...open,
      state: 'answered',
      picked: [2, 0],
    });
    expect(settledCard(ticking, null, [], { state: 'replaced' })).toEqual({
      variant: 'question',
      prompt: 'Which drinks?',
      step: { n: 2, of: 2 },
      options: open.options,
      multi: true,
      acceptsText: true,
      state: 'replaced',
    });
  });

  it('keeps a typed reply to the length the text echo keeps', () => {
    const long = 'x'.repeat(400);
    expect(settledCard(open, { kind: 'text', text: long }, [], { state: 'cancelled' }).typed).toBe(`${'x'.repeat(300)}…`);
  });
});
