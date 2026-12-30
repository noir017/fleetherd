// The real web UI over an in-memory `IteratePanel` (src/platform/webui/iterate.test-helpers.ts), with
// no daemon behind it: what wb2-iterate.spec.ts drives, and what a screenshot rig seeds for itself.
//
//   FLEETHERD_CONFIG_FILE=<dir>/config.yaml node --import tsx test/e2e/webui/iterate-server.mjs <port> <dir> <token>
//
// Prints `READY <json>` with the topics' ids. The config file need not exist: its directory is where
// the topic list and the transcripts go, and it is read when the module loads.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebuiConfigSchema } from '../../../src/config/platform-schemas.js';
import { buildHistoryPanel } from '../../../src/daemon/history-panel.js';
import { HistoryStore } from '../../../src/history/store.js';
import { createWebuiAdapter } from '../../../src/platform/webui/index.js';
import { fakeIteratePanel, sampleEntry, sampleItem, sampleIteration } from '../../../src/platform/webui/iterate.test-helpers.js';

export { sampleItem, sampleIteration };

const HOME = '/home/me/projects';

/** One folder as the daemon lists it: `folders` in the first, `src` and `docs` in any below. */
function folderScreen(agentId, browsing, folders) {
  if (!browsing.startsWith(HOME)) return { ok: false, error: `${browsing}: no such directory` };
  const at = (dir, name) => ({ name, path: `${dir === '/' ? '' : dir}/${name}`, enterId: '', pickId: '' });
  const crumbs = [{ name: '/', path: '/', buttonId: '' }];
  for (const name of browsing.split('/').filter(Boolean)) crumbs.push({ ...at(crumbs.at(-1).path, name), buttonId: '' });
  const home = browsing === HOME;
  return {
    ok: true,
    screen: {
      agentId,
      root: HOME,
      current: HOME,
      browsing,
      breadcrumbs: crumbs,
      ...(home ? {} : { parent: { path: crumbs.at(-2).path, buttonId: '' }, home: { path: HOME, buttonId: '' } }),
      selectCurrent: { path: browsing, buttonId: '', current: home, root: home },
      entries: (home ? folders : ['docs', 'src']).map((name) => at(browsing, name)),
      truncated: 0,
    },
  };
}

/**
 * `onTold` gets every call the panel was made and every message heard, each time there is one more.
 * @returns the adapter, the panel, and `say`/`topic`/`recorded`/`drop` to put things on the page with.
 */
export async function serveIterates({ port, dir, token, title = 'iterates', panel: panelOptions = {}, agents = ['alpha', 'beta'], folders = [], onTold }) {
  const evidenceDir = path.join(dir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const adapter = createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token }), id: 'web', host: '127.0.0.1', port, title });
  const heard = [];
  const panel = fakeIteratePanel({ evidenceDir, landMs: 1500, onCall: (calls) => onTold?.({ calls, heard }), ...panelOptions });
  adapter.workbench.useIteratePanel(panel);
  const history = new HistoryStore(path.join(dir, 'history.db'));
  adapter.workbench.useHistoryPanel(buildHistoryPanel({ history, instance: 'web' }));
  adapter.workbench.useWorkdirLookup(() => undefined);
  adapter.workbench.useModelPicker({
    list: async () => ({ ok: false, agent: '', reason: 'none', text: 'no models here' }),
    listForAgent: async (agent) => ({ ok: true, agent, options: ['large', 'small'].map((value) => ({ value, name: `${agent} ${value}` })) }),
    choose: async () => ({ ok: false, text: 'not here' }),
  });
  adapter.workbench.useWorkdirBrowser(async (_ref, opts = {}) => folderScreen(opts.agent ?? agents[0], opts.dir ?? HOME, folders));
  adapter.onMessage((m) => {
    heard.push({ topic: m.conversation.thread, text: m.content });
    onTold?.({ calls: panel.calls, heard });
  });
  adapter.onButton(() => {});
  await adapter.start();
  const topic = async (name, under) => (await adapter.createThread(undefined, name, under ? { under: { channel: 'main', thread: under } } : {})).address.thread;
  const say = (thread, text, opts) => adapter.sendMessage({ channel: 'main', thread }, text, opts);
  /** What the daemon keeps of a topic in the conversation library: `said` is `[role, text]` lines. */
  const recorded = (thread, name, agent, said, at = Date.now()) => {
    const id = history.session({ key: `web#main#${thread}`, platform: 'web', title: name, agent, at });
    for (const [role, text] of said) history.message(id, { ts: at, role, kind: role === 'user' ? 'subagent' : 'normal', text });
  };
  const drop = (thread) => adapter.topics.removeThread({ channel: 'main', thread });
  /** Puts `bytes` where the panel looks for this evidence and returns the file as a detail lists it. */
  const proof = (job, check, name, bytes) => {
    fs.mkdirSync(path.join(evidenceDir, String(job), String(check)), { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, String(job), String(check), name), bytes);
    return { file: `${job}/${check}/${name}`, name, size: bytes.length };
  };
  return { adapter, panel, heard, topic, say, proof, recorded, drop };
}

const tokens = (total) => ({ total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 });
const spent = (total, usd) => ({ turns: 1, agents: 1, tokens: tokens(total), cost: { USD: usd } });
/** A job on record with all there is of one: sent back once, for a reason longer than its box, and merged. `ago` in minutes. */
const whole = (key, title, now, ago, more = {}) => {
  const at = (m) => now - (ago - m) * 60_000;
  return {
    key,
    at: at(31),
    outcome: 'landed',
    title,
    sentBack: 1,
    asked: { what: `${title}.`, evidence: 'Three people asked for it.', done: 'It does.', verify: 'Do it twice.', added: ['On a phone too.'] },
    picked: spent(1_000, 0.1),
    steps: [
      { what: 'work', at: at(0), end: at(12), spent: spent(200_000, 2) },
      { what: 'check', at: at(12), end: at(17), bad: 'redo', why: `Not on the first run.\n${'It was tried again, with the same result.\n'.repeat(60)}That is all.`, spent: spent(30_000, 0.5) },
      { what: 'work', at: at(17), end: at(20), spent: spent(9_000, 0.25) },
      { what: 'check', at: at(20), end: at(30), why: 'It holds.', spent: spent(31_000, 0.5) },
      { what: 'merge', at: at(30), end: at(31) },
    ],
    ...more,
  };
};

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function seed({ panel, topic, say, proof, recorded, drop }) {
  const now = Date.now();
  const main = await topic('Iteration · sample-app');
  /** A job's two topics, its check under it, both in the library too. */
  const job = async (n, name) => {
    const worker = await topic(`Job ${n} ${name}`, main);
    const reviewer = await topic(`Check of job ${n}`, worker);
    recorded(worker, `Job ${n} ${name}`, 'alpha', [['user', `Do job ${n}.`], ['agent', `Job ${n} is done.`]], now - 7_200_000);
    recorded(reviewer, `Check of job ${n}`, 'beta', [['user', `Check job ${n}.`], ['agent', `Job ${n} holds up.`]], now - 7_200_000);
    return { worker, reviewer };
  };
  const six = await job(6, 'Shorten the first run');
  const eight = await job(8, 'Name the missing file in the error');
  const { worker, reviewer } = await job(9, 'Say why a run was skipped');
  // Its topics are gone from the list; what was said in them is not.
  for (const id of [six.reviewer, six.worker]) await drop(id);
  await say(main, `**Iteration · round 3**\n\n${Array.from({ length: 40 }, (_, i) => `- line ${i + 1} of the opening`).join('\n')}`, { kind: 'dispatch' });
  await say(main, 'Two jobs are waiting for you, one is being checked.');
  await say(worker, 'Working on it.');
  await say(eight.worker, 'The error names the file now.');
  await say(eight.reviewer, 'Ran it without the file: it says which one.');
  panel.put(
    sampleIteration({
      row: {
        id: 'abc123',
        topics: { main, worker, reviewer },
        round: 3,
        phase: 'check',
        wait: { why: 'turn', role: 'reviewer' },
        item: { n: 9, title: 'Say why a run was skipped', sentBack: 1, since: now - 12 * 60_000 },
      },
      shelf: [
        sampleItem(7, { title: 'Skip the second dependency check', doneAt: now - 3_600_000, files: [proof(7, 1, 'after.png', PNG), proof(7, 1, 'run.webm', Buffer.from('not a real video')), proof(7, 1, 'out.txt', Buffer.from('12 passed\n'))] }),
        sampleItem(8, { title: 'Name the missing file in the error', topics: eight, picked: spent(500, 0.1), steps: [{ what: 'work', at: now - 60 * 60_000, end: now - 40 * 60_000, spent: spent(9_500, 0.4) }, { what: 'check', at: now - 40 * 60_000, end: now - 30 * 60_000, spent: spent(5_000, 0.5) }, { what: 'wait', at: now - 30 * 60_000 }], doneAt: now - 1_800_000, files: [proof(8, 1, 'error.txt', Buffer.from('config.yaml not found\n'))] }),
      ],
      entries: [
        sampleEntry(10, { title: 'Sort the list by date', at: now - 5_400_000, touches: ['src/list.ts'] }),
        sampleEntry(11, { title: 'Ask before a file is written over', source: 'person', at: now - 3_600_000, touches: ['src/run.ts'] }),
        sampleEntry(12, { title: 'The table is too wide on a phone', state: 'rough', source: 'person', at: now - 1_800_000, words: 'The table is too wide on a phone' }),
        sampleEntry(13, { title: 'A typo in the help', state: 'candidate', source: 'check', at: now - 1_200_000 }),
      ],
      recent: [{ key: '6', at: now - 7_200_000, outcome: 'landed', title: 'Shorten the first run', topics: six }],
      spent: { since: now - 86_400_000, roles: { main: spent(4_000, 1), worker: spent(300_000, 3) } },
    }),
  );
  panel.older.set('abc123', [
    whole('6', 'Shorten the first run', now, 150, { topics: six }),
    { key: 'r2', at: now - 9_000_000, outcome: 'none', title: 'Read the open issues and the last ten runs' },
  ]);
  return { main, worker, reviewer, six, eight };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [port, dir, token] = process.argv.slice(2);
  // Written before the page is answered, never on a timer: what the page shows of a call, the spec can
  // read here. Renamed into place, because the spec reads it whenever it likes.
  const file = path.join(dir, 'told.json');
  const onTold = (told) => {
    fs.writeFileSync(`${file}.new`, JSON.stringify(told));
    fs.renameSync(`${file}.new`, file);
  };
  onTold({ calls: [], heard: [] });
  const page = await serveIterates({ port: Number(port), dir, token, folders: ['other-app', 'not-a-repo'], onTold });
  const ids = await seed(page);
  // The spec changes what the panel says, and reads what it was told, one JSON line at a time.
  process.stdin.on('data', (data) => {
    for (const line of String(data).split('\n').filter(Boolean)) {
      const { asks, routines, row, over, drop, records, begin, entry } = JSON.parse(line);
      page.panel.change('abc123', (d) => {
        // Jobs that were done meanwhile, from this number to that.
        for (let n = records?.from; n <= records?.to; n++) page.panel.older.get('abc123').unshift(whole(String(n), `Done ${n}`, Date.now(), 40));
        if (asks) d.asks = asks;
        if (routines) d.routines = routines;
        if (row) Object.assign(d.row, row);
        if (entry) d.entries.push(sampleEntry(entry.n, entry));
        // One that was lined up is begun, in the place of the job in hand.
        const next = begin && d.entries.find((e) => e.n === begin);
        if (next) Object.assign(d.row, { phase: 'work', item: { n: next.n, title: next.title, sentBack: 0, since: Date.now() } });
        // A finished job is decided on: off the shelf, and a line of the records with its topics.
        const item = over && d.shelf.find((i) => i.n === over.n);
        if (item) {
          d.shelf = d.shelf.filter((i) => i !== item);
          page.panel.older.get('abc123').unshift({ key: String(item.n), at: Date.now(), outcome: over.outcome, title: item.title, topics: item.topics, ...(over.outcome === 'landed' ? { commit: 'c'.repeat(40), landed: 'd'.repeat(40) } : {}) });
        }
      });
      for (const id of drop ?? []) void page.drop(id);
    }
  });
  console.log(`READY ${JSON.stringify(ids)}`);
  process.on('SIGTERM', () => void page.adapter.stop().finally(() => process.exit(0)));
}
