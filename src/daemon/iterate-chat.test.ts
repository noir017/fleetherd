import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import type { ConversationId } from '../types.js';
import { CODE, DOCS, gate, JOB, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: the main topic is where the person talks with the main agent, and nothing else goes on there. */

useWorlds();

const block = (words: string, text = ''): string => `\`\`\`\niterate ${words}\n${text}\n\`\`\``;
/** Start stops whatever the draft left going: that is not what is asked about here. */
async function started(files = CODE): Promise<World> {
  const w = await World.started(files);
  w.stopped.length = 0;
  return w;
}
/** Three jobs at once and then none, so that nothing is looked for while a test talks. */
async function three(files = CODE): Promise<World> {
  const w = await started(files);
  w.acts.pick = async (_t, n) => {
    for (const what of n === 1 ? ['a', 'b', 'c'] : []) await w.handIn('pick', ['next'], JOB.replace('Say what the app is', what));
    if (n > 1) await w.handIn('pick', ['none'], 'nothing else');
  };
  return w;
}
const titles = (w: World): string[] => w.it.entries.filter((e) => e.state === 'queued' || e.state === 'rough').map((e) => `#${e.n} ${e.title}`);

const brief = /^You are already in this directory[^\n]*\n\n↳ Iteration "app"[^]*# The list[^]*# Direction[^]*Make it easy to follow\.[^]*\n---\n\n↳ What the person says now\n\n/;

describe('while the person talks in the main topic', () => {
  it('jobs are picked, done and checked beside it, and nothing is put into it but their cards', async () => {
    const w = await started();
    await w.until(() => w.flat.phase === 'work', 'the first job at work');
    const talk = gate();
    w.says('main', 'tell me about it', () => talk.wait.then(() => 'All of it.'));
    // One more is picked meanwhile, from the copy as the main agent reads it.
    await w.until(() => w.flat.shelf.length > 0 && w.it.round.n >= 2, 'the job through its check and tried in the project, and others picked');
    await w.pass(10 * 60_000);
    expect(w.running.has(w.key('main'))).toBe(true);
    expect(w.to('main')).toEqual([]);
    expect(w.heard).toHaveLength(1);
    expect(w.stopped).toEqual([]);
    expect(w.posts).toEqual([expect.stringMatching(/sent to the main agent before/)]);
    talk.open();
    expect(w.card(1)).toContain('Waiting for you to take it');
    await w.pass(60 * 60_000);
    expect(w.to('main')).toEqual([]);
    expect(w.renewed.filter((r) => r.role === 'main')).toHaveLength(1);
  }, LONG);
});

describe('the main agent, in the main topic', () => {
  it('adds, orders, crosses off, pauses and asks with commands; the rest is refused and changes nothing', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1 && w.to('worker').length === 1, 'jobs on the list');
    w.service.dispatch(w.id, { type: 'add', text: 'theirs' });
    await w.until(() => w.it.pick === undefined && w.it.rest !== undefined, 'the picking for that over');
    const answers: string[] = [];
    const tried = (words: string[], text = ''): Promise<void> => w.handIn('main', words, text).then((r) => void answers.push(r.text), (e: Error) => void answers.push(`no: ${e.message}`));
    await tried(['move', '3', 'first']);
    await tried(['decline', '2'], 'nobody asks');
    await tried(['add'], 'The search loses letters');
    await tried(['add'], JOB);
    await tried(['ask'], 'question: Drop the old one?');
    expect(answers).toEqual(['#3 is moved', '#2 is crossed off', expect.stringContaining('#5 is on the list'), '#6 is queued', expect.stringContaining('the person has the question')]);
    expect(titles(w)).toEqual(['#3 c', '#4 theirs', '#5 The search loses letters', '#6 Say what the app is']);
    expect(w.panel.record(w.id, '2')).toMatchObject({ outcome: 'declined', note: 'nobody asks' });
    // The person hears of the question in the topic.
    expect(w.posts.at(-1)).toContain('Drop the old one?');

    const before = JSON.stringify(w.it);
    answers.length = 0;
    await tried(['decline', '4'], 'not worth it');
    await tried(['decline', '1'], 'mended');
    await tried(['next'], JOB);
    await tried(['none'], 'looked');
    await tried(['unneeded'], 'mended');
    await tried(['verdict', 'pass'], 'fine');
    for (const word of ['start', 'resume', 'accept', 'refuse', 'settings', 'delete']) await tried([word], '1');
    expect(answers).toEqual([
      expect.stringContaining('only they can cross it off'),
      expect.stringContaining('#1 is under way'),
      expect.stringContaining('`iterate add`'),
      expect.stringContaining('`iterate add`'),
      expect.stringContaining('only the agent doing the job'),
      expect.stringContaining('only the agent checking'),
      ...Array(2).fill(expect.stringMatching(/^no: .*only as a command.*only the person can do it.*web page/)),
      ...Array(4).fill(expect.stringMatching(/^no: .*only the person can take a job.*web page/)),
    ]);
    expect(JSON.stringify(w.it)).toBe(before);

    answers.length = 0;
    await tried(['pause'], 'the release is on');
    await tried(['pause']);
    expect(answers).toEqual([expect.stringContaining('Only the person can make it go on'), expect.stringContaining('paused already')]);
    expect(w.it).toMatchObject({ status: 'paused', pause: { why: 'main', note: 'the release is on' } });
    expect(w.posts.at(-1)).toMatch(/paused.*main agent[^]*the release is on/);
    // As the page's pause: the turn under way goes on, and nothing after it.
    expect(w.stopped).toEqual([]);
    w.commit(w.copy('work'), CODE(1), 'job 1');
    const sent = w.sent.length;
    work.open();
    await w.until(() => w.it.lines[0]?.phase === 'check', 'its work taken in');
    await w.pass(60 * 60_000);
    expect(w.sent).toHaveLength(sent);
    await w.op({ op: 'resume' });
    await w.until(() => w.to('reviewer').length === 1, 'it going on');
  }, LONG);

  it('does the same with blocks at the end of its reply, and the person reads what came of each', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1, 'jobs on the list');
    w.says('main', 'the header first, and note the footer', () =>
      [`Noted.`, block('move 3 first'), block('add', 'The footer is cut off'), block('decline 9', 'why'), block('next', JOB), block('resume')].join('\n\n')
    );
    await w.until(() => w.posts.some((p) => p.includes('Not done')), 'the answer');
    const said = w.posts.find((p) => p.includes('Not done'))!;
    expect(said).toMatch(/^\*\*Done, as the reply above says\*\*\n- #3 is moved\n- #4 is on the list[^]*\n\n\*\*Not done[^]*`iterate resume` is not done from a block[^]*there is no #9 on the list[^]*iterate add/);
    expect(titles(w).slice(0, 3)).toEqual(['#3 c', '#2 b', '#4 The footer is cut off']);
    // What it only shows is not done, and what it did by command and repeats is not done twice.
    const list = titles(w);
    const posts = w.posts.length;
    w.now += 1_000;
    w.says('main', 'how would I pause it?', () => `Like this:\n\n${block('pause')}\n\nShall I?`);
    await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'the second answer');
    w.now += 1_000;
    w.says('main', 'and the tabs', async () => {
      await w.handIn('main', ['add'], 'The tabs are lost');
      return `Done.\n\n${block('add', 'The tabs are lost')}`;
    });
    await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'the third answer');
    expect(w.it.status).toBe('running');
    expect(titles(w).filter((t) => !list.includes(t))).toEqual([expect.stringMatching(/The tabs are lost$/)]);
    expect(w.posts).toHaveLength(posts);
    // Nor with something else after it, a page among it: the reply does not end with it.
    const page = path.join(w.copy('main'), '..', 'status.md');
    w.now += 1_000;
    w.says('main', 'and what would you write?', () => [block('pause'), 'or', block('page', 'an example'), 'The config stays:', '```yaml\na: 1\n```'].join('\n\n'));
    await w.until(() => w.posts.length > posts, 'the fourth answer');
    expect(w.posts.at(-1)).toMatch(/^\*\*Not done[^]*`iterate pause`[^]*only shown[^]*`iterate page`[^]*only shown/);
    expect([w.it.status, fs.existsSync(page)]).toEqual(['running', false]);
    // Security invariant 6: nothing of this went back to the agent.
    expect(w.to('main')).toEqual([]);
    work.open();
  }, LONG);

  it('is not said to have left undone what it did by command and shows, only what it did not do', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1, 'jobs on the list');
    const sh = (text: string, label = 'sh'): string => `\`\`\`${label}\n${text}\n\`\`\``;
    const here = (text: string): string => `fleetherd iterate add - <<'EOF'\n${text}\nEOF`;
    /** What the person reads of it: the commands run, and the reply. */
    const after = async (commands: Array<[string[], string?]>, reply: string): Promise<string[]> => {
      const posts = w.posts.length;
      w.now += 1_000;
      w.says('main', 'do it', async () => {
        for (const [words, text = ''] of commands) await w.handIn('main', words, text);
        return reply;
      });
      await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'the answer');
      return w.posts.slice(posts).filter((p) => /Not done|as the reply above says/.test(p));
    };
    expect(await after([[['add'], 'The tabs are lost']], `On the list:\n\n${sh(here('The tabs are lost'))}`)).toEqual([]);
    expect(await after([[['add'], 'The header\njumps']], `On the list:\n\n${sh(here('The header jumps  '), '')}\n\nThe tests say\n\n${sh('12 passed', '')}`)).toEqual([]);
    expect(await after([[['move', '3', 'first']]], `First now:\n\n${sh('fleetherd iterate move 3 first')}`)).toEqual([]);
    expect(await after([[['move', '2', 'first']]], `First now:\n\n${block('move #2 first')}`)).toEqual([]);
    expect(await after([[['decline', '2'], 'not needed']], `Gone:\n\n${sh('fleetherd iterate decline 2 it is not needed any more')}`)).toEqual([]);
    // Beside it, what was not done; and in a later turn, what was done in this one.
    const both = await after([[['add'], 'The footer hides']], `Both:\n\n${sh(`${here('The footer hides')}\nfleetherd iterate move 3 last`)}`);
    expect(both).toEqual([expect.stringMatching(/^\*\*Not done[^]*`iterate move 3 last`[^]*only shown/)]);
    expect(both[0]).not.toContain('iterate add');
    expect(await after([], `As before:\n\n${sh('fleetherd iterate move 3 first')}`)).toEqual([expect.stringContaining('`iterate move 3 first`')]);
    expect(await after([[['add'], 'One']], `Two:\n\n${sh(here('Another'))}`)).toEqual([expect.stringContaining('`iterate add`')]);
    // The one the reply ends with is done; the same further up is that one.
    expect(await after([], `Like this:\n\n${block('add', 'Three')}\n\nSo:\n\n${block('add', 'Three')}`)).toEqual([expect.not.stringContaining('Not done')]);
    expect(await after([[['pause'], 'the release is on']], `Paused:\n\n${sh('fleetherd iterate pause', 'bash')}`)).toEqual([]);
    expect(w.it).toMatchObject({ status: 'paused', pause: { note: 'the release is on' } });
    work.open();
  }, LONG);

  it('writes the page it was shown, and not over one it has not seen since it was cleared', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.it.mainSince !== undefined, 'the main topic in the project');
    w.page('found by whoever picked\n');
    expect(await w.writes('mine')).toMatchObject({ refused: true, text: expect.stringContaining('found by whoever picked') });
    expect(await w.writes('both')).not.toHaveProperty('refused');
    await w.op({ op: 'clear' });
    expect(await w.writes('mine again')).toMatchObject({ refused: true, text: expect.stringContaining('both') });
  }, LONG);
});

describe('clearing the main topic', () => {

  it('is done at once, whatever runs there or in the project, and runs no turn; the next words go with how things stand, once', async () => {
    const w = await three();
    const [work, talk] = [gate(), gate()];
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1 && w.to('worker').length === 1, 'jobs on the list');
    w.says('main', 'hello');
    await w.until(() => w.it.talk === undefined, 'an answer');
    w.now += 1_000;
    w.says('main', 'a long story', () => talk.wait);
    const [before, sent, key] = [w.renewed.length, w.sent.length, w.key('main')];
    const at = w.now;
    await w.op({ op: 'clear' });
    expect([w.now, w.it.chat, w.stopped]).toEqual([at, 'brief', [key]]);
    expect(w.renewed.slice(before)).toMatchObject([{ role: 'main', agent: 'alpha', cwd: w.copy('main') }]);
    expect(w.posts.at(-1)).toContain('This conversation is cleared');
    await w.pass(10 * 60_000);
    expect(w.sent).toHaveLength(sent);

    w.says('main', 'and now?\n\nthe footer');
    w.now += 1_000;
    const heard = w.heard.at(-1)!;
    expect(heard).toMatch(brief);
    expect(heard).toMatch(/#1 a[^]*#2 b[^]*#3 c[^]*- hello\n- a long story/);
    expect(heard.endsWith('\n\nand now?\n\nthe footer')).toBe(true);
    // They see what went before their words, and those only once: without them.
    expect(w.posts.at(-1)).toMatch(/^\*\*Iteration · sent to the main agent before what you just said\*\*\n\n[^]*# The list/);
    expect(w.posts.at(-1)).not.toContain('What the person says now');
    // On record it is what they typed.
    expect(w.it.words.at(-1)!.text).toBe('and now?\n\nthe footer');
    await w.until(() => w.it.talk === undefined, 'an answer');
    w.says('main', 'thanks');
    expect(w.heard.at(-1)).toBe('thanks');
    work.open();
    talk.open();
  }, LONG);

  it('is the same with /clear, and across a restart at any point of it: told neither twice nor not at all', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1, 'jobs on the list');
    w.says('main', 'hello');
    await w.until(() => w.it.talk === undefined, 'an answer');

    // Cleared, and the gateway begins anew before a word is said.
    await w.op({ op: 'clear' });
    w.boot();
    const said = (text: string): string => {
      w.now += 1_000;
      w.says('main', text);
      return w.heard.at(-1)!;
    };
    expect(said('one')).toMatch(brief);
    // Told, and gone again.
    w.boot();
    expect(said('two')).toBe('two');
    await w.until(() => !w.running.has(w.key('main')), 'the turns over');

    // Asked for, and gone before it was done: the next process does it, by itself.
    const renewed = w.renewed.length;
    vi.spyOn(w.service.deps.registry, 'renewTask').mockImplementation(() => new Promise(() => {}));
    w.clears('main');
    expect(w.it.chat).toBe('clear');
    w.boot();
    await w.until(() => w.renewed.length > renewed, 'the clearing');
    expect(w.renewed.slice(renewed).map((r) => r.role)).toEqual(['main']);
    expect(said('three')).toMatch(brief);
    expect(said('four')).toBe('four');
    // A prompt that turned out not to have got there takes what went before it along again.
    w.clears('main');
    await w.until(() => w.it.chat === 'brief', 'it cleared');
    const lost = w.service.introduce(w.key('main'), 'five', 'person')!;
    lost.went();
    expect(w.service.introduce(w.key('main'), 'five', 'person')).toBeUndefined();
    lost.lost();
    expect(w.service.introduce(w.key('main'), 'five', 'person')!.prompt).toMatch(brief);
    expect(w.to('main')).toEqual([]);
    work.open();
  }, LONG);

  it('that a restart got in the way of is done before anybody can write there, over or not, and not a second time', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1, 'jobs on the list');
    const renewed = (): number => w.renewed.filter((r) => r.role === 'main').length;
    const asked = async (): Promise<number> => {
      w.now += 1_000;
      w.says('main', 'hello');
      await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'an answer');
      vi.spyOn(w.service.deps.registry, 'renewTask').mockRejectedValueOnce(new Error('the gateway is restarting'));
      w.service.hold();
      await w.op({ op: 'clear' });
      expect(w.it.chat).toBe('clear');
      return renewed();
    };
    for (const over of [false, true]) {
      if (over) await w.op({ op: 'end' });
      const before = await asked();
      let first = 0;
      w.boot(() => {
        first = renewed();
        w.now += 1_000;
        w.says('main', 'after the restart');
      });
      // The conversation was new when the words got to it, and went with how things stand.
      expect(first, String(over)).toBe(before + 1);
      expect(w.heard.at(-1)).toMatch(brief);
      await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'the answer');
      await w.pass(60_000);
      expect([renewed(), w.it.chat]).toEqual([before + 1, undefined]);
    }
    work.open();
  }, LONG);

  it('works while it is paused and once it is over, and says when the settings could not be put on the new conversation', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    await w.op({ op: 'pause' });
    await w.op({ op: 'clear' });
    w.says('main', 'why did it stop?');
    expect(w.heard.at(-1)).toMatch(brief);
    vi.spyOn(w.service.deps.registry, 'renewTask').mockRejectedValueOnce(new Error('no such model'));
    expect(await w.panel.op(w.id, { op: 'clear' })).toMatchObject({ ok: false, error: expect.stringMatching(/cleared, but.*no such model/) });
    w.now += 1_000;
    w.says('main', 'hm');
    expect(w.heard.at(-1)).toMatch(brief);
    // Nobody could answer there: it is left as it is, and said.
    const agents = w.config.agents.splice(0, 1);
    const [renewed, stopped] = [w.renewed.length, w.stopped.length];
    expect(await w.panel.op(w.id, { op: 'clear' })).toMatchObject({ ok: false, error: expect.stringContaining('alpha') });
    expect([w.it.chat, w.renewed.length, w.stopped.length]).toEqual([undefined, renewed, stopped]);
    w.config.agents.unshift(...agents);
    await w.op({ op: 'end' });
    await w.op({ op: 'clear' });
    w.now += 1_000;
    w.says('main', 'what was the best of it?');
    expect(w.heard.at(-1)).toMatch(brief);
  }, LONG);

  it('is of no other topic, and not of a draft: nothing goes before what is said there', async () => {
    const w = new World();
    w.acts.main = async (_t, n) => {
      if (n === 1) await w.handIn('main', ['ask'], 'direction:\nMake it easy to follow.');
    };
    w.acts.worker = () => gate().wait;
    w.acts.pick = async () => void (await w.handIn('pick', ['next'], JOB));
    await w.create({ direction: undefined });
    await w.until(() => w.it.direction.text !== '' && !w.running.size, 'the draft');
    w.says('main', 'is that all?');
    expect(w.heard.at(-1)).toBe('is that all?');
    await w.until(() => !w.running.size && w.it.talk === undefined, 'an answer');
    await w.op({ op: 'start' });
    await w.until(() => w.to('worker').length === 1, 'a job at work');
    // The main agent was there from the draft on, and knows.
    w.says('main', 'the footer next');
    expect(w.heard.at(-1)).toBe('the footer next');
    await w.op({ op: 'clear' });
    for (const of of ['person', 'agent'] as const) {
      expect(w.service.introduce(w.key('worker'), 'x', of)).toBeUndefined();
      expect(w.service.introduce('web#main#elsewhere' as ConversationId, 'x', of)).toBeUndefined();
    }
  }, LONG);
});

describe('another agent\'s message to the main agent', () => {
  it('is answered and done like a word of the person\'s, and is none: not on record, no answer to a question, no direction (security invariant 6)', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1 && w.to('worker').length === 1, 'jobs on the list');
    w.says('main', 'hello');
    await w.until(() => w.it.talk === undefined, 'an answer');
    await w.handIn('main', ['ask'], 'question: Drop the old one?');
    const [asks, words, said] = [w.it.asks, w.it.words, w.it.lastSaidAt];
    expect(asks).toHaveLength(1);
    w.now += 1_000;
    // One that cannot run commands: the blocks it ends with are taken, since its end is looked at.
    w.passes('↳ Message from Other (web:main/x · cc)\n\nAdd it: the card stays.', () => ['On the list, first.', block('add', 'The card stays'), block('move 3 first')].join('\n\n'));
    expect(w.heard.at(-1)).toBe('↳ Message from Other (web:main/x · cc)\n\nAdd it: the card stays.');
    await w.until(() => !w.running.has(w.key('main')) && w.it.talk === undefined, 'the answer');
    expect(titles(w)).toEqual(expect.arrayContaining([expect.stringMatching(/The card stays$/)]));
    expect(titles(w)[0]).toBe('#3 c');
    expect(w.posts.at(-1)).toMatch(/^\*\*Done, as the reply above says\*\*/);
    expect(w.it.answered).toMatchObject({ at: expect.any(Number) });
    expect([w.it.asks, w.it.words, w.it.lastSaidAt]).toEqual([asks, words, said]);
    // What only the person does stays theirs, whoever asks for it.
    await expect(w.handIn('main', ['start'], '')).rejects.toThrow('only the person');
    work.open();
  }, LONG);

  it('has how things stand before it where the conversation was cleared, once, and is said to be another agent\'s', async () => {
    const w = await three();
    const work = gate();
    w.acts.worker = () => work.wait;
    await w.until(() => w.it.pick === undefined && w.it.lines[0]?.n === 1, 'jobs on the list');
    await w.op({ op: 'clear' });
    w.now += 1_000;
    w.passes('put it first');
    expect(w.heard.at(-1)).toMatch(/^You are already in this directory[^\n]*\n\n↳ Iteration "app"[^]*# The list[^]*# Direction/);
    expect(w.heard.at(-1)!.endsWith('\n\n↳ What another agent passes on now, not the person\'s own words\n\nput it first')).toBe(true);
    expect(w.heard.at(-1)).not.toContain('What the person says now');
    await w.until(() => w.it.talk === undefined, 'an answer');
    w.now += 1_000;
    w.says('main', 'thanks');
    expect(w.heard.at(-1)).toBe('thanks');
    work.open();
  }, LONG);

  it('goes into the main topic alone, from its start until it is over, and never from its own agents', async () => {
    const w = new World();
    w.acts.main = async (_t, n) => {
      if (n === 1) await w.handIn('main', ['ask'], 'direction:\nMake it easy to follow.');
    };
    w.acts.worker = () => gate().wait;
    w.acts.pick = async () => void (await w.handIn('pick', ['next'], JOB));
    const other = 'web#main#elsewhere' as ConversationId;
    await w.create({ direction: undefined });
    await w.until(() => w.it.direction.text !== '' && !w.running.size, 'the draft');
    expect(w.service.notHeard(w.key('main'), other)).toContain('not started');
    await w.op({ op: 'start' });
    await w.until(() => w.to('worker').length === 1, 'a job at work');
    expect(w.service.notHeard(w.key('main'), other)).toBeUndefined();
    expect(w.service.notHeard(w.key('main'), undefined)).toBeUndefined();
    expect(w.service.notHeard(w.key('worker'), other)).toContain('its main agent hears you in web:main/t1');
    expect(w.service.notHeard(w.key('main'), w.key('worker'))).toContain('its own agents');
    await w.op({ op: 'pause' });
    expect(w.service.notHeard(w.key('main'), other)).toBeUndefined();
    await w.op({ op: 'end' });
    expect(w.service.notHeard(w.key('main'), other)).toContain('over');
  }, LONG);
});

describe('an iteration of before', () => {
  it('goes on from the middle of a clearing or of its page, with nothing asked in its main topic', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.it.mainSince !== undefined, 'the main topic in the project');
    await w.op({ op: 'pause' });
    await w.until(() => w.running.size === 0, 'the turns over');
    const older = { ...asVersion2(w.it), status: 'running', pause: undefined, clear: { state: 'page', sent: true }, talk: w.now } as const;
    const { store } = w.service.deps;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    store.save(JSON.parse(JSON.stringify(older)) as never);
    const [sent, renewed] = [w.to('main').length, w.renewed.filter((r) => r.role === 'main').length];
    w.boot();
    await w.until(() => w.it.chat === 'brief' && w.landed(1), 'it cleared, and going on');
    expect(w.it.talk).toBeUndefined();
    expect(w.to('main')).toHaveLength(sent);
    expect(w.renewed.filter((r) => r.role === 'main').length).toBe(renewed + 1);
  }, LONG);

  it('has its main topic put in the project again when the person deleted that, and its agent told', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    w.says('main', 'hello');
    await w.until(() => w.it.talk === undefined, 'an answer');
    w.remove(w.it.topics.main!.thread!);
    await w.until(() => w.it.pause?.why === 'topic', 'the pause');
    const renewed = w.renewed.filter((r) => r.role === 'main').length;
    await w.op({ op: 'resume' });
    await w.until(() => w.it.chat === 'brief', 'the new one in the project');
    expect(w.renewed.filter((r) => r.role === 'main').slice(renewed)).toMatchObject([{ cwd: w.copy('main') }]);
    // There was nothing in it to clear.
    expect(w.posts.filter((p) => p.includes('is cleared'))).toEqual([]);
  }, LONG);
});
