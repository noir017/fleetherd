import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ITERATE, type Role } from '../core/iterate.js';
import type { ConversationId } from '../types.js';
import { buildIteratePanel } from './iterate-panel.js';
import { IterateStore } from './iterate-store.js';
import { CODE, DOCS, gate, git, JOB, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** The loop from end to end: what its agents are told and write down, and what stays on record of a job. */

useWorlds();

describe('the status page, written without its file', () => {
  const PICKS = { run: async (w: World) => void (await w.handIn('main', ['next'], JOB)), reply: `\`\`\`\niterate next\n${JOB}\n\`\`\`` };
  const FINDS_NONE = { run: async (w: World) => void (await w.handIn('main', ['none'], 'looked around')), reply: '```\niterate none\nlooked around\n```' };

  it.each(['commands', 'blocks at the end of a reply'] as const)('goes from round to round by %s alone, and is asked for no second time', async (how) => {
    const w = await World.started(DOCS);
    // Nobody can name a file they were never told of.
    w.acts.main = async () => {
      const page = `# After ${w.sent.length}\n\`\`\`\nnpm test\n\`\`\`\nfine`;
      const hand = w.flat.phase !== 'choose' ? undefined : w.it.round.n === 1 ? PICKS : FINDS_NONE;
      if (how !== 'commands') return [`\`\`\`\niterate page\n${page}\n\`\`\``, hand?.reply ?? ''].filter(Boolean).join('\n\n');
      expect((await w.writes(page)).text).toMatch(/^saved, \d+ of at most 4000 characters$/);
      await hand?.run(w);
      return 'ok';
    };
    await w.until(() => w.it.rest?.why === 'none', 'a second round that found nothing');
    expect(w.flat.phase).toBe('rest');
    expect(w.landed(1)).toBe(true);
    expect(w.to('main').map((m) => m.header)).toEqual(['**Iteration · round 1**', '**Iteration · result of #1**', '**Iteration · round 2**']);
    const last = w.sent.length;
    expect(w.status).toBe(`# After ${last}\n\`\`\`\nnpm test\n\`\`\`\nfine`);
    // What it wrote is what the next round began with.
    expect(w.to('main')[2]!.text).toContain('# After ');
    expect(fs.existsSync(path.join(w.it.home, 'records.md'))).toBe(false);
  }, LONG);

  it('is still asked for when it was not written, and the page the person saved does not count for it', async () => {
    const w = await World.started(DOCS);
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') await w.handIn('main', ['next'], JOB);
      else await w.saves(`theirs ${w.sent.length}`);
      return 'ok';
    };
    await w.until(() => w.it.round.n === 2, 'the next round');
    expect(w.to('main').map((m) => m.header).slice(0, 3)).toEqual(['**Iteration · round 1**', '**Iteration · result of #1**', '**Iteration · status page**']);
    // It says what the person made of it.
    expect(w.to('main')[2]!.text).toMatch(/after you last saw it[^]*theirs/);
  }, LONG);

  it('is asked for again when the one in a reply could not be saved, with the reason; what the person wrote is in the message and stays', async () => {
    const w = await World.started(DOCS);
    const answers = ['x'.repeat(ITERATE.pageChars + 1), 'mine', 'mine and theirs'];
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') return PICKS.reply;
      const page = answers.shift();
      if (page === 'mine') await w.saves('theirs');
      return `\`\`\`\niterate page\n${page}\n\`\`\``;
    };
    await w.until(() => w.it.round.n === 2, 'the next round');
    const asked = w.to('main').slice(1, 4).map((m) => m.text);
    expect(asked[1]).toContain('it is 4001 characters long; cut it to at most 4000');
    expect(asked[2]).toMatch(/was not saved\.[^]*after you last saw it[^]*theirs/);
    expect(w.status).toBe('mine and theirs');
  }, LONG);

  it('is known to be written, and changed by the person, by the next gateway process too', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    let wrote = '';
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') return void (await w.handIn('main', ['next'], JOB));
      if (wrote) return;
      wrote = (await w.writes('mine')).text;
      await held.wait;
    };
    await w.until(() => wrote !== '', 'the page written');
    await w.saves('mine, and theirs');
    // Its turn is over with this process: no hook, no outcome.
    w.cut();
    w.stops.get(w.key('main'))!();
    await Promise.all(w.running.values());
    held.open();
    w.boot();
    expect(await w.writes('mine again')).toMatchObject({ refused: true, text: expect.stringContaining('mine, and theirs') });
    expect(w.status).toBe('mine, and theirs');
    await w.until(() => w.to('main').length === 3, 'the next message');
    expect(w.to('main')[2]!.header).toBe('**Iteration · round 2**');
  }, LONG);
});

describe('`iterate page` and `records`', () => {
  const made = async (o: ConstructorParameters<typeof World>[0] = {}): Promise<World> => {
    const w = new World(o);
    await w.create({ direction: 'The checker looks for the red line.' });
    return w;
  };

  it('answer a page at once: how much was saved, or why nothing was', async () => {
    const w = await made();
    expect(await w.run('main', { kind: 'iterate-page' })).toEqual({ text: 'Status page of "app": 0 of at most 4000 characters\n\n(not written yet)' });
    expect(await w.writes('  # Now\nit works\n')).toEqual({ text: 'saved, 14 of at most 4000 characters' });
    expect(w.status).toBe('# Now\nit works');
    expect(await w.run('main', { kind: 'iterate-page' })).toEqual({ text: 'Status page of "app": 14 of at most 4000 characters\n\n# Now\nit works' });
    await expect(w.writes('x'.repeat(4812))).rejects.toThrow('not saved: it is 4812 characters long; cut it to at most 4000');
    await expect(w.writes(' \n')).rejects.toThrow(/^not saved: nothing was written/);
    expect(w.status).toBe('# Now\nit works');
    expect(await w.writes('x'.repeat(4000))).toEqual({ text: 'saved, 4000 of at most 4000 characters' });
  });

  it('let nobody but the main agent write it', async () => {
    const w = await made();
    await w.writes('mine');
    for (const who of ['worker', 'reviewer', 'elsewhere'] as const) await expect(w.writes('theirs', who), who).rejects.toThrow('written by the iteration\'s main agent');
    await expect(w.service.handle(w.key('main'), { kind: 'iterate-page-write', text: 'theirs' }, true)).rejects.toThrow(/not one of/);
    expect(w.status).toBe('mine');
  });

  it('do not write over what the person saved: the answer has it, and with that worked in the next one goes through', async () => {
    const w = await made();
    // Before the main agent ever wrote anything, and with nothing of it seen.
    await w.saves('theirs');
    const first = await w.writes('mine');
    expect(first).toMatchObject({ refused: true, text: expect.stringMatching(/^Not saved\.[^]*after you last saw it[^]*\n\ntheirs$/) });
    expect(w.status).toBe('theirs');
    expect(await w.writes('mine and theirs')).not.toHaveProperty('refused');
    await w.saves('mine, theirs and more');
    expect(await w.writes('mine')).toMatchObject({ refused: true });
    // Looked at, it is seen.
    await w.saves('mine, theirs and yet more');
    await w.run('main', { kind: 'iterate-page' });
    expect(await w.writes('all of it')).not.toHaveProperty('refused');
    // Somebody else's look is not the main agent's.
    await w.staffed();
    await w.saves('theirs again');
    await w.run('reviewer', { kind: 'iterate-page' });
    await w.run('elsewhere', { kind: 'iterate-page', id: w.id });
    expect(await w.writes('mine')).toMatchObject({ refused: true });
    expect(w.status).toBe('theirs again');
  });

  it('lose neither when both write at the same moment', async () => {
    const w = await made();
    await w.writes('before');
    const { page } = (await w.panel.detail(w.id))!;
    if (!page.ok) throw new Error(page.error);
    const copies = w.service.copiesOf(w.it);
    const write = copies.writeStatusPage.bind(copies);
    // The person's save goes in between the agent's look at the file and its write.
    vi.spyOn(copies, 'writeStatusPage').mockImplementationOnce(async (text, expected) => {
      await w.saves('theirs');
      return write(text, expected);
    });
    expect(await w.writes('mine')).toMatchObject({ refused: true, text: expect.stringContaining('theirs') });
    expect(w.status).toBe('theirs');
    expect(await w.writes('mine and theirs')).not.toHaveProperty('refused');
    // The other way round it is the person who is told.
    expect(await w.panel.writePage(w.id, 'over it', { mtimeMs: page.mtimeMs, size: page.size, sha256: page.sha256 })).toMatchObject({ ok: false, conflict: true });
    expect(w.status).toBe('mine and theirs');
  });

  it('go by what was last read where the state is of a gateway before this', async () => {
    const w = await made();
    await w.writes('as it was');
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const { pageSeen, ...old } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> & { round: Record<string, unknown> };
    expect(pageSeen).toBe('as it was');
    delete old.round.paged;
    fs.writeFileSync(file, JSON.stringify(old));
    w.boot();
    expect(await w.writes('newer')).toEqual({ text: 'saved, 5 of at most 4000 characters' });
  });

  it('show the last known page of a machine that is away, with its time, and save nothing there', async () => {
    const w = await made({ host: true });
    w.offline = true;
    await expect(w.run('main', { kind: 'iterate-page' })).rejects.toThrow('the machine myhost cannot be reached now');
    w.offline = false;
    await w.writes('as it was');
    w.offline = true;
    expect(await w.run('elsewhere', { kind: 'iterate-page', id: w.id })).toEqual({
      text: 'The page cannot be read now: the machine myhost cannot be reached now. This is what was on it when it was last read, 2026-01-05 08:00 (UTC):\n\nas it was',
    });
    await expect(w.writes('newer')).rejects.toThrow('not saved: the machine myhost cannot be reached now');
    expect(w.status).toBe('as it was');
  });

  it('are for the main agent and the checker, and for others with an id; not for the agent doing the job', async () => {
    const w = await made();
    await w.staffed();
    await w.writes('The checker looks for the red line, too.');
    const { id } = w;
    for (const kind of ['iterate-page', 'iterate-records'] as const) {
      const right = kind === 'iterate-page' ? 'red line' : 'nothing yet';
      for (const who of ['main', 'reviewer'] as const) for (const action of [{ kind }, { kind, id }]) expect((await w.run(who, action)).text, `${who} ${kind}`).toContain(right);
      expect((await w.run('elsewhere', { kind, id })).text).toContain(right);
      await expect(w.run('elsewhere', { kind })).rejects.toThrow(/add its id/);
      await expect(w.run('elsewhere', { kind, id: 'zzzzzz' })).rejects.toThrow(/no longer exists/);
      for (const action of [{ kind }, { kind, id }]) await expect(w.run('worker', action), kind).rejects.toThrow(/not shown to the agent doing the job/);
    }
  });

  it('nor does `iterate show` give the agent doing the job the direction or the page: only its check goes by what may be there', async () => {
    const w = await made();
    await w.staffed();
    await w.writes('The checker looks for the red line, too.');
    for (const action of [{ kind: 'iterate-show' }, { kind: 'iterate-show', id: w.id }] as const) {
      const shown = (await w.run('worker', action)) as unknown as Record<string, unknown>;
      expect(JSON.stringify(shown)).not.toContain('red line');
      expect(shown.withheld).toContain('not shown to the agent doing the job');
      expect(shown.iteration).toMatchObject({ id: w.id });
      for (const who of ['main', 'reviewer'] as const) expect(await w.run(who, action), who).toMatchObject({ direction: expect.stringContaining('red line'), page: expect.stringContaining('red line') });
    }
    expect(await w.run('elsewhere', { kind: 'iterate-show', id: w.id })).toMatchObject({ page: expect.stringContaining('red line') });
  });

  it('list the jobs, and tell everything about one', async () => {
    const w = await World.started((n) => (n === 1 ? CODE(n) : DOCS(n)));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 && w.flat.item!.n === 2 ? 'redo' : 'pass'], `it reads well\nand line two of ${w.flat.item!.n}`);
    };
    w.acts.worker = () => void w.commit(w.copy('work'), w.flat.item!.n === 1 ? CODE(1) : { 'README.md': `${w.sent.length}\n` }, `job ${w.flat.item!.n}`);
    await w.until(() => w.landed(2), 'the second job in');
    expect((await w.run('main', { kind: 'iterate-records' })).text.split('\n')).toEqual([
      '- #2 Say what the app is (passed the check and is in main)',
      '- #1 Say what the app is (passed the check, waiting for the person to take it; not in main yet)',
    ]);
    // On the shelf, the checker's words are still there.
    expect((await w.run('main', { kind: 'iterate-records', job: '1' })).text).toMatch(/^#1 Say what the app is\n\nResult: passed the check, waiting[^]*\nReason:\nit reads well\nand line two of 1$/);
    const two = (await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '2' })).text;
    expect(two).toContain(`Commit: ${git(w.bare, 'rev-parse', 'main^2')}`);
    expect(two).toContain(`Merged as: ${git(w.bare, 'rev-parse', 'main')}`);
    expect(two).toContain('Sent back: 1');
    expect(two).toContain('- 2/2/seen_it.txt (9 B)');
    await expect(w.run('main', { kind: 'iterate-records', job: '7' })).rejects.toThrow('there is no record #7; `fleetherd iterate records --all`');
  }, LONG);
});

describe('where an agent is told that it stands', () => {
  const HERE = 'You are already in this directory, so there is no need to `cd`: ';
  /** What each message of a role says of it, `no` for one that says nothing. */
  const told = (w: World, role: Role): string[] =>
    w.to(role).map(({ text }) => {
      expect(text.split(HERE).length, text.slice(0, 200)).toBeLessThanOrEqual(2);
      return text.startsWith(HERE) ? text.slice(HERE.length).split('\n')[0]! : 'no';
    });
  /** The directory each new conversation of a role was put in. */
  const put = (w: World, role: Role): string[] => w.renewed.filter((r) => r.role === role).map((r) => r.cwd);

  it('is where it was put, in the first message of every new conversation and in no other', async () => {
    const w = new World();
    await w.create();
    willing(w, (n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    // Its first turn commits nothing, and it is reminded; the first check sends the job back.
    const { worker } = w.acts;
    w.acts.worker = (turn, n) => (n === 1 ? undefined : worker(turn, n));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], 'look again');
    };
    await w.op({ op: 'start' });
    await w.until(() => w.flat.shelf.length === 1 && w.it.round.n === 2 && w.flat.item !== undefined, 'the first job done and the second picked');
    expect(put(w, 'worker')[0]).toBe(w.copy('work'));
    expect(told(w, 'worker').slice(0, 3)).toEqual([w.copy('work'), 'no', 'no']);
    // Each check has a conversation of its own.
    expect(told(w, 'reviewer').slice(0, 2)).toEqual([w.copy('check'), w.copy('check')]);
    // Opened, told of the result, and cleared for the next round.
    expect(told(w, 'main').slice(0, 3)).toEqual([w.copy('main'), 'no', w.copy('main')]);
    for (const role of ['main', 'worker', 'reviewer'] as const) expect(told(w, role).filter((t) => t !== 'no')).toEqual(put(w, role));
  }, LONG);

  it('is in the draft of the direction, and in a rework whose agent has to begin anew', async () => {
    const w = new World();
    await w.create({ direction: '' });
    await w.until(() => w.to('main').length === 1, 'the draft asked for');
    expect(w.to('main')[0]!.header).toContain('drafting');
    expect(told(w, 'main')).toEqual([w.copy('main')]);

    const r = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    await r.until(() => r.flat.shelf.length === 1, 'a job done');
    r.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    const before = r.to('worker').length;
    const held = gate();
    // Whatever it is at when the person takes the first one, it gets that done.
    r.acts.worker = () => (r.flat.item?.rework ? held.wait : void r.commit(r.copy('work'), { 'src/z.ts': `${r.sent.length}\n` }, 'another'));
    await r.op({ op: 'accept', items: [1] });
    await r.until(() => r.flat.item?.rework !== undefined && r.flat.turn?.sent === true, 'the worker back at it');
    const back = r.to('worker').slice(before).find((s) => s.text.includes('collides'))!;
    expect(back.text.startsWith(`${HERE}${r.copy('work')}\n\n# What to do`)).toBe(true);
    held.open();
  }, LONG);

  it('is told again to one whose conversation was cleared, above all it is told then', async () => {
    const w = new World();
    await w.create();
    willing(w, CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.op({ op: 'start' });
    await w.until(() => w.flat.phase === 'work' && w.running.size > 0, 'the worker at work');
    w.acts.worker = (_t, n) => (n > 1 ? void w.commit(w.copy('work'), { 'src/x.ts': 'x\n' }, 'x') : undefined);
    const work = w.key('worker');
    w.sessions.delete(work);
    held.open();
    await w.until(() => w.to('worker').length >= 2, 'its reminder');
    // The whole job and the reminder in one message, and the directory once, at its top.
    expect(w.to('worker')[1]!.text).toMatch(/# What to do[^]*There is no new commit/);
    expect(told(w, 'worker').slice(0, 2)).toEqual([w.copy('work'), w.copy('work')]);
  }, LONG);

  it('is said in Chinese too, outside the text of the check that was tried out', async () => {
    const w = new World();
    (w.config as { locale: string }).locale = 'zh-CN';
    await w.create();
    willing(w, CODE);
    await w.op({ op: 'start' });
    await w.until(() => w.to('reviewer').length === 1, 'the check');
    for (const [role, dir] of [['main', 'main'], ['worker', 'work'], ['reviewer', 'check']] as const) {
      expect(w.to(role)[0]!.text.split('\n')[0]).toBe(`你已经在这个目录里，不用 \`cd\`：${w.copy(dir)}`);
    }
    expect(w.to('reviewer')[0]!.text).toContain('\n\n你来验收一件改动。你没参与过它；');
  }, LONG);
});

describe('the whole of a job', () => {
  const REASON = `the button is cut off\n${'and once more '.repeat(400)}\nthe end of it`;
  /** The first job is sent back once, and waits for the person. */
  async function waiting(): Promise<World> {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      const first = w.flat.item!.checks === 1;
      await w.handIn('reviewer', ['verdict', first ? 'redo' : 'pass'], first ? REASON : 'it reads well');
    };
    const { main } = w.acts;
    w.acts.main = (turn, n) => (w.it.round.n === 1 ? main(turn, n) : void w.page('done\n'));
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase !== 'wrap', 'the job done');
    return w;
  }
  const file = (w: World, name: string): string => fs.readFileSync(path.join(w.root, 'config', 'iterate', name), 'utf8');

  it('is on record once the person took it: what was asked, each step from when to when, and why it was sent back', async () => {
    const w = await waiting();
    const since = w.flat.shelf[0]!.doneAt!;
    await w.pass(3 * 60 * 60_000);
    const taken = w.now;
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    w.boot();
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    for (const part of ['Say what the app is', 'README.md:1 only names it', 'README says what it does', 'read it as a newcomer']) expect(text).toContain(part);
    expect(text).toContain('✗ sent back:\n  the button is cut off');
    expect(text).toContain('  the end of it');
    expect(text).toMatch(/\n- Waiting for the person \(2026-01-05 \S+ – \S+, 3 h \d+ min\)\n- Merge \(/);
    const whole = w.panel.record(w.id, '1')!;
    expect(whole.steps!.map((s) => [s.what, s.bad])).toEqual([['work', undefined], ['check', 'redo'], ['work', undefined], ['check', undefined], ['merge', undefined], ['wait', undefined], ['merge', undefined]]);
    for (const s of whole.steps!) expect(s.end! - s.at!, s.what).toBeGreaterThanOrEqual(0);
    expect(whole.steps![5]).toEqual({ what: 'wait', at: since, end: taken });
  }, LONG);

  it('is in the log alone: neither in the state nor on a page of records, and the page can ask for one', async () => {
    const w = await waiting();
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    expect(file(w, `${w.id}/log.jsonl`)).toContain('the end of it');
    expect(file(w, `${w.id}.json`)).not.toMatch(/the end of it|read it as a newcomer/);
    const sent = JSON.stringify([w.panel.records(w.id), (await w.panel.detail(w.id))!.recent]);
    expect(sent).not.toMatch(/the end of it|read it as a newcomer/);
    expect(w.panel.records(w.id).records[0]).toMatchObject({ key: '1', outcome: 'landed', steps: [{ what: 'work' }, { bad: 'redo' }, {}, {}, {}, {}, {}] });
    expect(w.panel.record(w.id, '1')).toMatchObject({ key: '1', outcome: 'landed', landed: git(w.bare, 'rev-parse', 'main'), asked: { verify: 'read it as a newcomer' }, steps: [{}, { why: REASON }, {}, {}, {}, {}, {}] });
    expect([w.panel.record(w.id, '9'), w.panel.record('zzzzzz', '1')]).toEqual([undefined, undefined]);
    expect(buildIteratePanel(w.service, 'elsewhere').record(w.id, '1')).toBeUndefined();
  }, LONG);

  it('ends the merge it was called off in', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    let runs = 0;
    w.command = async (_c, signal) => {
      runs++;
      await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
      return 1;
    };
    await w.until(() => runs === 1, 'the check');
    w.now += 90_000;
    await w.op({ op: 'skip', reason: 'not this one' });
    const { steps } = w.panel.record(w.id, '1')!;
    expect(steps!.at(-1)).toMatchObject({ what: 'merge', bad: 'cut', end: w.now });
    expect(steps!.at(-1)!.end! - steps!.at(-1)!.at!).toBeGreaterThanOrEqual(90_000);
  }, LONG);

  it('is not shown to the agent doing the job, whose check goes by what is in there', async () => {
    const w = await waiting();
    // It collides once it is taken, and goes back to its worker with its record already written.
    w.push({ 'src/1.ts': 'theirs\n' }, 'theirs');
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.flat.phase === 'work' && w.flat.item?.n === 1 && w.running.size > 0, 'the worker at it again');
    const { id } = w;
    expect((await w.run('reviewer', { kind: 'iterate-records', job: '1' })).text).toContain('read it as a newcomer');
    for (const action of [{ kind: 'iterate-records' }, { kind: 'iterate-records', id }, { kind: 'iterate-records', job: '1' }, { kind: 'iterate-records', id, job: '1' }, { kind: 'iterate-records', id, all: true }] as const) {
      await expect(w.run('worker', action)).rejects.toThrow(/not shown to the agent doing the job/);
    }
    for (const action of [{ kind: 'iterate-show' }, { kind: 'iterate-show', id }, { kind: 'iterate-list' }] as const) {
      expect(JSON.stringify(await w.run('worker', action))).not.toContain('read it as a newcomer');
    }
    held.open();
  }, LONG);
});

describe('what the agents use', () => {
  /** Each says at the end of a turn what it used: so many tokens, and what its conversation has cost by then, but for the worker's. */
  function reporting(w: World): void {
    const EACH = { main: [100, 1], worker: [1000, 0], reviewer: [10, 0.5] } as const;
    const bills = new Map<string, number>();
    for (const role of ['main', 'worker', 'reviewer'] as const) {
      const act = w.acts[role];
      w.acts[role] = async (turn, n) => {
        const key = w.key(role);
        const session = `${role}${w.renewed.filter((r) => r.role === role).length}`;
        const reply = await act(turn, n);
        const [total, cost] = EACH[role];
        const opened = !bills.has(session);
        bills.set(session, (bills.get(session) ?? 0) + cost);
        w.service.used(key, { session, ...(opened ? { opened } : {}), tokens: tokens(total), ...(cost ? { sessionCost: { amount: bills.get(session)!, currency: 'USD' } } : {}), subagents: role === 'worker' && opened ? 1 : 0 });
        return reply;
      };
    }
  }
  const tokens = (n: number) => ({ total: n, input: n, cacheRead: 0, cacheWrite: 0, output: 0 });
  const onDisk = (w: World): IterateStore => new IterateStore(path.join(w.root, 'config', 'iterate'), () => w.now);

  it('is on record with each job, by role and by step, and adds up to what the iteration took', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], 'the button is cut off');
    };
    const { main } = w.acts;
    const held = gate();
    w.acts.main = (turn, n) => (w.it.round.n === 2 ? held.wait : main(turn, n));
    reporting(w);
    await w.until(() => w.it.round.n === 2 && w.flat.turn?.sent === true, 'the first job done and told of');
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    const none = ', cache read 0, cache write 0, output 0)';
    expect(text).toContain(
      [
        `Used: agents 5 · turns 5 · tokens 2,120 (input 2,120${none} · cost at least 2.0000 USD`,
        'By agent:',
        '- main agent: agents 1 · turns 1 · tokens 100 · cost 1.0000 USD',
        '- worker: agents 2 · turns 2 · tokens 2,000 · cost -',
        '- checker: agents 2 · turns 2 · tokens 20 · cost 1.0000 USD',
        'By step:',
        '- Pick: agents 1 · turns 1 · tokens 100 · cost 1.0000 USD',
        '- Work: agents 2 · turns 1 · tokens 1,000 · cost -',
        '- Check: agents 1 · turns 1 · tokens 10 · cost 0.5000 USD',
        '- Rework: no new agent · turns 1 · tokens 1,000 · cost -',
        '- Check again: agents 1 · turns 1 · tokens 10 · cost 0.5000 USD',
      ].join('\n')
    );
    // … and one turn of the main agent's, which was told how the job came out.
    const shown = (await w.run('worker', { kind: 'iterate-show', id: w.id })) as unknown as { usage: string[] };
    expect(shown.usage).toEqual([
      `Since 2026-01-05 08:00 (UTC): agents 5 · turns 6 · tokens 2,220 (input 2,220${none} · cost at least 3.0000 USD`,
      'main agent: agents 1 · turns 2 · tokens 200 · cost 2.0000 USD',
      'worker: agents 2 · turns 2 · tokens 2,000 · cost -',
      'checker: agents 2 · turns 2 · tokens 20 · cost 1.0000 USD',
      expect.stringMatching(/^not for a job .*: no new agent · turns 1 · tokens 100 · cost 1\.0000 USD$/),
    ]);
  }, LONG);

  it('goes to the page as numbers: of the iteration, and of each finished job by step, without what was said of one', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], w.flat.item!.checks === 1 ? 'the button is cut off' : 'it reads well');
    };
    reporting(w);
    await w.until(() => w.flat.shelf.length === 1, 'the first job done');
    const detail = (await w.panel.detail(w.id))!;
    expect(detail.spent).toEqual(w.it.spent);
    expect(detail.spent!.roles.worker).toMatchObject({ turns: 2, agents: 2, tokens: { total: 2000 } });
    const [item] = detail.shelf;
    expect(item!.picked).toEqual(w.flat.shelf[0]!.picked);
    expect(item!.steps!.map((s) => [s.what, s.bad, s.spent?.tokens?.total, typeof s.at])).toEqual([
      ['work', undefined, 1000, 'number'],
      ['check', 'redo', 10, 'number'],
      ['work', undefined, 1000, 'number'],
      ['check', undefined, 10, 'number'],
      ['merge', undefined, undefined, 'number'],
      ['wait', undefined, undefined, 'number'],
    ]);
    expect(JSON.stringify([item!.steps, detail.recent])).not.toMatch(/cut off|reads well/);
  }, LONG);

  it('is written down as it comes in, also from a turn that was stopped with its job, and is not counted again after a restart', async () => {
    const w = await World.started(CODE);
    reporting(w);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true && w.running.size > 0, 'the worker at work');
    expect(onDisk(w).get(w.id)!.spent!.roles).toMatchObject({ main: { turns: 1, cost: { USD: 1 } } });
    const work = w.key('worker');
    await w.op({ op: 'skip', reason: 'not this week' });
    expect(onDisk(w).records(w.id)).toMatchObject([{ key: '1', outcome: 'skipped', steps: [{ what: 'work' }] }]);
    w.service.used(work, { session: 'worker1', opened: true, tokens: tokens(700), sessionCost: { amount: 3, currency: 'USD' }, subagents: 0 });
    const spent = { turns: 1, agents: 1, tokens: tokens(700), cost: { USD: 3 } };
    expect(onDisk(w).records(w.id)).toMatchObject([{ key: '1', outcome: 'skipped', note: 'not this week', picked: { turns: 1 }, steps: [{ what: 'work', spent }] }]);
    held.open();
    await w.until(() => w.it.round.n === 2 && w.flat.phase === 'work', 'the next job');
    const { spent: before, sessions } = w.it;
    w.boot();
    expect([w.it.spent, w.it.sessions]).toEqual([before, sessions]);
    expect((await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' })).text).toContain('- Work: agents 1 · turns 1 · tokens 700 · cost 3.0000 USD');
    // The next reading of a conversation counted before the restart, after it.
    w.service.used(w.key('main'), { session: 'main2', tokens: tokens(5), sessionCost: { amount: 1.25, currency: 'USD' }, subagents: 0 });
    expect(w.it.spent!.roles.main!.cost).toEqual({ USD: before!.roles.main!.cost!.USD! + 0.25 });
    // Nobody's conversation, and one of no iteration's.
    w.service.used('web#main#elsewhere' as ConversationId, { session: 'x', tokens: tokens(9), subagents: 0 });
    expect(w.it.spent!.roles.main!.tokens!.total).toBe(before!.roles.main!.tokens!.total + 5);
  }, LONG);

  it('has all that the worker\'s conversation cost when the gateway was killed in its first turn', async () => {
    const w = await World.started(CODE);
    const { worker } = w.acts;
    const [first, second] = [gate(), gate()];
    w.acts.worker = async (turn, n) => {
      if (n === 1) return first.wait;
      await worker(turn, n);
      w.service.used(w.key('worker'), { session: 'W1', tokens: tokens(10), sessionCost: { amount: 0.2, currency: 'USD' }, subagents: 0 });
      return second.wait;
    };
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true && w.running.size > 0, 'the worker at work');
    const work = w.key('worker');
    w.cut();
    first.open();
    await Promise.all(w.running.values());
    w.boot();
    // As the next process finds it: a turn that began then, and no word of its end.
    w.service.used(work, { session: 'W1', subagents: 0, unseen: w.now });
    await w.until(() => w.flat.item?.steps?.[0]?.spent?.turns === 2, 'its second turn');
    expect((await w.run('elsewhere', { kind: 'iterate-records', id: w.id })).text).toContain('nothing yet');
    second.open();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    expect(text).toContain('- Work: agents at least 1 · turns 2 · tokens at least 10 · cost at least 0.2000 USD');
  }, LONG);
});
