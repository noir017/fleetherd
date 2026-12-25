import { describe, expect, it } from 'vitest';
import { stepsOf, type Facts, type Steps } from './iterate-due.js';
import { addEntry } from './iterate-entries.js';
import { handInBlocks, listRefusal, pageBlock, parseHandIn, refusalOf, sameDeed, tookText } from './iterate-hand-in.js';
import type { EntrySource } from './iterate-list.js';
import { sayText } from './iterate-messages.js';
import { fromOlder, type OlderIteration } from './iterate-older.js';
import { repeats } from './iterate-picking.js';
import { reduce, type IterateEvent, type Say } from './iterate-reduce.js';
import { asVersion2 } from './iterate.test-helpers.js';
import { ITERATE, knownPage, newIteration, type HandIn, type IterateEntry, type IterateRecord, type Iteration } from './iterate.js';

/** The main topic is for talking: what the loop leaves alone there, what the main agent may do from it, and how it is cleared. */

const T0 = Date.UTC(2026, 0, 5, 2, 0, 0);
const MIN = 60_000;
const DONE = { kind: 'done' } as const;
const at = (thread: string) => ({ channel: 'main', thread });
const job = (what: string) => ({ what, evidence: 'e', done: 'd', verify: 'v' });
const next = (what: string): HandIn => ({ kind: 'next', ...job(what) });
const NONE: HandIn = { kind: 'none', looked: 'everywhere' };

const fresh = (direction?: string): Iteration =>
  newIteration({ id: 'abc123', name: 'app', project: { host: 'local', dir: '/p', branch: 'main' }, home: '/i', platform: 'web', ...(direction ? { direction } : {}) }, T0);

class Loop {
  now = T0;
  records = new Map<string, IterateRecord>();
  say: Say[] = [];
  constructor(public it: Iteration) {}
  send(...events: IterateEvent[]): this {
    for (const ev of events) {
      const out = reduce(this.it, ev, this.now);
      this.it = JSON.parse(JSON.stringify(out.it)) as Iteration;
      for (const r of out.records) this.records.set(r.key, r);
      this.say.push(...out.say);
    }
    return this;
  }
  after(ms: number): this {
    this.now += ms;
    return this;
  }
  steps(facts: Facts = {}): Steps {
    return stepsOf(this.it, facts, this.now);
  }
  picks(...hands: HandIn[]): this {
    if (!this.it.pick) this.send({ type: 'pick' });
    const { n } = this.it.round;
    this.send({ type: 'opened', topics: { pick: at(`p${n}`) }, n }, { type: 'sent', gen: this.it.pick!.gen });
    for (const hand of hands) this.send({ type: 'handIn', hand });
    return this.send({ type: 'ended', role: 'pick', end: DONE });
  }
  add(source: EntrySource, what?: string): IterateEntry {
    const d = { it: structuredClone(this.it), records: [], dropped: [], now: this.now };
    const entry = addEntry(d, { source, ...(what ? { job: job(what) } : { words: 'a sentence' }) });
    this.it = d.it;
    return entry;
  }
  /** The person writes in the main topic, and is answered. */
  talks(text: string, hand?: HandIn): this {
    this.send({ type: 'said', role: 'main', text });
    if (hand) this.chats(hand);
    return this.send({ type: 'ended', role: 'main', end: DONE, reply: 'ok' });
  }
  chats(hand: HandIn): this {
    return this.send({ type: 'handIn', hand, from: 'main' });
  }
  get titles(): string[] {
    return this.it.entries.map((e) => `#${e.n} ${e.title}`);
  }
}
/** Started with a direction of the person's own, its main topic put in the project with the first picking. */
const running = (): Loop => new Loop(fresh('Better.')).send({ type: 'opened', topics: { main: at('m') } }, { type: 'start' });
const drafted = (): Loop =>
  new Loop(fresh())
    .send({ type: 'opened', topics: { main: at('m') } }, { type: 'renewed', role: 'main' })
    .send({ type: 'handIn', hand: { kind: 'ask', question: '', options: [], direction: 'Better.' }, from: 'main' }, { type: 'start' });
const seated = (): Loop => running().send({ type: 'clear' }, { type: 'renewed', role: 'main' }, { type: 'briefed' });

describe('once it has started, the main topic', () => {
  it('is sent nothing by the loop, whatever happens beside it and however long it gets', () => {
    const l = seated();
    const quiet = (when: string): void => expect(l.steps().main, when).toEqual({ do: 'wait', why: 'turn' });
    quiet('started');
    l.picks(next('a'), NONE);
    quiet('picked');
    l.send({ type: 'said', role: 'main', text: 'how is it?' });
    quiet('while they talk');
    l.send({ type: 'begin', n: 1 }).send({ type: 'prepared', gen: l.it.lines[0]!.gen, base: 'b0' }).send({ type: 'sent', gen: l.it.lines[0]!.gen });
    // As a gateway of before told it: the main agent was cleared past six tenths.
    l.send({ type: 'ended', role: 'main', end: DONE, context: 0.95, reply: 'fine' } as IterateEvent);
    quiet('a long conversation');
    l.send({ type: 'ended', role: 'worker', end: DONE, head: 'c1', files: ['a.ts'] }).send({ type: 'sent', gen: l.it.lines[0]!.gen });
    l.send({ type: 'handIn', hand: { kind: 'verdict', verdict: 'pass', reason: 'ok', notes: [] }, evidence: [{ file: '1/1/x', name: 'x', size: 1 }] }, { type: 'ended', role: 'reviewer', end: DONE, head: 'c1' });
    l.send({ type: 'merged', n: 1, gen: l.it.lines[0]!.gen, result: { kind: 'landed', sha: 'm1' } });
    quiet('a job done');
    expect(l.records.get('1')).toMatchObject({ outcome: 'landed' });
    expect([l.it.turn, l.it.chat]).toEqual([undefined, undefined]);
  });

  it('holds up neither the picking nor a job while the person talks there', () => {
    const l = seated().picks(next('a')).after(MIN).send({ type: 'said', role: 'main', text: 'one moment' });
    const talking = { busy: { main: true } };
    expect(l.steps(talking)).toMatchObject({ line: { do: 'begin', n: 1 }, pick: { do: 'pick' } });
    l.send({ type: 'begin', n: 1 }, { type: 'pick' });
    expect(l.steps(talking)).toMatchObject({ line: { do: 'prepare', n: 1 }, pick: { do: 'send', role: 'pick', kind: 'opening' } });
    // Only the topic nobody was put in the project in yet: whoever is there would be cut off.
    const first = running();
    expect(first.steps(talking).pick).toEqual({ do: 'wait', why: 'busy', role: 'main' });
  });
});

describe('what the person says there', () => {
  it('shortens the wait after nothing was found to half an hour, and does not have jobs picked with every sentence', () => {
    const half = ITERATE.noneMs[0]!;
    const l = seated().picks(NONE).after(half).picks(NONE);
    const over = l.now;
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'none', until: over + ITERATE.noneMs[1]! });
    l.after(MIN).talks('look at the footer');
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'none', until: over + half });
    l.after(5 * MIN).talks('or do not');
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'none', until: over + half });
    l.after(half - 6 * MIN);
    expect(l.steps().pick).toEqual({ do: 'pick' });
  });

  it('is acted on at once where it answers a question, and where the main agent put it on the list', () => {
    const asked = seated().picks(next('a'), next('b'), next('c'), { kind: 'add', text: 'the tab is lost' }, { kind: 'ask', question: 'which tab?', options: [] });
    expect(asked.steps().pick).toEqual({ do: 'wait', why: 'turn' });
    expect(asked.after(MIN).talks('the left one').steps().pick).toEqual({ do: 'pick' });

    const resting = seated().picks(NONE).after(MIN).talks('the footer is wrong', { kind: 'add', text: 'the footer is wrong' });
    expect(resting.steps().pick).toEqual({ do: 'pick' });
    expect(resting.it.entries).toMatchObject([{ n: 1, state: 'rough', source: 'main', words: 'the footer is wrong' }]);
  });

  it('has one that was left as it was looked at again, but half an hour after the last time at the earliest', () => {
    const l = seated().picks(next('a'), next('b'), next('c'), { kind: 'add', text: 'the tab is lost' });
    const began = l.it.round.at;
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'turn' });
    l.after(MIN).talks('hm');
    expect(l.steps().pick).toEqual({ do: 'wait', why: 'none', until: began + ITERATE.noneMs[0]! });
    expect(l.after(ITERATE.noneMs[0]!).steps().pick).toEqual({ do: 'pick' });
  });
});

describe('the list, from the main topic', () => {
  it('takes a sentence as one to be written out, and all four parts as one that is queued', () => {
    const l = seated().picks(next('a'), NONE).chats({ kind: 'add', text: 'The search loses letters\nevery fourth one' }).chats({ kind: 'add', job: job('Show the length') });
    expect(l.it.entries.slice(1)).toMatchObject([
      { n: 2, title: 'The search loses letters', state: 'rough', source: 'main', words: 'The search loses letters\nevery fourth one' },
      { n: 3, title: 'Show the length', state: 'queued', source: 'main', what: 'Show the length' },
    ]);
    expect(l.it.entries.slice(1).every((e) => e.pickedIn === undefined)).toBe(true);
    // Neither is a picking's: that is not over because of it.
    const picking = seated().send({ type: 'pick' }).chats({ kind: 'add', job: job('x') });
    expect(picking.it.pick).toMatchObject({ jobs: [] });
    expect(picking.it.pick).not.toHaveProperty('took');
  });

  it('is put in order, and crossed off where an agent added it, with the reason on record', () => {
    const l = seated().picks(next('a'), next('b'), next('c'));
    l.chats({ kind: 'move', n: 3, to: 'first' }).chats({ kind: 'move', n: 1, to: 'last' });
    expect(l.titles).toEqual(['#3 c', '#2 b', '#1 a']);
    expect(l.steps().line).toEqual({ do: 'begin', n: 3 });
    l.chats({ kind: 'move', n: 1, to: { before: 2 } });
    expect(l.titles).toEqual(['#3 c', '#1 a', '#2 b']);
    l.chats({ kind: 'decline', n: 2, why: 'nobody asks' });
    expect(l.titles).toEqual(['#3 c', '#1 a']);
    expect(l.records.get('2')).toMatchObject({ outcome: 'declined', note: 'nobody asks' });
    l.chats({ kind: 'decline', title: 'Dark mode', why: 'there is one' });
    expect(l.records.get('4')).toMatchObject({ outcome: 'declined', title: 'Dark mode', note: 'there is one' });
    expect(l.it.pick).toBeUndefined();
  });

  it('is paused as the page does it: the job in hand is finished, nothing new is begun, and only the person goes on', () => {
    const l = seated().picks(next('a'), next('b'), NONE).send({ type: 'begin', n: 1 });
    l.send({ type: 'prepared', gen: l.it.lines[0]!.gen, base: 'b0' }).send({ type: 'sent', gen: l.it.lines[0]!.gen });
    const paged = new Loop(structuredClone(l.it)).send({ type: 'pause' });
    l.chats({ kind: 'pause', why: 'the release is on' });
    expect({ ...l.it, pause: undefined }).toEqual({ ...paged.it, pause: undefined });
    expect(l.it.pause).toEqual({ why: 'main', at: l.now, note: 'the release is on' });
    expect(sayText(l.it, l.say.at(-1)!, 'en')).toMatch(/paused.*main agent[^]*the release is on/);
    l.send({ type: 'ended', role: 'worker', end: DONE, head: 'c1', files: [] });
    expect(l.it.lines[0]).toMatchObject({ phase: 'check' });
    expect(l.steps()).toMatchObject({ line: { do: 'wait', why: 'paused' }, pick: { do: 'wait', why: 'paused' } });
    expect(l.send({ type: 'resume' }).it.pause).toBeUndefined();
  });
});

describe('what the main agent may do there', () => {
  const CTX = { evidence: 0, evidenceDir: '' };
  /** What it is answered, or nothing where it is let through. */
  const refused = (l: Loop, words: string[], text = '', desk: 'main' | 'pick' = 'main'): string | undefined => {
    const parsed = parseHandIn(words, text);
    if (!parsed.ok) return parsed.error;
    return refusalOf(l.it, desk, parsed.hand, CTX) ?? listRefusal(parsed.hand, l.it.entries, desk === 'main' ? 'chat' : 'pick');
  };
  const listed = (): Loop => {
    const l = seated().picks(next('a'), next('b'), NONE);
    l.add('person', 'theirs');
    l.add('routine', 'a routine');
    l.add('check');
    return l.send({ type: 'begin', n: 1 });
  };

  it('is to add, to order, to cross off what an agent added, to pause and to ask', () => {
    const l = listed();
    for (const [words, text] of [[['add'], 'a sentence'], [['move', '2', 'last'], ''], [['move', '3', 'before', '2'], ''], [['decline', '2'], 'why'], [['decline', '5'], 'why'], [['pause'], ''], [['ask'], 'question: q?']] as const) {
      expect(refused(l, [...words], text), words.join(' ')).toBeUndefined();
    }
    // Security invariant 6: what the person put there only they take away, nor a routine of theirs.
    expect(refused(l, ['decline', '3'], 'why')).toContain('only they can cross it off');
    expect(refused(l, ['decline', '4'], 'why')).toContain('a routine the person set up: only they can cross it off');
    for (const words of [['decline', '1'], ['move', '1', 'last'], ['move', '2', 'before', '1']]) expect(refused(l, words, 'why'), words.join(' ')).toContain('#1 is under way');
    expect(refused(l, ['move', '9', 'first'])).toContain('no #9');
  });

  it('is not to pick, and is told what to use instead', () => {
    const l = listed();
    expect(refused(l, ['next'], 'what: a\nevidence: b\ndone: c\nverify: d')).toContain('iterate add');
    expect(refused(l, ['none'], 'looked')).toContain('iterate add');
  });

  it('is never to start, go on, take, turn down, change the settings or delete: it is told who does and where', () => {
    const l = listed();
    for (const word of ['start', 'resume', 'continue', 'go', 'accept', 'refuse', 'reject', 'settings', 'set', 'delete', 'remove', 'end', 'stop', 'skip', 'clear', 'create', 'new', 'direction']) {
      for (const [locale, says] of [['en', /only the person .*web page/i], ['zh-CN', /只有人能.*网页/]] as const) {
        const parsed = parseHandIn([word], 'x', locale);
        expect(parsed, `${locale} ${word}`).toEqual({ ok: false, error: expect.stringMatching(says) });
      }
    }
    // A command nobody ever had is another matter.
    expect(refused(l, ['dance'], 'x')).toMatch(/not "dance"/);
  });

  it('is told what it did, and that it is paused or over already', () => {
    const l = listed();
    const says = (hand: HandIn, n: number): string => tookText(l.it, hand, n);
    expect([says({ kind: 'move', n: 2, to: 'first' }, 2), says({ kind: 'decline', n: 2, why: 'x' }, 2), says({ kind: 'add', text: 'x' }, 6)]).toEqual(['#2 is moved', '#2 is crossed off', expect.stringContaining('#6 is on the list')]);
    expect(says({ kind: 'pause' }, 0)).toContain('Only the person can make it go on');
    l.send({ type: 'pause' });
    expect(refused(l, ['pause'])).toContain('paused already');
    expect(refused(l, ['add'], 'x')).toBeUndefined();
    l.send({ type: 'end' });
    for (const words of [['add'], ['pause'], ['move', '2', 'last'], ['decline', '2'], ['ask']]) expect(refused(l, words, 'x'), words[0]).toBe('the iteration has ended');
  });

  it('may do the same with blocks at the end of a reply, where nothing follows them and each says what it is', () => {
    const block = (first: string, text = ''): string => `\`\`\`\n${first}\n${text}\n\`\`\``;
    const hands = (reply: string): string[] => {
      const found = handInBlocks(reply, 'en', false, true);
      return [...(found.last ? found.hands.map((h) => h.kind) : []), ...(found.last ? found.wrong : [])];
    };
    expect(hands(`Noted.\n\n${block('iterate add', 'a sentence')}\n${block('iterate move 3 first')}\n${block('fleetherd iterate pause')}`)).toEqual(['add', 'move', 'pause']);
    expect(hands(`You could run\n${block('iterate pause')}\nyourself.`)).toEqual([]);
    // Something of a job's parts that the person asked to see is no hand-in.
    expect(hands(`Like this?\n${block('what: Show the length', 'evidence: e\ndone: d\nverify: v')}`)).toEqual([]);
    expect(hands(block('iterate resume'))).toEqual([expect.stringMatching(/only the person/i)]);
  });

  describe('and what a reply only shows', () => {
    const F = '```';
    const block = (text: string, label = ''): string => `${F}${label}\n${text}\n${F}`;
    const of = (reply: string, broke = false): { hands: HandIn[]; wrong: string[] } => {
      const { hands, wrong, shown = [] } = handInBlocks(reply, 'en', broke, true);
      return { hands, wrong: [...shown.map((s) => s.why), ...wrong] };
    };
    const shown = expect.stringContaining('only shown');

    it('is not done, whatever block comes after it, and that is said where the reply ends with one', () => {
      const ends = [block('a: 1', 'yaml'), block('12 passed'), block('fleetherd iterate jobs'), block('x', 'markdown'), '~~~\nx\n~~~'];
      for (const end of ends) {
        for (const command of ['iterate pause', 'fleetherd iterate pause', 'iterate decline 7\nnot needed', 'iterate add\nExample', 'iterate move 3 first']) {
          for (const label of ['', 'text', 'bash']) {
            const reply = `It would be\n\n${block(command, label)}\n\nThe config stays:\n\n${end}`;
            expect(of(reply), reply).toEqual({ hands: [], wrong: [shown] });
          }
        }
        expect(of(`${block('pause', 'iterate')}\n${end}`)).toEqual({ hands: [], wrong: [shown] });
      }
      // Never closed, with others after it: where it ends is anybody's guess.
      expect(of(`${F}iterate add\nExample\n\nAnd the config:\n${block('a: 1', 'yaml')}`)).toEqual({ hands: [], wrong: [shown] });
      // Inside an example it is a part of that.
      expect(of(block(`${F}iterate pause\n${F}`, 'markdown'))).toEqual({ hands: [], wrong: [] });
      expect(of(`${F}${F}\n${block('iterate pause')}\n${F}${F}`)).toEqual({ hands: [], wrong: [] });
    });

    it('takes nothing from what the reply does end with', () => {
      const { hands, wrong } = of(`To stop it:\n${block('iterate pause')}\nI only noted this:\n${block('iterate add\nThe footer')}\n\n${block('iterate move 3 first')}`);
      expect(hands).toEqual([{ kind: 'add', text: 'The footer' }, { kind: 'move', n: 3, to: 'first' }]);
      expect(wrong).toEqual([expect.stringMatching(/^Block 1 of 3 \(`iterate pause`\) was not taken: .*only shown/)]);
      expect(of(`The tests say\n\n${block('12 passed')}\n\n${block('iterate add\nReal one')}`)).toEqual({ hands: [{ kind: 'add', text: 'Real one' }], wrong: [] });
      // A text may have blocks of its own.
      const text = `The footer\n${block('fleetherd iterate pause', 'sh')}\nis cut off`;
      expect(of(block(`iterate add\n${text}`))).toEqual({ hands: [{ kind: 'add', text }], wrong: [] });
      expect(of(`${F}${block(`iterate add\nThe footer\n${block('a')}`)}${F}`.replace(/^`{6}/, '````').replace(/`{6}$/, '````')).hands).toEqual([{ kind: 'add', text: `The footer\n${block('a')}` }]);
      // The last one goes on to the end when it is not closed, but not when the turn broke off in it.
      expect(of(`${F}iterate add\nThe footer`).hands).toEqual([{ kind: 'add', text: 'The footer' }]);
      expect(of(`${F}iterate add\nThe foo`, true)).toEqual({ hands: [], wrong: [] });
    });

    it('is known by what it does, so that it can be told from what the turn did by command', () => {
      const { shown = [] } = handInBlocks(`${block("fleetherd iterate add - <<'EOF'\nThe footer\nEOF\nfleetherd iterate move #3 first", 'sh')}\n${block('iterate page\n# Now')}\n${block('a: 1', 'yaml')}`, 'en', false, true);
      expect(shown.map(({ why: _why, ...s }) => s)).toEqual([{ hand: { kind: 'add', text: 'The footer' } }, { hand: { kind: 'move', n: 3, to: 'first' } }, { page: true }]);
      const same = (a: string[], b: string[]): boolean => {
        const [x, y] = [a, b].map(([words = '', text = '']) => parseHandIn(words.split(' '), text));
        return x!.ok && y!.ok && sameDeed(x!.hand, y!.hand);
      };
      expect([same(['add', 'The header\n jumps'], ['add', 'The header jumps']), same(['pause', 'a release'], ['pause']), same(['decline 7', 'x'], ['decline #7', 'y'])]).toEqual([true, true, true]);
      expect([same(['add', 'one'], ['add', 'two']), same(['move 3 first'], ['move 3 last']), same(['decline 7', 'x'], ['decline 8', 'x']), same(['decline', 'A\nx'], ['decline', 'B\nx'])]).toEqual([false, false, false, false]);
    });

    it('is no page either, which the file would have for good', () => {
      const page = `Mine would read\n\n${block('iterate page\n# Now\nan example')}\n\nand the config\n\n${block('a: 1', 'yaml')}`;
      expect(pageBlock(page, true)).toEqual({ rest: page });
      expect(of(page)).toEqual({ hands: [], wrong: [shown] });
      const both = pageBlock(`Noted.\n\n${block('iterate add\nThe footer')}\n${block('iterate page\n# Now\nit works')}`, true);
      expect(both.page).toEqual({ body: '# Now\nit works', closed: true });
      expect(of(both.rest).hands).toEqual([{ kind: 'add', text: 'The footer' }]);
    });

    it('is told from a command of the person\'s at the end, which is said not to be done, whatever stands beside it', () => {
      for (const line of ['settings merge all', 'accept 1', 'resume now please', 'set direction: the header first', 'delete']) {
        for (const reply of [block(`iterate ${line}`), block(`fleetherd iterate ${line}`), block(line, 'iterate')]) {
          expect(of(`Changed.\n\n${reply}`), reply).toEqual({ hands: [], wrong: [expect.stringMatching(/only the person can/i)] });
        }
      }
      expect(of(`Like so:\n${block('iterate over the list')}`)).toEqual({ hands: [], wrong: [] });
    });
  });

  it('is not done twice because the reply repeats what the command did', () => {
    const l = listed().chats({ kind: 'add', text: 'a sentence of mine' }).chats({ kind: 'add', job: job('whole') }).chats({ kind: 'decline', n: 2, why: 'x' });
    const again = (hand: HandIn): boolean => repeats(l.it, hand, [...l.records.values()]);
    expect([again({ kind: 'add', text: 'a sentence of mine' }), again({ kind: 'add', job: job('whole') }), again({ kind: 'decline', n: 2, why: 'x' })]).toEqual([true, true, true]);
    expect([again({ kind: 'add', text: 'another' }), again({ kind: 'pause' }), again({ kind: 'move', n: 3, to: 'last' })]).toEqual([false, false, false]);
    expect(repeats(l.chats({ kind: 'pause' }).it, { kind: 'pause' }, [])).toBe(true);
  });
});

describe('clearing it', () => {
  it('is only ever the person\'s doing, at any time but in a draft, and touches nothing else', () => {
    for (const how of ['running', 'paused', 'ended'] as const) {
      const l = seated().picks(next('a'), NONE).send({ type: 'said', role: 'main', text: 'hm' });
      if (how === 'paused') l.send({ type: 'pause' });
      if (how === 'ended') l.send({ type: 'end' });
      const was = l.it;
      l.send({ type: 'clear' });
      expect(l.it.chat, how).toBe('clear');
      const { chat: _chat, talk: _talk, ...rest } = l.it;
      const { talk: _was, ...before } = was;
      expect(rest, how).toEqual(before);
    }
    const draft = new Loop(fresh()).send({ type: 'clear' });
    expect(draft.it).toMatchObject({ status: 'draft', turn: { role: 'main', kind: 'draft', sent: false } });
    expect(draft.it.chat).toBeUndefined();
  });

  it('that a gateway did not get to is still to be done, while paused too, once nobody talks there', () => {
    const l = seated().send({ type: 'clear' });
    expect(l.steps().main).toEqual({ do: 'clear' });
    expect(l.steps({ busy: { main: true } }).main).toEqual({ do: 'wait', why: 'busy', role: 'main' });
    expect(l.steps({ offline: true }).main).toEqual({ do: 'wait', why: 'machine' });
    expect(l.send({ type: 'pause' }).steps()).toMatchObject({ main: { do: 'clear' }, line: { do: 'wait', why: 'paused' }, pick: { do: 'wait', why: 'paused' } });
    l.send({ type: 'renewed', role: 'main' });
    expect(l.steps().main).toEqual({ do: 'wait', why: 'paused' });
    // Nothing to clear before the main topic was ever put in the project: that begins anew by itself.
    expect(running().send({ type: 'clear' }).steps().main).toEqual({ do: 'wait', why: 'turn' });
  });

  it('leaves the next words of the person to go with how things stand, once', () => {
    const l = seated().after(MIN).send({ type: 'clear' }).after(MIN).send({ type: 'renewed', role: 'main' });
    expect([l.it.chat, l.it.mainSince]).toEqual(['brief', l.now]);
    l.send({ type: 'briefed' });
    expect(l.it.chat).toBeUndefined();
    // The agent did not get it after all.
    expect(l.send({ type: 'briefed', lost: true }).it.chat).toBe('brief');
    // Said in the middle of it, they are not told twice.
    const quick = seated().send({ type: 'clear' }, { type: 'briefed' }, { type: 'renewed', role: 'main' });
    expect(quick.it.chat).toBeUndefined();
  });

  it('is what the first picking does to a topic nobody was put in, but not after a draft: that agent was told', () => {
    const l = running().send({ type: 'clear' }, { type: 'renewed', role: 'main' });
    expect(l.it.chat).toBe('brief');
    const { it } = drafted();
    expect([it.status, it.chat, it.mainSince]).toEqual(['running', undefined, T0]);
  });

  it('has it forget the page: what it writes there may not go over what it no longer knows', () => {
    const l = seated().send({ type: 'wrote', text: 'found out', by: 'main' });
    expect(knownPage(l.it, 'main')).toBe('found out');
    l.send({ type: 'clear' }, { type: 'renewed', role: 'main' });
    expect(knownPage(l.it, 'main')).toBe('');
    expect(l.it.page?.text).toBe('found out');
  });
});

describe('an iteration of before', () => {
  const older = (more: Partial<OlderIteration>, l = seated()): Loop => new Loop(fromOlder({ ...asVersion2(l.it), ...more } as OlderIteration));

  it('that was being cleared is cleared, at whatever point it was, and asks for no page first', () => {
    for (const clear of [{ state: 'page', sent: false }, { state: 'page', sent: true }, { state: 'page', sent: false, note: 'too long' }, { state: 'open', sent: false }] as const) {
      const l = older({ clear });
      expect(l.it.chat, JSON.stringify(clear)).toBe('clear');
      expect(l.it).not.toHaveProperty('clear');
      expect(l.steps().main).toEqual({ do: 'clear' });
    }
  });

  it('that was cleared already, and told so, is not cleared again: the person may have talked there since', () => {
    const l = older({ clear: { state: 'open', sent: true }, talk: T0 });
    expect([l.it.chat, l.it.talk, l.steps().main]).toEqual(['brief', T0, { do: 'wait', why: 'turn' }]);
  });

  it('has its main agent told what it can do now with the next words of the person, but not in a draft', () => {
    expect(older({}).it.chat).toBe('brief');
    expect(older({}, new Loop(fresh())).it.chat).toBeUndefined();
  });

  it('still has the answer to what the person said last', () => {
    const l = older({ talk: T0 }).after(MIN);
    expect(l.it.talk).toBe(T0);
    l.send({ type: 'ended', role: 'main', end: DONE, reply: 'The header.' });
    expect([l.it.talk, l.it.answered?.line]).toEqual([undefined, 'The header.']);
  });

  it('that was writing its page loses nothing of it, and is not asked for it again', () => {
    const turn = { role: 'main', kind: 'result', sent: true, nudges: 0 } as const;
    const l = older({ phase: 'wrap', turn, page: { text: 'half of it', at: T0 } });
    expect(l.it).toMatchObject({ oldPage: 'here', page: { text: 'half of it' } });
    expect([l.it.turn, l.steps().main]).toEqual([undefined, { do: 'wait', why: 'turn' }]);
  });
});
