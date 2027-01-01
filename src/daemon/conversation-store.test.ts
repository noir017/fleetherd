import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConversationStore,
  DEFER_MS,
  migrateLegacySessions,
  parseLegacyKey,
} from './conversation-store.js';

/**
 * The persistence layer behind the project's central rule: the agent owns its context, and this
 * gateway is only a chat client in front of it. Concretely that means a user switching agents in a
 * topic and switching back must RESUME the first agent's thread, not restart their task — so the
 * store keys agent sessions by (conversation, agent) rather than holding one id per conversation.
 *
 * Real files in a temp dir: the write-through behavior and the reload path are the point, and a
 * mocked fs would test the mock.
 */

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-store-'));
  file = path.join(dir, 'conversations.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ConversationStore: agent binding', () => {
  it('records and reads back the bound agent', () => {
    const s = new ConversationStore(file);
    expect(s.boundAgent('tg#c1#')).toBeUndefined();
    s.bind('tg#c1#', 'oc');
    expect(s.boundAgent('tg#c1#')).toBe('oc');
  });

  it('survives a reload, so a restart does not silently move the conversation to routing.default', () => {
    new ConversationStore(file).bind('tg#c1#7353', 'oc');
    expect(new ConversationStore(file).boundAgent('tg#c1#7353')).toBe('oc');
  });

  it('keeps two topics of one chat independent', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#7353', 'oc');
    s.bind('tg#c1#7364', 'cc');
    expect(s.boundAgent('tg#c1#7353')).toBe('oc');
    expect(s.boundAgent('tg#c1#7364')).toBe('cc');
  });
});

describe('ConversationStore: per-agent sessions (the agent owns its context)', () => {
  it('switching away and back resumes the first agent\'s own session', () => {
    const s = new ConversationStore(file);
    const key = 'tg#c1#7353';

    s.bind(key, 'oc');
    s.setAgentSession(key, 'oc', 'oc-sess-1'); // opencode starts a long task here

    s.bind(key, 'cc'); // user asks claude a quick question
    s.setAgentSession(key, 'cc', 'cc-sess-1');

    s.bind(key, 'oc'); // back to opencode
    // THE invariant: its original session id is still here, so the task resumes rather than
    // starting over. A single id per conversation would have been overwritten by cc.
    expect(s.agentSession(key, 'oc')).toBe('oc-sess-1');
    expect(s.agentSession(key, 'cc')).toBe('cc-sess-1');
  });

  it('never hands one agent another agent\'s session id', () => {
    const s = new ConversationStore(file);
    s.setAgentSession('tg#c1#', 'oc', 'oc-sess-1');
    // Loading opencode's ACP session into claude would either fail or resume a stranger's thread.
    expect(s.agentSession('tg#c1#', 'cc')).toBeUndefined();
  });

  it('survives a reload with every agent session intact', () => {
    const a = new ConversationStore(file);
    a.bind('tg#c1#', 'oc');
    a.setAgentSession('tg#c1#', 'oc', 'oc-1');
    a.setAgentSession('tg#c1#', 'cc', 'cc-1');

    const b = new ConversationStore(file);
    expect(b.boundAgent('tg#c1#')).toBe('oc');
    expect(b.agentSession('tg#c1#', 'oc')).toBe('oc-1');
    expect(b.agentSession('tg#c1#', 'cc')).toBe('cc-1');
  });

  it('the same conversation id in different conversations stays separate', () => {
    const s = new ConversationStore(file);
    s.setAgentSession('tg#c1#7353', 'oc', 'topic-a');
    s.setAgentSession('tg#c1#7364', 'oc', 'topic-b');
    expect(s.agentSession('tg#c1#7353', 'oc')).toBe('topic-a');
    expect(s.agentSession('tg#c1#7364', 'oc')).toBe('topic-b');
  });
});

describe('ConversationStore: clear (/new)', () => {
  it('forgets EVERY agent session for that conversation, not just the bound one', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'oc');
    s.setAgentSession('tg#c1#', 'oc', 'oc-1');
    s.setAgentSession('tg#c1#', 'cc', 'cc-1');

    s.clear('tg#c1#');

    // "Start fresh here" that let another agent's history resurface on the next /cc would be a
    // surprise, not a reset — the topic IS the conversation.
    expect(s.agentSession('tg#c1#', 'oc')).toBeUndefined();
    expect(s.agentSession('tg#c1#', 'cc')).toBeUndefined();
  });

  it('leaves other conversations untouched', () => {
    const s = new ConversationStore(file);
    s.setAgentSession('tg#c1#7353', 'oc', 'a');
    s.setAgentSession('tg#c1#7364', 'oc', 'b');
    s.clear('tg#c1#7353');
    expect(s.agentSession('tg#c1#7364', 'oc')).toBe('b');
  });
});

describe('ConversationStore: working directory (/cd)', () => {
  it('records the directory and survives a reload', () => {
    const s = new ConversationStore(file);
    expect(s.conversationCwd('tg#c1#')).toBeUndefined();
    s.setConversationCwd('tg#c1#', 'cc', '/home/u/workspace/shop-api');
    expect(new ConversationStore(file).conversationCwd('tg#c1#')).toBe('/home/u/workspace/shop-api');
  });

  it('clears the field when the choice goes back to the agent default', () => {
    const s = new ConversationStore(file);
    s.setConversationCwd('tg#c1#', 'cc', '/home/u/workspace/shop-api');
    s.setConversationCwd('tg#c1#', 'cc', undefined);
    expect(s.conversationCwd('tg#c1#')).toBeUndefined();
    // Pinned as absent, not as a literal — a later edit to agents[].cwd must still move it.
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['tg#c1#'].cwd).toBeUndefined();
  });

  it('outlives the binding it was recorded alongside: a rebind keeps the directory', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'cc');
    s.setConversationCwd('tg#c1#', 'cc', '/home/u/workspace/shop-api');
    s.bind('tg#c1#', 'oc');
    // Asking a different agent about the same project is the point of asking it.
    expect(s.conversationCwd('tg#c1#')).toBe('/home/u/workspace/shop-api');
  });

  it('clearAgentSessions drops every session id while keeping the binding and the directory', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'cc');
    s.setAgentSession('tg#c1#', 'cc', 'cc-1');
    s.setAgentSession('tg#c1#', 'oc', 'oc-1');
    s.setConversationCwd('tg#c1#', 'cc', '/home/u/workspace/shop-api');

    s.clearAgentSessions('tg#c1#');

    // Every agent's, not just the bound one's: a session is pinned to the directory it started in,
    // so a later /oc must not resume opencode's thread from the old project.
    expect(s.agentSession('tg#c1#', 'cc')).toBeUndefined();
    expect(s.agentSession('tg#c1#', 'oc')).toBeUndefined();
    expect(s.boundAgent('tg#c1#')).toBe('cc');
    expect(s.conversationCwd('tg#c1#')).toBe('/home/u/workspace/shop-api');
  });

  it('counts the generations a conversation has discarded, and survives a reload', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'cc');
    expect(s.conversationGeneration('tg#c1#')).toBe(0);
    expect(s.bumpGeneration('tg#c1#')).toBe(1);
    expect(s.bumpGeneration('tg#c1#')).toBe(2);
    // /new clears the record first; the caller reads the old number and writes the next one back.
    s.clear('tg#c1#');
    s.bind('tg#c1#', 'cc');
    s.setGeneration('tg#c1#', 'cc', 3);

    const reloaded = new ConversationStore(file);
    expect(reloaded.conversationGeneration('tg#c1#')).toBe(3);
  });

  it('drops a malformed cwd rather than the whole record', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({ 'tg#c1#': { agent: 'cc', agentSessions: { cc: 'cc-1' }, cwd: 42 } })
    );
    const s = new ConversationStore(file);
    // Losing the session id over a bad field would restart the user's task.
    expect(s.agentSession('tg#c1#', 'cc')).toBe('cc-1');
    expect(s.conversationCwd('tg#c1#')).toBeUndefined();
  });
});

describe('ConversationStore: model and effort the person chose (/model, /effort)', () => {
  it('records both for the bound agent and survives a reload, as a restart needs', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'oc');
    s.setConversationChoice('tg#c1#', 'oc', 'model', 'newapi/kimi-k3');
    s.setConversationChoice('tg#c1#', 'oc', 'effort', 'low');
    const reloaded = new ConversationStore(file);
    expect(reloaded.conversationChoice('tg#c1#', 'oc', 'model')).toBe('newapi/kimi-k3');
    expect(reloaded.conversationChoice('tg#c1#', 'oc', 'effort')).toBe('low');
  });

  it('never answers for another agent, and a rebind drops what belonged to the old one', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'oc');
    s.setConversationChoice('tg#c1#', 'oc', 'model', 'newapi/kimi-k3');
    // A value from opencode's list is not something claude could be handed.
    expect(s.conversationChoice('tg#c1#', 'cc', 'model')).toBeUndefined();
    s.bind('tg#c1#', 'cc');
    s.bind('tg#c1#', 'oc');
    expect(s.conversationChoice('tg#c1#', 'oc', 'model')).toBeUndefined();
  });

  it('writes nothing for an agent that is not the bound one', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'oc');
    s.setConversationChoice('tg#c1#', 'cc', 'model', 'opus');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['tg#c1#'].model).toBeUndefined();
  });

  it('is kept by /cd (clearAgentSessions) and forgotten by undefined', () => {
    const s = new ConversationStore(file);
    s.bind('tg#c1#', 'oc');
    s.setAgentSession('tg#c1#', 'oc', 'oc-1');
    s.setConversationChoice('tg#c1#', 'oc', 'model', 'newapi/kimi-k3');
    s.clearAgentSessions('tg#c1#');
    expect(s.conversationChoice('tg#c1#', 'oc', 'model')).toBe('newapi/kimi-k3');
    s.setConversationChoice('tg#c1#', 'oc', 'model', undefined);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['tg#c1#'].model).toBeUndefined();
  });

  it('drops a malformed value rather than the whole record', () => {
    fs.writeFileSync(file, JSON.stringify({ 'tg#c1#': { agent: 'oc', agentSessions: { oc: 'oc-1' }, model: 7, effort: '' } }));
    const s = new ConversationStore(file);
    expect(s.agentSession('tg#c1#', 'oc')).toBe('oc-1');
    expect(s.conversationChoice('tg#c1#', 'oc', 'model')).toBeUndefined();
    expect(s.conversationChoice('tg#c1#', 'oc', 'effort')).toBeUndefined();
  });
});

describe('ConversationStore: what a reconnect picks up', () => {
  it('survives a reload, and is good for the session it names alone', () => {
    const store = new ConversationStore(file);
    store.bind('web#t1', 'gt');
    store.setAgentSession('web#t1', 'gt', 's1');
    store.setPickUp('web#t1', { session: 's1', promptId: 'p2', before: 'p1' });
    const again = new ConversationStore(file);
    expect(again.pickUp('web#t1', 'gt')).toEqual({ session: 's1', promptId: 'p2', before: 'p1' });
    expect(again.pickUp('web#t1', 'cc')).toBeUndefined();
    again.setAgentSession('web#t1', 'gt', 's2');
    expect(again.pickUp('web#t1', 'gt')).toBeUndefined();
    again.setAgentSession('web#t1', 'gt', 's1');
    again.clearAgentSessions('web#t1');
    expect(again.pickUp('web#t1', 'gt')).toBeUndefined();
  });

  it('drops a malformed one rather than the whole record', () => {
    const rec = { agent: 'gt', agentSessions: { gt: 's1' } };
    fs.writeFileSync(file, JSON.stringify({ a: { ...rec, pickUp: { promptId: 'p1' } }, b: { ...rec, pickUp: { session: 's1', promptId: 7 } } }));
    const store = new ConversationStore(file);
    expect(store.pickUp('a', 'gt')).toBeUndefined();
    expect(store.pickUp('b', 'gt')).toEqual({ session: 's1' });
    expect(store.boundAgent('a')).toBe('gt');
  });
});

describe('ConversationStore: lane and last use (what `channels` lists)', () => {
  it('records where and when a turn ran, and survives a reload', () => {
    const s = new ConversationStore(file);
    s.recordLane('tg#586#8068', 'cc', 'tg', { channel: '586', thread: '8068' }, 1_000);
    s.flush(); // the lane is the one change held back (see "when a change reaches the disk")
    const again = new ConversationStore(file);
    expect(again.entries()).toEqual([
      ['tg#586#8068', expect.objectContaining({ agent: 'cc', lane: { platform: 'tg', channel: '586', thread: '8068' }, lastAt: 1_000 })],
    ]);
  });

  it('keeps the binding and session ids of a record it updates', () => {
    const s = new ConversationStore(file);
    s.bind('k', 'oc');
    s.setAgentSession('k', 'oc', 'ses_1');
    s.recordLane('k', 'oc', 'web', { channel: 'main', thread: 't' }, 2);
    expect(s.boundAgent('k')).toBe('oc');
    expect(s.agentSession('k', 'oc')).toBe('ses_1');
  });

  it('drops a malformed lane on load without losing the record around it', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({ k: { agent: 'cc', agentSessions: { cc: 's' }, lane: { platform: 'tg' }, lastAt: 'soon' } })
    );
    const s = new ConversationStore(file);
    expect(s.agentSession('k', 'cc')).toBe('s');
    const [, rec] = s.entries()[0]!;
    expect(rec.lane).toBeUndefined();
    expect(rec.lastAt).toBeUndefined();
  });
});

describe('ConversationStore: when a change reaches the disk', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const onDisk = (): Record<string, { lane?: unknown; inFlight?: number }> =>
    fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { lane?: unknown; inFlight?: number }>) : {};

  it('a turn costs two writes, not three: its lane rides on its in-flight mark', () => {
    vi.useFakeTimers();
    const s = new ConversationStore(file);
    s.bind('k', 'cc');
    const writes = vi.spyOn(fs, 'writeFileSync');

    s.recordLane('k', 'cc', 'web', { channel: 'main', thread: 't' }, 1);
    expect(writes).toHaveBeenCalledTimes(0);
    s.setInFlight('k', 1);
    expect(writes).toHaveBeenCalledTimes(1);
    // The lane went with it, so nothing is left for the timer.
    expect(onDisk()['k']).toMatchObject({ lane: { platform: 'web', channel: 'main', thread: 't' }, inFlight: 1 });
    s.setInFlight('k', undefined);
    vi.advanceTimersByTime(DEFER_MS * 2);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it('a lane with no company is written alone after DEFER_MS', () => {
    vi.useFakeTimers();
    const s = new ConversationStore(file);
    s.bind('k', 'cc');
    s.recordLane('k', 'cc', 'tg', { channel: '586' }, 1);
    expect(onDisk()['k']?.lane).toBeUndefined();
    vi.advanceTimersByTime(DEFER_MS);
    expect(onDisk()['k']?.lane).toEqual({ platform: 'tg', channel: '586' });
  });

  it('the in-flight mark is on disk before setInFlight returns, in both directions', () => {
    vi.useFakeTimers(); // no timer may be what puts it there
    const s = new ConversationStore(file);
    s.bind('k', 'cc');
    s.setInFlight('k', 5);
    // What a crash right now would leave for the next start's recoverInterrupted.
    expect(new ConversationStore(file).entries()[0]?.[1].inFlight).toBe(5);
    s.setInFlight('k', undefined);
    expect(new ConversationStore(file).entries()[0]?.[1].inFlight).toBeUndefined();
  });

  it('a write that dies halfway leaves the previous file whole', () => {
    const s = new ConversationStore(file);
    s.bind('k', 'cc');
    s.setAgentSession('k', 'cc', 'ses-1');
    const real = fs.writeFileSync;
    // A kill or a full disk part-way through: half the bytes, then nothing.
    vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, opts) => {
      real(target, String(data).slice(0, 20), opts);
      throw new Error('ENOSPC: no space left on device');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    s.bind('k', 'oc');
    vi.restoreAllMocks();

    // In place, this would have been a truncated file the next start reads as empty — every binding
    // and session id gone. Atomically, the last good version is still there.
    const reloaded = new ConversationStore(file);
    expect(reloaded.boundAgent('k')).toBe('cc');
    expect(reloaded.agentSession('k', 'cc')).toBe('ses-1');
    expect(fs.readdirSync(dir)).toEqual(['conversations.json']); // no temp file left behind
  });

  it('a held change is written when the process exits', () => {
    // process.exit runs no timers, and it is how the daemon leaves after stop(). A child process,
    // because emitting 'exit' here would run every other exit listener in the test worker.
    const store = new URL('./conversation-store.ts', import.meta.url).pathname;
    const script = [
      `const { ConversationStore } = await import(${JSON.stringify(store)});`,
      `new ConversationStore(${JSON.stringify(file)}).recordLane('k', 'cc', 'tg', { channel: '1' }, 7);`,
      'process.exit(0);',
    ].join('\n');
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: 'pipe' });
    expect(onDisk()['k']).toMatchObject({ lane: { platform: 'tg', channel: '1' } });
  });

  it('is written owner-only', () => {
    new ConversationStore(file).bind('k', 'cc');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('ConversationStore: durability', () => {  it('a missing file starts empty rather than throwing', () => {
    expect(() => new ConversationStore(path.join(dir, 'nope', 'x.json'))).not.toThrow();
  });

  it('a corrupt file degrades to empty (bindings lost, agent histories untouched)', () => {
    fs.writeFileSync(file, '{ not json');
    const s = new ConversationStore(file);
    expect(s.boundAgent('tg#c1#')).toBeUndefined();
    // Still usable afterwards.
    s.bind('tg#c1#', 'oc');
    expect(new ConversationStore(file).boundAgent('tg#c1#')).toBe('oc');
  });

  it('drops malformed entries instead of trusting them', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        good: { agent: 'oc', agentSessions: { oc: 's1' } },
        noAgent: { agentSessions: { oc: 's2' } },
        notAnObject: 'oc',
        badSessionValue: { agent: 'cc', agentSessions: { cc: 42 } },
      })
    );
    const s = new ConversationStore(file);
    expect(s.agentSession('good', 'oc')).toBe('s1');
    expect(s.boundAgent('noAgent')).toBeUndefined();
    expect(s.boundAgent('notAnObject')).toBeUndefined();
    expect(s.boundAgent('badSessionValue')).toBe('cc'); // the record survives…
    expect(s.agentSession('badSessionValue', 'cc')).toBeUndefined(); // …minus the bad value
  });
});

describe('ConversationStore: a file that cannot be read', () => {
  const root = process.getuid?.() === 0; // root reads and writes past any mode
  const TITLE = 'a-name-someone-typed';
  const two = (): Record<string, unknown> => ({
    'web#main#a': { agent: 'cc', agentSessions: { cc: 'ses-a' }, title: TITLE },
    'web#main#b': { agent: 'oc', agentSessions: { oc: 'ses-b' }, cwd: '/srv/app' },
  });
  const text = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
  const kept = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('conversations.json.damaged-'));
  const mode = (name: string): number => fs.statSync(path.join(dir, name)).mode & 0o777;

  let said: string[];
  beforeEach(() => {
    said = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void said.push(args.map(String).join(' ')));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.chmodSync(dir, 0o700);
  });

  const unreadable: Array<[string, string, RegExp]> = [
    ['cut short', text(two()).slice(0, -40), /not valid JSON/],
    ['empty', '', /empty/],
    ['not JSON, starting with what somebody wrote', `${TITLE} {}`, /not valid JSON/],
    ['null', 'null', /not a JSON object/],
    ['a list', text([two()]), /not a JSON object/],
  ];
  it.each(unreadable)('is kept whole beside a fresh start: %s', (_name, bytes, why) => {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    const s = new ConversationStore(file);
    expect(s.entries()).toEqual([]);

    const [copy, ...more] = kept();
    expect(more).toEqual([]);
    expect(copy).toMatch(/^conversations\.json\.damaged-\d{4}-\d\d-\d\dT[\d-]+Z$/);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`${file} `);
    expect(said[0]).toContain(path.join(dir, copy!));
    expect(said[0]).toMatch(why);
    expect(said[0]).not.toContain(TITLE.slice(0, 6)); // V8's own message quotes the text it stopped at

    // Neither a start with nothing said in between nor any number of turns touches it or adds another.
    new ConversationStore(file);
    for (const id of ['1', '2', '3']) {
      const next = new ConversationStore(file);
      next.setAgentSession('web#main#c', 'cc', `ses-${id}`);
      next.setInFlight('web#main#c', 1);
    }
    expect(new ConversationStore(file).agentSession('web#main#c', 'cc')).toBe('ses-3');
    expect(kept()).toEqual([copy]);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(bytes);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(said).toHaveLength(1);
  });

  it.skipIf(root)('is kept whole when it is only out of reach, and still is not readable by others', () => {
    fs.writeFileSync(file, text(two()));
    fs.chmodSync(file, 0o000);
    new ConversationStore(file).bind('web#main#a', 'oc');
    const [copy] = kept();
    expect(mode(copy!)).toBe(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/EACCES/);
    fs.chmodSync(path.join(dir, copy!), 0o600);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(text(two()));
  });

  it('loses only the records that are bad, and the good ones are on disk before anything is said', () => {
    const bytes = text({ ...two(), 'web#main#c': { agentSessions: { cc: 'ses-c' }, title: TITLE }, 'web#main#d': TITLE });
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    for (let start = 0; start < 3; start++) {
      const s = new ConversationStore(file);
      expect(s.entries().map(([key]) => key)).toEqual(['web#main#a', 'web#main#b']);
      expect(s.agentSession('web#main#a', 'cc')).toBe('ses-a');
      expect(s.conversationCwd('web#main#b')).toBe('/srv/app');
    }
    const [copy, ...more] = kept();
    expect(more).toEqual([]);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe(bytes);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('2 of its 4 records');
    expect(said[0]).not.toContain(TITLE);
    expect(said[0]).not.toContain('web#main');
  });

  it('resumes everything once the copy is repaired and put back', () => {
    fs.writeFileSync(file, text(two()).slice(0, -40));
    new ConversationStore(file).setAgentSession('web#main#a', 'cc', 'ses-new');
    const [copy] = kept();
    fs.writeFileSync(path.join(dir, copy!), text(two()));
    fs.renameSync(path.join(dir, copy!), file);
    const s = new ConversationStore(file);
    expect(s.agentSession('web#main#a', 'cc')).toBe('ses-a');
    expect(s.agentSession('web#main#b', 'oc')).toBe('ses-b');
    expect(fs.readdirSync(dir)).toEqual(['conversations.json']);
  });

  it('is kept owner-only, whatever its mode was', () => {
    fs.writeFileSync(file, '{');
    fs.chmodSync(file, 0o664);
    new ConversationStore(file);
    expect(mode(kept()[0]!)).toBe(0o600);
  });

  it('is kept owner-only when it is another user\'s, whose mode is not ours to change', () => {
    fs.writeFileSync(file, '{ "cut');
    fs.chmodSync(file, 0o644);
    vi.spyOn(fs, 'chmodSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' });
    });
    new ConversationStore(file);
    const [copy, ...more] = kept();
    expect(more).toEqual([]);
    expect(mode(copy!)).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, copy!), 'utf8')).toBe('{ "cut');
  });

  it.skipIf(root)('is left alone where it cannot be moved, until it can be', () => {
    fs.writeFileSync(file, '{ "cut', { mode: 0o600 });
    fs.chmodSync(dir, 0o500);
    const s = new ConversationStore(file);
    expect(said.join('\n')).toMatch(/could not read .*conversations\.json \(.*not valid JSON.*\).*left as it is/);
    s.setAgentSession('web#main#c', 'cc', 'ses-c');
    expect(s.agentSession('web#main#c', 'cc')).toBe('ses-c');
    expect(fs.readdirSync(dir)).toEqual(['conversations.json']);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "cut');

    fs.chmodSync(dir, 0o700);
    s.bind('web#main#d', 'oc');
    expect(fs.readFileSync(path.join(dir, kept()[0]!), 'utf8')).toBe('{ "cut');
    expect(new ConversationStore(file).agentSession('web#main#c', 'cc')).toBe('ses-c');
  });

  it('is never written over when only the move fails, and no longer waited for once somebody took it away', () => {
    fs.writeFileSync(file, '{ "cut', { mode: 0o600 });
    const real = fs.renameSync;
    // What a file mounted on its own into a container answers.
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === file) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      real(from, to);
    });
    const s = new ConversationStore(file);
    s.setAgentSession('web#main#c', 'cc', 'ses-c');
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "cut');
    expect(fs.readdirSync(dir)).toEqual(['conversations.json']);

    rename.mockRestore();
    fs.rmSync(file);
    s.bind('web#main#d', 'oc');
    expect(new ConversationStore(file).agentSession('web#main#c', 'cc')).toBe('ses-c');
    expect(kept()).toEqual([]);
  });

  it('is not what a first start or a good file is: nothing said, nothing written, nothing beside it', () => {
    new ConversationStore(file);
    expect(fs.readdirSync(dir)).toEqual([]);
    for (const good of [text(two()), '{}']) {
      fs.writeFileSync(file, good);
      const writes = vi.spyOn(fs, 'writeFileSync');
      const renames = vi.spyOn(fs, 'renameSync');
      new ConversationStore(file);
      expect(writes).not.toHaveBeenCalled();
      expect(renames).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(good);
      writes.mockRestore();
      renames.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual(['conversations.json']);
    expect(said).toEqual([]);
  });
});

describe('parseLegacyKey', () => {
  it('splits the old <agent>:<platform>:<marker>:<rest> shape', () => {
    expect(parseLegacyKey('cc:telegram:c:5865716608')).toEqual({
      agentId: 'cc',
      platform: 'telegram',
      marker: 'c',
      rest: '5865716608',
    });
  });

  it('keeps a composite Telegram tail whole (the retired <chat>:<topic> form)', () => {
    expect(parseLegacyKey('oc:telegram:c:5865716608:7353')?.rest).toBe('5865716608:7353');
  });

  it('recognizes the shared key', () => {
    expect(parseLegacyKey('cc:shared')).toMatchObject({ agentId: 'cc', marker: 'shared' });
  });

  it('returns null for anything that is not a legacy key', () => {
    expect(parseLegacyKey('tg#c1#7353')).toBeNull(); // a NEW key must never be reinterpreted
    expect(parseLegacyKey('nonsense')).toBeNull();
    expect(parseLegacyKey('cc:telegram:x:1')).toBeNull(); // unknown scope marker
  });
});

describe('migrateLegacySessions', () => {
  /** Rebuild a new-style key the way start.ts does, under per_thread scope. */
  const keyFor = ({ platform, marker, rest }: { platform: string; marker: string; rest: string }) => {
    if (marker === 'shared') return 'shared';
    if (marker === 'u') return `${platform}#u#${rest}`;
    const sep = rest.indexOf(':');
    const channel = sep < 0 ? rest : rest.slice(0, sep);
    const thread = sep < 0 ? '' : rest.slice(sep + 1);
    return `${platform}#${channel}#${thread}`;
  };

  it('carries agent bindings and sessions over, splitting a composite Telegram tail', () => {
    const legacy = path.join(dir, 'sessions.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        'oc:telegram:c:5865716608:7353': 'oc-acp-1',
        'cc:discord:c:112233': 'cc-acp-1',
      })
    );
    const store = new ConversationStore(file);
    const n = migrateLegacySessions(legacy, store, keyFor);

    expect(n).toBe(2);
    // The topic became a real lane rather than part of the channel id.
    expect(store.boundAgent('telegram#5865716608#7353')).toBe('oc');
    expect(store.agentSession('telegram#5865716608#7353', 'oc')).toBe('oc-acp-1');
    expect(store.agentSession('discord#112233#', 'cc')).toBe('cc-acp-1');
  });

  it('merges two agents that answered in the same place into one conversation', () => {
    const legacy = path.join(dir, 'sessions.json');
    // The old scheme's defining artifact: one channel, two keys, two conversations.
    fs.writeFileSync(
      legacy,
      JSON.stringify({ 'oc:telegram:c:c1': 'oc-1', 'cc:telegram:c:c1': 'cc-1' })
    );
    const store = new ConversationStore(file);
    migrateLegacySessions(legacy, store, keyFor);

    // Now one conversation holding both agents' histories — neither task is lost.
    expect(store.agentSession('telegram#c1#', 'oc')).toBe('oc-1');
    expect(store.agentSession('telegram#c1#', 'cc')).toBe('cc-1');
  });

  it('is a no-op when there is no legacy file (the normal case)', () => {
    const store = new ConversationStore(file);
    expect(migrateLegacySessions(path.join(dir, 'absent.json'), store, keyFor)).toBe(0);
  });

  it('skips unparseable entries rather than aborting the whole migration', () => {
    const legacy = path.join(dir, 'sessions.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({ garbage: 'x', 'cc:discord:c:c9': 'cc-9', 'oc:discord:c:c8': 42 })
    );
    const store = new ConversationStore(file);
    expect(migrateLegacySessions(legacy, store, keyFor)).toBe(1);
    expect(store.agentSession('discord#c9#', 'cc')).toBe('cc-9');
  });
});

describe('ConversationStore: once', () => {
  it('writes what was changed inside in one piece, nested or not, and also when it throws', () => {
    const s = new ConversationStore(file);
    const seen: string[] = [];
    const disk = (s as unknown as { disk: { write(text: string): void } }).disk;
    const write = disk.write.bind(disk);
    disk.write = (text) => {
      seen.push(text);
      write(text);
    };
    s.once(() => {
      s.bind('k', 'cc');
      s.once(() => s.setConversationCwd('k', 'cc', '/work/tree'));
      expect(seen).toEqual([]);
    });
    expect(seen).toHaveLength(1);
    expect(new ConversationStore(file).conversationCwd('k')).toBe('/work/tree');
    expect(() => s.once(() => {
      s.bind('other', 'cc');
      throw new Error('no');
    })).toThrow('no');
    expect(new ConversationStore(file).boundAgent('other')).toBe('cc');
    s.once(() => {});
    expect(seen).toHaveLength(2);
  });
});
