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
import { createWebuiAdapter } from '../../../src/platform/webui/index.js';
import { fakeIteratePanel, sampleItem, sampleIteration } from '../../../src/platform/webui/iterate.test-helpers.js';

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
 * @returns the adapter, the panel, and `say`/`topic` to put things on the page with.
 */
export async function serveIterates({ port, dir, token, title = 'iterates', panel: panelOptions = {}, agents = ['alpha', 'beta'], folders = [], onTold }) {
  const evidenceDir = path.join(dir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const adapter = createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token }), id: 'web', host: '127.0.0.1', port, title });
  const heard = [];
  const panel = fakeIteratePanel({ evidenceDir, landMs: 1500, onCall: (calls) => onTold?.({ calls, heard }), ...panelOptions });
  adapter.workbench.useIteratePanel(panel);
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
  /** Puts `bytes` where the panel looks for this evidence and returns the file as a detail lists it. */
  const proof = (job, check, name, bytes) => {
    fs.mkdirSync(path.join(evidenceDir, String(job), String(check)), { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, String(job), String(check), name), bytes);
    return { file: `${job}/${check}/${name}`, name, size: bytes.length };
  };
  return { adapter, panel, heard, topic, say, proof };
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function seed({ panel, topic, say, proof }) {
  const now = Date.now();
  const main = await topic('Iteration · sample-app');
  const worker = await topic('Work', main);
  const reviewer = await topic('Check', main);
  await say(main, `**Iteration · round 3**\n\n${Array.from({ length: 40 }, (_, i) => `- line ${i + 1} of the opening`).join('\n')}`, { kind: 'dispatch' });
  await say(main, 'Two jobs are waiting for you, one is being checked.');
  await say(worker, 'Working on it.');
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
        sampleItem(8, { title: 'Name the missing file in the error', doneAt: now - 1_800_000, files: [proof(8, 1, 'error.txt', Buffer.from('config.yaml not found\n'))] }),
      ],
      recent: [{ key: '6', at: now - 7_200_000, outcome: 'landed', title: 'Shorten the first run' }],
    }),
  );
  panel.older.set('abc123', [
    { key: '6', at: now - 7_200_000, outcome: 'landed', title: 'Shorten the first run' },
    { key: 'r2', at: now - 9_000_000, outcome: 'none', title: 'Read the open issues and the last ten runs' },
  ]);
  return { main, worker, reviewer };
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
      const { asks, row } = JSON.parse(line);
      page.panel.change('abc123', (d) => {
        if (asks) d.asks = asks;
        if (row) Object.assign(d.row, row);
      });
    }
  });
  console.log(`READY ${JSON.stringify(ids)}`);
  process.on('SIGTERM', () => void page.adapter.stop().finally(() => process.exit(0)));
}
