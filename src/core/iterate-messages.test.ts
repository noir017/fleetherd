import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { asVersion2 } from './iterate.test-helpers.js';
import { newIteration, owedOf, phaseOf, type Iteration } from './iterate.js';
import { headerFor, messageFor, type MessageContext } from './iterate-messages.js';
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
  const ended = (role: 'main' | 'worker' | 'reviewer', head?: string): IterateEvent => ({ type: 'ended', role, end: DONE, ...(head ? { head, files: ['src/a.ts'] } : {}) });
  const sent = (): void => send({ type: 'sent', gen: owedOf(it).gen, at: NOW });
  const verdict = (word: 'pass' | 'redo'): IterateEvent => ({ type: 'handIn', hand: { kind: 'verdict', verdict: word, reason: `${word}: the list` }, evidence: [{ file: '1/1/a', name: 'a', size: 1 }] });
  const toCheck = (head: string): void => {
    if (phaseOf(it) === 'prepare') send({ type: 'prepared', gen: owedOf(it).gen, base: 'b0' });
    sent();
    send(ended('worker', head));
    sent();
  };
  send({ type: 'start' }, { type: 'said', role: 'main', text: 'faster, please' }, { type: 'page', text: 'how things stand' });
  sent();
  send(job(1), ended('main'));
  toCheck('c1');
  send(verdict('pass'), ended('reviewer', 'c1'));
  send({ type: 'merged', n: 1, gen: owedOf(it).gen, result: { kind: 'ready' } });
  sent();
  send(ended('main'), { type: 'handIn', hand: { kind: 'ask', question: 'Drop the old one?', options: ['yes', 'no'] } });
  send({ type: 'next', gen: owedOf(it).gen });
  sent();
  send(job(2), ended('main'));
  toCheck('c2');
  send(verdict('redo'), ended('reviewer', 'c2'));
  toCheck('c3');
  return it;
}

const STEPS = [
  ...(['draft', 'opening', 'busy', 'nudge', 'result', 'page', 'beforeClear'] as const).map((kind) => ({ role: 'main' as const, kind })),
  ...(['opening', 'nudge', 'redo', 'conflict', 'broken'] as const).map((kind) => ({ role: 'worker' as const, kind })),
  ...(['opening', 'nudge'] as const).map((kind) => ({ role: 'reviewer' as const, kind })),
];

/**
 * Every message as it is sent. What is written for the list of jobs and sent by nobody yet must not change
 * these on the way. Take a line out, or give it its new value, only with the change that is meant to.
 */
const SENT: Record<string, string> = {
  'en main draft': 'f6296621661b',
  'en main opening': 'ee0298e665fa',
  'en main busy': '9cd23e87fba7',
  'en main nudge': '4d9def7e55db',
  'en main result': 'd0ca2d8d7cb0',
  'en main page': 'b9e0f9035c8d',
  'en main beforeClear': 'f49a55ce5e7a',
  'en worker opening': '4727d7da31ad',
  'en worker nudge': '0462cea77773',
  'en worker redo': 'fa5cce11bc4a',
  'en worker conflict': '2df50ef0322f',
  'en worker broken': '9c966fea5050',
  'en reviewer opening': 'df7270e98861',
  'en reviewer nudge': '2473ae9a50ac',
  'zh-CN main draft': 'f0fad2ff94de',
  'zh-CN main opening': '216d7a2c8722',
  'zh-CN main busy': '7d85093cf0ea',
  'zh-CN main nudge': 'd6bc8dc5f026',
  'zh-CN main result': '9a2e6efa3755',
  'zh-CN main page': 'f51ab880b56f',
  'zh-CN main beforeClear': 'e24b6a5ad307',
  'zh-CN worker opening': '78b841af4157',
  'zh-CN worker nudge': '414361bf9fe8',
  'zh-CN worker redo': 'c0162b716eff',
  'zh-CN worker conflict': 'b77af8193b1d',
  'zh-CN worker broken': 'c4ba1d8b2b8e',
  'zh-CN reviewer opening': 'f01171648194',
  'zh-CN reviewer nudge': '162b2a7860c7',
};

/** What the checker was told before there was anything after it: that part was tried against known good and bad changes. */
const TRIED = { en: 'b63bf4410d7b', 'zh-CN': '11830fcbf697' } as const;

const textOf = (it: Iteration, step: (typeof STEPS)[number], locale: 'en' | 'zh-CN'): string => `${headerFor(it, step, locale)}\n${messageFor(it, step, { ...CTX, locale })}`;
const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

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
        now[`${locale} ${step.role} ${step.kind}`] = hashOf(textOf(it, step, locale));
      }
    }
    expect(now).toEqual(SENT);
  });

  it('leave the checker\'s task as it was tried out: what is new, and what the person wants of every check, stands after it', () => {
    const it = busy();
    it.settings = { ...it.settings, rules: { work: 'Test first.', check: 'On a phone too.' } };
    for (const locale of ['en', 'zh-CN'] as const) {
      const [task, more, ...rest] = textOf(it, { role: 'reviewer', kind: 'opening' }, locale).split(/\n\n(?=# (?:Two more things|还有两条)\n)/);
      expect(hashOf(task!)).toBe(TRIED[locale]);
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
