import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { IterateSettingsFields } from '../../core/iterate-request.js';
import { loadAssets } from './assets.js';
import { WebAuth } from './auth.js';
import { fakeIteratePanel, sampleEntry, sampleItem, sampleIteration, type FakeIteratePanel } from './iterate.test-helpers.js';
import { parseRange } from './iterate-routes.js';
import { IterateEditRequestSchema } from './protocol.js';
import { WebRoom, type TopicNotice, type WebuiInstance } from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { TerminalSessions } from './terminal-sessions.js';
import { TopicStore } from './topics.js';

let dir = '';
const running: WebServer[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-iterate-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(running.splice(0).map((s) => s.stop()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function roomRig(locale: 'en' | 'zh-CN' = 'en') {
  const instance: WebuiInstance = { ...WebuiConfigSchema.parse({ type: 'webui', token: 'open-sesame', decide: ['go'] }), id: 'webui', host: '127.0.0.1' };
  const store = new TopicStore(path.join(dir, 'topics.json'));
  const room = new WebRoom(instance, store);
  const panel = fakeIteratePanel({ evidenceDir: path.join(dir, 'evidence') });
  const plain = store.current().id;
  // The page's language comes with what is sent from it.
  room.submit({ topic: plain, text: 'hi', nonce: 'n1' }, locale);
  const main = room.createTopic('Iteration · sample-app').id;
  const worker = room.createTopic('Work', main).id;
  room.useIteratePanel(panel);
  panel.put(sampleIteration({ row: { topics: { main, worker } } }));
  const sent: TopicNotice[] = [];
  room.useNotifier((n) => sent.push(n));
  return { instance, store, room, panel, plain, main, worker, sent, row: (id: string) => room.topicList().find((t) => t.id === id) };
}

async function serve(withPanel = true) {
  const rig = roomRig();
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(p));
    });
  });
  const instance = { ...rig.instance, port };
  const room = withPanel ? rig.room : new WebRoom(instance, rig.store);
  const server = createWebServer(
    room,
    new WebAuth({ token: instance.token }),
    instance,
    { enabled: false, socket: '/nonexistent.sock', sessions: new TerminalSessions(undefined) },
    undefined,
    undefined,
    loadAssets(path.join(dir, 'no-assets'))
  );
  await server.start();
  running.push(server);
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'open-sesame' }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  return {
    ...rig,
    base,
    get: (p: string, headers: Record<string, string> = {}) => fetch(`${base}${p}`, { headers: { cookie, ...headers } }),
    post: (p: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) }),
  };
}

const ROUTES = {
  get: ['/api/iterate', '/api/iterate/form', '/api/iterate/one?id=abc123', '/api/iterate/records?id=abc123', '/api/iterate/record?id=abc123&key=1', '/api/iterate/subagents?id=abc123', '/api/iterate/entry?id=abc123&n=1', '/api/iterate/evidence?id=abc123&file=1/1/a.png'],
  post: ['/api/iterate/new', '/api/iterate/edit', '/api/iterate/page', '/api/iterate/op'],
};

/** Puts files where the panel says its evidence is, on a job of their own. */
function proof(panel: FakeIteratePanel, files: Record<string, string | Buffer>): void {
  fs.mkdirSync(path.join(dir, 'evidence', '7', '1'), { recursive: true });
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'evidence', '7', '1', name), bytes);
  panel.change('abc123', (d) => {
    d.shelf = [sampleItem(7, { files: Object.entries(files).map(([name, b]) => ({ file: `7/1/${name}`, name, size: b.length })) })];
  });
}

describe('the iteration routes', () => {
  it('answer nobody without a session, and no post from another origin', async () => {
    const { base, post, panel } = await serve();
    for (const p of ROUTES.get) expect((await fetch(`${base}${p}`)).status, p).toBe(401);
    for (const p of ROUTES.post) {
      const body = JSON.stringify({ id: 'abc123', op: 'start' });
      expect((await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, p).toBe(401);
      expect((await post(p, { id: 'abc123', op: 'start' }, { origin: 'https://elsewhere.example' })).status, p).toBe(403);
    }
    expect(panel.calls).toEqual([]);
  });

  it('say so when the daemon offered no iterations', async () => {
    const { get, post } = await serve(false);
    expect(await (await get('/api/iterate')).json()).toEqual({ enabled: false, rows: [], problems: [] });
    for (const p of ROUTES.get.slice(1)) expect((await get(p)).status, p).toBe(404);
    expect((await post('/api/iterate/op', { id: 'abc123', op: 'start' })).status).toBe(404);
  });

  it('hand on what the panel says', async () => {
    const { get, panel } = await serve();
    panel.problems = ['bad.json could not be read'];
    panel.older.set('abc123', Array.from({ length: 31 }, (_, i) => ({ key: String(31 - i), at: 1, outcome: 'landed' as const, title: 't' })));
    const list = await (await get('/api/iterate')).json();
    expect(list).toMatchObject({ enabled: true, problems: ['bad.json could not be read'], rows: [{ id: 'abc123', phase: 'choose' }] });
    expect(await (await get('/api/iterate/form')).json()).toMatchObject({ ok: true, form: { agents: [{ id: 'alpha' }, { id: 'beta' }] } });
    expect(await (await get('/api/iterate/one?id=abc123')).json()).toMatchObject({ ok: true, detail: { direction: { version: 1 } } });
    expect((await get('/api/iterate/one?id=zzzzzz')).status).toBe(404);
    expect((await get('/api/iterate/one?id=../../x')).status).toBe(400);
    const page = await (await get('/api/iterate/records?id=abc123')).json();
    expect([page.records.length, page.more]).toEqual([30, true]);
    expect(await (await get('/api/iterate/records?id=abc123&before=2')).json()).toMatchObject({ records: [{ key: '1' }], more: false });
    expect((await get('/api/iterate/records?id=abc123&before=nope')).status).toBe(400);
  });

  it('hand on finished sub-agents with pagination and input validation', async () => {
    const { get, panel } = await serve();
    panel.finishedSubagents.set('abc123', [
      { id: 't3', role: 'reviewer', job: 12, title: 'Third', outcome: 'landed', finishedAt: 3_000 },
      { id: 't2', role: 'worker', job: 12, title: 'Third', outcome: 'landed', finishedAt: 2_000 },
      { id: 't1', role: 'pick', round: 1, title: '#12', outcome: 'picked', finishedAt: 1_000 },
    ]);
    const p1 = await (await get('/api/iterate/subagents?id=abc123&limit=2')).json();
    expect(p1).toEqual({
      ok: true,
      items: [
        { id: 't3', role: 'reviewer', job: 12, title: 'Third', outcome: 'landed', finishedAt: 3_000 },
        { id: 't2', role: 'worker', job: 12, title: 'Third', outcome: 'landed', finishedAt: 2_000 },
      ],
      total: 3,
      hasMore: true,
      nextCursor: '2000:t2',
    });
    const p2 = await (await get(`/api/iterate/subagents?id=abc123&before=${encodeURIComponent(p1.nextCursor)}&limit=2`)).json();
    expect(p2).toEqual({
      ok: true,
      items: [{ id: 't1', role: 'pick', round: 1, title: '#12', outcome: 'picked', finishedAt: 1_000 }],
      total: 3,
      hasMore: false,
    });
    for (const [query, status] of [
      ['id=zzzzzz', 404],
      ['id=../../x', 400],
      ['id=abc123&limit=0', 400],
      ['id=abc123&limit=200', 400],
      ['id=abc123&limit=abc', 400],
      ['id=abc123&before=bad-cursor', 400],
    ] as const) {
      expect((await get(`/api/iterate/subagents?${query}`)).status, query).toBe(status);
    }
  });

  it('hand on one record whole, by its key', async () => {
    const { get, panel } = await serve();
    const record = { key: '12', at: 1, outcome: 'landed' as const, title: 't', asked: { what: 'w', evidence: 'e', done: 'd', verify: 'v' }, steps: [{ what: 'check' as const, at: 1, end: 2, bad: 'redo' as const, why: 'cut off' }] };
    panel.older.set('abc123', [record, { key: 'r3', at: 1, outcome: 'none', title: 'n' }]);
    expect(await (await get('/api/iterate/record?id=abc123&key=12')).json()).toEqual({ ok: true, record });
    expect(await (await get('/api/iterate/record?id=abc123&key=r3')).json()).toMatchObject({ record: { key: 'r3' } });
    for (const [query, status] of [['id=abc123&key=13', 404], ['id=zzzzzz&key=12', 404], ['id=abc123&key=../x', 400], ['id=abc123', 400], ['id=../../x&key=12', 400]] as const) {
      expect((await get(`/api/iterate/record?${query}`)).status, query).toBe(status);
    }
  });

  it('hand on only the records that mention what is searched for', async () => {
    const { get, panel } = await serve();
    const asked = vi.spyOn(panel, 'records');
    panel.older.set('abc123', [
      { key: '3', at: 1, outcome: 'landed', title: 'Faster export' },
      { key: '2', at: 1, outcome: 'rejected', title: 'Shorter start', note: 'The EXPORT broke.' },
      { key: '1', at: 1, outcome: 'landed', title: 'Clearer error' },
    ]);
    const keys = async (query: string): Promise<string[]> => (await (await get(`/api/iterate/records?id=abc123${query}`)).json()).records.map((r: { key: string }) => r.key);
    expect(await keys('&q=%20Export')).toEqual(['3', '2']);
    expect(await keys('&q=export&before=3')).toEqual(['2']);
    expect(await keys('&q=%20')).toEqual(['3', '2', '1']);
    expect(asked.mock.calls.map(([, before, q]) => [before, q])).toEqual([[undefined, 'Export'], ['3', 'export'], [undefined, undefined]]);
    expect((await get(`/api/iterate/records?id=abc123&q=${'x'.repeat(201)}`)).status).toBe(400);
  });

  it('hand on one thing on the list whole, by its number', async () => {
    const { get, panel } = await serve();
    panel.change('abc123', (d) => void d.entries.push(sampleEntry(12, { title: 'Faster export' })));
    panel.whole.set('abc123/12', { words: 'the export takes a minute' });
    expect(await (await get('/api/iterate/entry?id=abc123&n=12')).json()).toMatchObject({ ok: true, entry: { n: 12, state: 'queued', words: 'the export takes a minute' } });
    for (const [query, status] of [['id=abc123&n=13', 404], ['id=zzzzzz&n=12', 404], ['id=abc123&n=r3', 400], ['id=abc123', 400], ['id=../../x&n=12', 400]] as const) {
      expect((await get(`/api/iterate/entry?${query}`)).status, query).toBe(status);
    }
  });

  it('add to the list, sort it and cross off it, and answer 409 for what is not there any more', async () => {
    const { post, panel } = await serve();
    panel.change('abc123', (d) => void d.entries.push(sampleEntry(12), sampleEntry(13)));
    const op = async (body: object) => post('/api/iterate/op', { id: 'abc123', ...body });
    const left = (): number[] => panel.all.get('abc123')!.entries.map((e) => e.n);
    expect((await op({ op: 'move', item: 13, before: 12 })).status).toBe(200);
    expect(left()).toEqual([13, 12]);
    expect((await op({ op: 'move', item: 13, before: null })).status).toBe(200);
    expect((await op({ op: 'cross', item: 12, reason: 'Not worth it.' })).status).toBe(200);
    expect((await op({ op: 'add', text: 'Dark mode' })).status).toBe(200);
    expect(panel.all.get('abc123')!.entries.map((e) => [e.n, e.source, e.state])).toEqual([[14, 'person', 'rough'], [13, 'main', 'queued']]);
    for (const body of [{ op: 'move', item: 13, before: 12 }, { op: 'cross', item: 12 }, { op: 'accept', items: [12] }]) {
      const gone = await op(body);
      expect([gone.status, (await gone.json()).conflict], JSON.stringify(body)).toEqual([409, true]);
    }
    expect(left()).toEqual([14, 13]);
  });

  it('take hours, and `null` for none', async () => {
    const { panel, post } = await serve();
    panel.put(sampleIteration());
    for (const hours of [{ from: '09:00', to: '18:00' }, null]) expect((await post('/api/iterate/edit', { id: 'abc123', settings: { hours } })).status).toBe(200);
    expect(panel.calls).toEqual(['edit abc123 {"settings":{"hours":{"from":"09:00","to":"18:00"}}}', 'edit abc123 {"settings":{"hours":null}}']);
  });

  it('take a time with a job, and a routine under an id that is not the iteration’s', async () => {
    const { panel, post } = await serve();
    panel.put(sampleIteration({ entries: [sampleEntry(4)] }));
    const op = async (body: object): Promise<Response> => post('/api/iterate/op', { id: 'abc123', ...body });
    const calls = (): unknown[] => panel.calls.map((c) => JSON.parse(c.split(' ').slice(2).join(' ')));
    const said = { cron: '0 9 * * 1', what: 'Weed the README', verify: 'read it' };
    expect((await op({ op: 'add', text: 'the footer', at: 5_000 })).status).toBe(200);
    expect((await op({ op: 'when', item: 4, at: null })).status).toBe(200);
    expect(await (await op({ op: 'routine', ...said, touches: ['docs/'] })).json()).toMatchObject({ ok: true, detail: { routines: [said] } });
    const { id } = panel.all.get('abc123')!.routines[0]!;
    expect((await op({ op: 'routine', routine: id, ...said, off: true })).status).toBe(200);
    expect((await op({ op: 'routineDrop', routine: id })).status).toBe(200);
    expect((await op({ op: 'routineDrop', routine: id })).status).toBe(409);
    expect(calls()).toEqual([
      { op: 'add', text: 'the footer', at: 5_000 },
      { op: 'when', item: 4, at: null },
      { op: 'routine', ...said, touches: ['docs/'] },
      { op: 'routine', id, ...said, off: true },
      { op: 'routineDrop', id },
      { op: 'routineDrop', id },
    ]);
  });

  it('carry out what a person asks, with the refusal and the conflict as their own answers', async () => {
    const { post, panel } = await serve();
    const made = await post('/api/iterate/new', { dir: '/home/me/projects/other', roles: { worker: { follow: false, agent: 'beta', effort: 'high' } } });
    expect(await made.json()).toMatchObject({ ok: true, detail: { row: { name: 'other', status: 'draft' } } });
    const refused = await post('/api/iterate/new', { dir: '/home/me/not-a-repo' });
    expect([refused.status, await refused.json()]).toEqual([400, { ok: false, error: '/home/me/not-a-repo is not in a git repository' }]);
    expect((await post('/api/iterate/edit', { id: 'abc123', settings: { quotaFloor: 20 } })).status).toBe(200);
    expect(await (await post('/api/iterate/op', { id: 'abc123', op: 'pause' })).json()).toMatchObject({ detail: { row: { status: 'paused' } } });
    const stale = await post('/api/iterate/op', { id: 'abc123', op: 'direction', text: 'x', version: 9 });
    expect([stale.status, (await stale.json()).conflict]).toEqual([409, true]);
    const page = await post('/api/iterate/page', { id: 'abc123', text: 'mine', expect: { sha256: 'f'.repeat(64) } });
    expect([page.status, (await page.json()).conflict]).toEqual([409, true]);
    expect(await (await post('/api/iterate/op', { id: 'abc123', op: 'delete', waiting: [] })).json()).toEqual({ ok: true, deleted: true });
    expect(panel.all.has('abc123')).toBe(false);
  });

  it.each([
    ['an unknown key', '/api/iterate/op', { id: 'abc123', op: 'start', force: true }],
    ['an unknown operation', '/api/iterate/op', { id: 'abc123', op: 'merge' }],
    ['a refusal without its reason', '/api/iterate/op', { id: 'abc123', op: 'refuse', item: 1, reason: ' ' }],
    ['nothing to accept', '/api/iterate/op', { id: 'abc123', op: 'accept', items: [] }],
    ['a direction over its page', '/api/iterate/op', { id: 'abc123', op: 'direction', text: 'x'.repeat(8001), version: 1 }],
    ['a delete that lists nothing', '/api/iterate/op', { id: 'abc123', op: 'delete' }],
    ['a time that is none', '/api/iterate/edit', { id: 'abc123', settings: { cardAt: '24:00' } }],
    ['a path out of the project', '/api/iterate/edit', { id: 'abc123', settings: { merge: 'paths', paths: ['src', '../other'] } }],
    ['a pattern for a path', '/api/iterate/edit', { id: 'abc123', settings: { paths: ['src/*.ts'] } }],
    ['a way out of the project to keep to', '/api/iterate/edit', { id: 'abc123', settings: { only: ['src', '../other'] } }],
    ['a pattern to keep to', '/api/iterate/edit', { id: 'abc123', settings: { only: ['src/*'] } }],
    ['a rule for merging that is none', '/api/iterate/edit', { id: 'abc123', settings: { merge: 'any' } }],
    ['a floor over 90', '/api/iterate/edit', { id: 'abc123', settings: { quotaFloor: 91 } }],
    ['a role that half follows', '/api/iterate/new', { dir: '/x', roles: { main: { follow: true, model: 'm' } } }],
    ['a page with no version to check', '/api/iterate/page', { id: 'abc123', text: 'x' }],
    ['more judgements than there is room for', '/api/iterate/page', { id: 'abc123', text: 'x'.repeat(1501), expect: {} }],
    ['nothing to add', '/api/iterate/op', { id: 'abc123', op: 'add', text: ' ' }],
    ['more to add than a sentence or many', '/api/iterate/op', { id: 'abc123', op: 'add', text: 'x'.repeat(4001) }],
    ['a move to nowhere', '/api/iterate/op', { id: 'abc123', op: 'move', item: 1 }],
    ['a time for a job that is none', '/api/iterate/op', { id: 'abc123', op: 'when', item: 1, at: 'soon' }],
    ['a routine nobody can check', '/api/iterate/op', { id: 'abc123', op: 'routine', cron: '0 9 * * *', what: 'x', verify: ' ' }],
    ['a routine that touches what is not in the project', '/api/iterate/op', { id: 'abc123', op: 'routine', cron: '0 9 * * *', what: 'x', verify: 'y', touches: ['../other'] }],
    ['a routine that says when it last ran', '/api/iterate/op', { id: 'abc123', op: 'routine', cron: '0 9 * * *', what: 'x', verify: 'y', last: { planned: 1 } }],
    ['a limit of none a day', '/api/iterate/edit', { id: 'abc123', settings: { look: { when: 'always', perDay: 0 } } }],
    ['times to look at without one', '/api/iterate/edit', { id: 'abc123', settings: { look: { when: 'cron' } } }],
    ['hours of no clock', '/api/iterate/edit', { id: 'abc123', settings: { hours: { from: '9', to: '24:00' } } }],
    ['a day the week has not', '/api/iterate/edit', { id: 'abc123', settings: { hours: { from: '09:00', to: '18:00', days: [7] } } }],
    ['a whole order', '/api/iterate/op', { id: 'abc123', op: 'move', item: 1, before: 2, order: [1, 2] }],
    ['a rule longer than its box', '/api/iterate/edit', { id: 'abc123', settings: { rules: { work: 'x'.repeat(4001) } } }],
    ['a command longer than its box', '/api/iterate/edit', { id: 'abc123', settings: { after: 'x'.repeat(4001) } }],
    ['a command to run again that comes with one', '/api/iterate/op', { id: 'abc123', op: 'after', command: 'rm -rf /' }],
    ['a rule for nobody', '/api/iterate/edit', { id: 'abc123', settings: { rules: { main: 'x' } } }],
  ])('refuse %s', async (_name, route, body) => {
    const { post, panel } = await serve();
    expect((await post(route, body)).status).toBe(400);
    expect(panel.calls).toEqual([]);
  });
});

describe('an evidence file', () => {
  it('is itself only as a picture or a recording; anything that could run is a download', async () => {
    const { get, panel } = await serve();
    const files = { 'a.png': 'png', 'run.mp4': 'mp4', 'run.webm': 'webm', 'page.html': '<script>1</script>', 'x.svg': '<svg/>', 'out.txt': 'ok', 'a.mov': 'mov' };
    proof(panel, files);
    const types: Record<string, string | null> = {};
    for (const name of Object.keys(files)) {
      const res = await get(`/api/iterate/evidence?id=abc123&file=7/1/${name}`);
      types[name] = res.headers.get('content-type');
      expect(res.headers.get('x-content-type-options'), name).toBe('nosniff');
      expect(res.headers.get('content-security-policy'), name).toBe("default-src 'none'; sandbox");
      expect(res.headers.get('content-disposition')?.split(';')[0], name).toBe(/png|mp4|webm/.test(name) ? 'inline' : 'attachment');
      expect(await res.text()).toBe(files[name as keyof typeof files]);
    }
    expect(types).toEqual({
      'a.png': 'image/png',
      'run.mp4': 'video/mp4',
      'run.webm': 'video/webm',
      'page.html': 'application/octet-stream',
      'x.svg': 'application/octet-stream',
      'out.txt': 'application/octet-stream',
      'a.mov': 'application/octet-stream',
    });
  });

  it('is read as escaped text, never as itself', async () => {
    const { get, panel } = await serve();
    proof(panel, { 'page.html': '<script>1</script>', 'a.png': 'png', 'bin.txt': Buffer.from([1, 0, 2]) });
    const read = await (await get('/api/iterate/evidence?id=abc123&file=7/1/page.html&view=1')).json();
    expect(read).toMatchObject({ name: 'page.html', size: 18, text: '<script>1</script>' });
    expect(read.html).not.toContain('<script>');
    expect((await get('/api/iterate/evidence?id=abc123&file=7/1/a.png&view=1')).status).toBe(415);
    expect((await get('/api/iterate/evidence?id=abc123&file=7/1/bin.txt&view=1')).status).toBe(415);
  });

  it('is found by the name the daemon gave it and no other', async () => {
    const { get, panel } = await serve();
    proof(panel, { 'a.png': 'png' });
    const asked = vi.spyOn(panel, 'evidence');
    for (const file of ['7/1/../../../topics.json', '7/1/..', '/etc/passwd', '7/1/%2e%2e', '7/a.png', '']) {
      expect((await get(`/api/iterate/evidence?id=abc123&file=${encodeURIComponent(file)}`)).status, file).toBe(404);
    }
    expect(asked).not.toHaveBeenCalled();
    expect((await get('/api/iterate/evidence?id=abc123&file=7/1/b.png')).status).toBe(404);
  });

  it('answers a range, which Safari needs before it plays anything', async () => {
    const { get, panel } = await serve();
    proof(panel, { 'run.mp4': '0123456789' });
    const at = '/api/iterate/evidence?id=abc123&file=7/1/run.mp4';
    const part = await get(at, { range: 'bytes=2-5' });
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 2-5/10', '2345']);
    const past = await get(at, { range: 'bytes=10-' });
    expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10']);
    const whole = await get(at);
    expect([whole.status, whole.headers.get('accept-ranges'), await whole.text()]).toEqual([200, 'bytes', '0123456789']);
  });

  it.each([
    [undefined, undefined],
    ['bytes=0-1', { start: 0, end: 1 }],
    ['bytes=4-', { start: 4, end: 9 }],
    ['bytes=-3', { start: 7, end: 9 }],
    ['bytes=-30', { start: 0, end: 9 }],
    ['bytes=5-99', { start: 5, end: 9 }],
    ['bytes=5-4', null],
    ['bytes=0-1,3-4', undefined],
    ['items=0-1', undefined],
  ])('reads the range %s', (header, want) => {
    expect(parseRange(header, 10)).toEqual(want);
  });

  it('may be played on the page', async () => {
    const { base } = await serve();
    expect((await fetch(`${base}/`)).headers.get('content-security-policy')).toContain("media-src 'self'");
  });
});

describe('an iteration on the topic rows', () => {
  const done = (at: number, line = 'done') => ({ outcome: { kind: 'done' as const, at, line } });

  it('marks its topics, the main one with the whole row', () => {
    const { row, plain, main, worker } = roomRig();
    expect(row(plain)?.iterate).toBeUndefined();
    expect(row(main)?.iterate).toMatchObject({ id: 'abc123', role: 'main', row: { phase: 'choose' } });
    expect(row(worker)?.iterate).toEqual({ id: 'abc123', role: 'worker' });
  });

  it('says of a job’s topics which job, and where that stands once nobody works on it', () => {
    const { room, row, panel, main, worker } = roomRig();
    const eight = room.createTopic('Job 8', main).id;
    const check = room.createTopic('Check of job 8', eight).id;
    const seven = room.createTopic('Job 7', main).id;
    panel.change('abc123', (d) => {
      d.row.item = { n: 9, title: 'x', sentBack: 0, since: 1 };
      d.shelf = [sampleItem(8, { topics: { worker: eight, reviewer: check } })];
      d.recent = [{ key: '7', at: 1, outcome: 'landed', title: 'y', topics: { worker: seven } }];
    });
    expect([worker, eight, check, seven].map((id) => row(id)?.iterate)).toEqual([
      { id: 'abc123', role: 'worker', job: 9 },
      { id: 'abc123', role: 'worker', job: 8, state: 'waiting' },
      { id: 'abc123', role: 'reviewer', job: 8, state: 'waiting' },
      { id: 'abc123', role: 'worker', job: 7, state: 'over' },
    ]);
    expect([worker, eight, check, seven].map((id) => row(id)?.stage)).toEqual(['idle', 'idle', 'idle', 'idle']);
  });

  it('knows a topic jobs are picked in, which asks for nobody and leaves the list when that is over', () => {
    const { room, row, panel, main } = roomRig();
    const [fourth, fifth] = [room.createTopic('Picking no. 4', main).id, room.createTopic('Picking no. 5', main).id];
    const { markOf } = panel;
    const picks = new Map([[fourth, { id: 'abc123', role: 'pick' as const, state: 'over' as const }], [fifth, { id: 'abc123', role: 'pick' as const }]]);
    panel.markOf = (ref) => picks.get(ref.thread ?? '') ?? markOf(ref);
    room.setActivity(fifth, done(Date.now(), 'Three jobs handed in.'));
    expect([fourth, fifth].map((id) => row(id)?.iterate)).toEqual([...picks.values()]);
    expect([fourth, fifth].map((id) => row(id)?.stage)).toEqual(['idle', 'idle']);
  });

  it('asks for nobody over a finished turn, a failed one or a proposal', () => {
    vi.useFakeTimers();
    const { room, row, main, sent } = roomRig();
    room.setActivity(main, done(Date.now()));
    expect(row(main)?.stage).toBe('idle');
    room.setActivity(main, done(Date.now()), 'Say "go" and I start.');
    expect(row(main)?.stage).toBe('idle');
    room.setActivity(main, { outcome: { kind: 'failed', at: Date.now(), reason: 'service' } });
    expect(row(main)?.stage).toBe('idle');
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([]);
  });

  it('has what its main agent answered them to read, until they looked, and pushes nothing for it', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { room, row, panel, main, worker, sent } = roomRig();
    const answers = (over: { failed?: true } = {}): void => {
      const at = Date.now();
      room.setActivity(main, done(at, 'It loses data.'));
      vi.advanceTimersByTime(3_000);
      panel.change('abc123', (d) => (d.row.answered = { at, line: 'It loses data.', ...over }));
    };
    answers();
    expect(row(main)).toMatchObject({ stage: 'review', line: 'It loses data.' });
    // Its own next turn neither hides that nor stands in for it.
    room.setActivity(main, done(Date.now(), 'Picked job 4.'));
    expect(row(main)).toMatchObject({ stage: 'review', line: 'It loses data.' });
    room.setActivity(worker, done(Date.now()));
    expect(row(worker)?.stage).toBe('idle');
    room.markSeen(main);
    expect(row(main)?.stage).toBe('idle');
    vi.advanceTimersByTime(1_000);
    room.setActivity(main, done(Date.now(), 'Picked job 5.'));
    expect(row(main)?.stage).toBe('idle');
    answers({ failed: true });
    expect(row(main)).toMatchObject({ stage: 'failed', line: 'It loses data.' });
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([]);
  });

  it('waits for the person over a question and over a pause that is not theirs', () => {
    const { row, panel, main } = roomRig('zh-CN');
    panel.change('abc123', (d) => {
      d.asks = [{ id: 1, at: 5, question: '用付费接口吗？', options: [] }];
    });
    expect(row(main)).toMatchObject({ stage: 'answer', line: '用付费接口吗？' });
    panel.change('abc123', (d) => {
      Object.assign(d.row, { status: 'paused', pause: { why: 'errors', at: 9 } });
    });
    expect(row(main)).toMatchObject({ stage: 'answer', line: '迭代已暂停：连续 5 件因为机器或 agent 出问题没做成。' });
    panel.change('abc123', (d) => {
      d.row.pause = { why: 'fruitless', at: 9, note: '- #6 Say why: API Error' };
    });
    expect(row(main)).toMatchObject({ stage: 'answer', line: '迭代已暂停：连续 6 件都没做出成果：没改出东西，或者没通过验收。 - #6 Say why: API Error' });
    panel.change('abc123', (d) => {
      d.asks = [];
      d.row.pause = { why: 'person', at: 10 };
    });
    expect(row(main)?.stage).toBe('idle');
  });

  it('waits for the person over a job that all others wait for, says which and why, and pushes it once', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { row, panel, main, sent } = roomRig('zh-CN');
    panel.change('abc123', (d) => (d.row.held = { n: 38, title: '第 38 章', at: Date.now(), note: '细纲只写到 37 章' }));
    expect(row(main)).toMatchObject({ stage: 'answer', line: '第 38 件卡住了：第 38 章 · 细纲只写到 37 章' });
    vi.advanceTimersByTime(30_000);
    panel.change('abc123', (d) => (d.row.round += 1));
    vi.advanceTimersByTime(30_000);
    expect(sent.map((n) => n.body)).toEqual(['第 38 件卡住了：第 38 章 · 细纲只写到 37 章']);
    panel.change('abc123', (d) => (d.row.held = { n: 39, title: '第 39 章', at: Date.now() }));
    expect(row(main)).toMatchObject({ stage: 'answer', line: '第 39 件做好了，等你点头：第 39 章' });
    panel.change('abc123', (d) => delete d.row.held);
    expect(row(main)?.stage).toBe('idle');
  });

  it('pushes each question and each pause once, and says what it is', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { panel, sent } = roomRig('zh-CN');
    const later = (patch: Parameters<FakeIteratePanel['change']>[1]): void => {
      panel.change('abc123', patch);
      vi.advanceTimersByTime(30_000);
    };
    later((d) => (d.asks = [{ id: 1, at: Date.now(), question: '一？', options: [] }]));
    later((d) => d.asks.push({ id: 2, at: Date.now(), question: '二？', options: [] }));
    later((d) => d.asks.pop());
    later((d) => Object.assign(d.row, { status: 'paused', pause: { why: 'agent', at: Date.now(), note: 'gone' } }));
    expect(sent.map((n) => [n.title, n.body])).toEqual([
      ['等你拍板 · Iteration · sample-app', '一？'],
      ['等你拍板 · Iteration · sample-app', '二？'],
      ['等你拍板 · Iteration · sample-app', '迭代已暂停：有一个 agent 用不了。 gone'],
    ]);
  });

  it('leaves a real question of its agent as it is', () => {
    const { room, row, worker } = roomRig();
    room.post(worker, { own: false, html: '', buttons: [{ id: 'a', label: 'Yes' }] }, 'May I run this?');
    expect(row(worker)).toMatchObject({ stage: 'answer', line: 'May I run this?', asking: true });
  });

  it('keeps its topics when all topics are cleared', () => {
    const { room, store, plain, main, worker } = roomRig();
    room.clearTopics();
    expect([plain, main, worker].map((id) => store.has(id))).toEqual([false, true, true]);
  });
});

describe('dailyTokenBudget protocol boundary (security invariant 6)', () => {
  it('accepts positive integer or null on Web UI edit schema and rejects 0 or negative', () => {
    expect(IterateEditRequestSchema.safeParse({ id: 'abc123', settings: { dailyTokenBudget: 100_000 } }).success).toBe(true);
    expect(IterateEditRequestSchema.safeParse({ id: 'abc123', settings: { dailyTokenBudget: null } }).success).toBe(true);
    expect(IterateEditRequestSchema.safeParse({ id: 'abc123', settings: { dailyTokenBudget: 0 } }).success).toBe(false);
    expect(IterateEditRequestSchema.safeParse({ id: 'abc123', settings: { dailyTokenBudget: -10 } }).success).toBe(false);
  });

  it('omits dailyTokenBudget from shared IterateSettingsFields so agent paths cannot set it', () => {
    expect('dailyTokenBudget' in IterateSettingsFields.shape).toBe(false);
    expect(IterateSettingsFields.safeParse({ dailyTokenBudget: 100_000 }).success).toBe(false);
  });
});
