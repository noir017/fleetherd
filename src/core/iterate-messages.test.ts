import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { asVersion2 } from './iterate.test-helpers.js';
import { newIteration, owedOf, phaseOf, type Desk, type Iteration } from './iterate.js';
import { headerFor, messageFor, type MessageContext } from './iterate-messages.js';
import { chatOpening, pickContext, pickMessage, pickNudge } from './iterate-pick.js';
import { reduce, type IterateEvent } from './iterate-reduce.js';

const NOW = Date.UTC(2026, 0, 5, 2);
const DONE = { kind: 'done' } as const;
const CTX: Omit<MessageContext, 'locale'> = {
  mainDir: '/i/main',
  checkDir: '/i/check',
  evidenceDir: '/i/evidence/2-1',
  itemBranch: 'it/abc123/2',
  rules: ['AGENTS.md', 'CONTRIBUTING.md'],
  change: 'abc Fix it\n a.ts | 2 +-',
};

/** An iteration with something in every part of a message, by events alone: a finished job, a question, words, a page, a job under check that was sent back once. */
function busy(): Iteration {
  let it = newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', direction: 'Make it better' }, NOW);
  const send = (...events: IterateEvent[]): void => events.forEach((ev) => (it = reduce(it, ev, NOW).it));
  const job = (n: number): IterateEvent => ({ type: 'handIn', hand: { kind: 'next', what: `Job ${n}\nmore of it`, evidence: 'seen', done: 'it shows', verify: 'open it' } });
  const ended = (role: Desk, head?: string): IterateEvent => ({ type: 'ended', role, end: DONE, ...(head ? { head, files: ['src/a.ts'] } : {}) });
  const gen = (desk: Desk = 'worker'): number => owedOf(it, desk)!.gen;
  const sent = (desk?: Desk): void => send({ type: 'sent', gen: gen(desk), at: NOW });
  const verdict = (word: 'pass' | 'redo'): IterateEvent => ({ type: 'handIn', hand: { kind: 'verdict', verdict: word, reason: `${word}: the list` }, evidence: [{ file: '1/1/a', name: 'a', size: 1 }] });
  const toCheck = (head: string): void => {
    if (phaseOf(it) === 'prepare') send({ type: 'prepared', gen: gen(), base: 'b0' });
    sent();
    send(ended('worker', head));
    sent();
  };
  send({ type: 'start' }, { type: 'said', role: 'main', text: 'faster, please' }, { type: 'page', text: 'how things stand' });
  sent('pick');
  send(job(1), { type: 'handIn', hand: { kind: 'ask', question: 'Drop the old one?', options: ['yes', 'no'] } }, ended('pick'), { type: 'begin', n: 1 });
  toCheck('c1');
  send(verdict('pass'), ended('reviewer', 'c1'));
  send({ type: 'merged', n: 1, gen: gen(), result: { kind: 'ready' } }, { type: 'pick' });
  sent('pick');
  send(job(2), { type: 'begin', n: 2 });
  toCheck('c2');
  send(verdict('redo'), ended('reviewer', 'c2'));
  toCheck('c3');
  return it;
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

const STEPS = [
  ...(['draft', 'nudge', 'page', 'beforeClear'] as const).map((kind) => ({ role: 'main' as const, kind })),
  ...(['opening', 'nudge', 'redo', 'conflict', 'broken'] as const).map((kind) => ({ role: 'worker' as const, kind })),
  ...(['opening', 'nudge'] as const).map((kind) => ({ role: 'reviewer' as const, kind })),
];

/** Every message there is, as it is sent. Give a line its new value only with the change that is meant to. */
const SENT: Record<string, string> = {
  'en main draft': '05188c2dec84',
  'en main busy': 'c37d80e20503',
  'en main nudge': '4263ba4eaf38',
  'en main page': 'b63879e7b8d9',
  'en main beforeClear': '6fba8d2cb675',
  'en pick nudge': 'c5d78789418d',
  'en pick opening': '25e9b528e704',
  'en worker opening': '4727d7da31ad',
  'en worker nudge': '0462cea77773',
  'en worker redo': 'fa5cce11bc4a',
  'en worker conflict': '2df50ef0322f',
  'en worker broken': '9c966fea5050',
  'en reviewer opening': '2b0a703f7129',
  'en reviewer nudge': '2473ae9a50ac',
  'zh-CN main draft': '6b44c3a744e3',
  'zh-CN main busy': 'b130c98f11e5',
  'zh-CN main nudge': 'e2da0066c6a4',
  'zh-CN main page': '52f0f681a218',
  'zh-CN main beforeClear': '1c93f23b4c27',
  'zh-CN pick nudge': 'd8b6c84d1bfd',
  'zh-CN pick opening': '71b271808b40',
  'zh-CN worker opening': '78b841af4157',
  'zh-CN worker nudge': '414361bf9fe8',
  'zh-CN worker redo': 'c0162b716eff',
  'zh-CN worker conflict': 'b77af8193b1d',
  'zh-CN worker broken': 'c4ba1d8b2b8e',
  'zh-CN reviewer opening': '31df1bd9cb21',
  'zh-CN reviewer nudge': '162b2a7860c7',
};

/** What the checker was told before there was anything after it: that part was tried against known good and bad changes. */
const TRIED = { en: 'b63bf4410d7b', 'zh-CN': '11830fcbf697' } as const;

const textOf = (it: Iteration, step: (typeof STEPS)[number], locale: 'en' | 'zh-CN'): string => `${headerFor(it, step, locale)}\n${messageFor(it, step, { ...CTX, locale })}`;

describe('the messages of the loop', () => {
  it('has something in every part of them', () => {
    const it = busy();
    expect(asVersion2(it)).toMatchObject({ phase: 'check', items: 2, item: { n: 2, sentBack: 1, commit: 'c3' }, shelf: [{ n: 1 }], asks: [{ id: 1 }], words: [{ text: 'faster, please' }] });
  });

  it('are word for word what they were', () => {
    const it = busy();
    const now: Record<string, string> = {};
    for (const locale of ['en', 'zh-CN'] as const) {
      for (const step of STEPS) {
        now[`${locale} ${step.role} ${step.kind}`] = hash(textOf(it, step, locale));
      }
      const all = pickContext(it, { locale, tz: 'UTC', facts: { now: NOW, free: false, paused: false, isDoc: () => false }, records: it.recent });
      now[`${locale} pick opening`] = hash(`${headerFor(it, { role: 'pick', kind: 'opening' }, locale)}\n${pickMessage(all)}`);
      now[`${locale} pick nudge`] = hash(`${headerFor(it, { role: 'pick', kind: 'nudge' }, locale)}\n${pickNudge({ took: ['a'], wrong: ['b'] }, locale, it)}`);
      now[`${locale} main busy`] = hash(`${headerFor(it, { role: 'main', kind: 'busy' }, locale)}\n${chatOpening(all)}`);
    }
    expect(now).toEqual(SENT);
  });

  it('leave the checker\'s task as it was tried out: what is new, and what the person wants of every check, stands after it', () => {
    const it = busy();
    it.settings = { ...it.settings, rules: { work: 'Test first.', check: 'On a phone too.' } };
    for (const locale of ['en', 'zh-CN'] as const) {
      const [task, more, ...rest] = textOf(it, { role: 'reviewer', kind: 'opening' }, locale).split(/\n\n(?=# (?:Two more things|还有两条)\n)/);
      expect(hash(task!)).toBe(TRIED[locale]);
      expect(rest).toEqual([]);
      expect(more).toMatch(/\n\n# [^\n]+\nOn a phone too\.$/);
      expect(more).not.toContain('Test first.');
    }
  });

  it('give a job whose worker begins anew all of it: what the person wants of every job, and what they said of this one', () => {
    let it = busy();
    it = reduce(it, { type: 'said', role: 'worker', text: 'smaller, please' }, NOW).it;
    it.settings = { ...it.settings, rules: { work: 'Test first.', check: 'On a phone too.' } };
    it.entries.find((e) => e.n === 2)!.rework = 'conflict';
    for (const kind of ['opening', 'conflict'] as const) {
      const text = textOf(it, { role: 'worker', kind }, 'en');
      expect(text).toMatch(/- smaller, please\n\n# For every job \(set by the person\)\nTest first\.\n\n[^]*branch it\/abc123\/2/);
      expect(text).not.toContain('On a phone too.');
    }
  });
});
