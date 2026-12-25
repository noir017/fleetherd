// The real web UI with a form card on it (AskCard.fields) and no daemon behind it: what form-card.spec.ts drives.
//
//   FLEETHERD_CONFIG_FILE=<dir>/config.yaml node --import tsx test/e2e/webui/form-server.mjs <port> <dir> <token>
//
// Prints `READY <json>` with the topics' ids. A line of JSON on stdin is what the daemon does next:
// `{ "problem": … }` draws the form again with it, `{ "say": … }` posts a message under it.
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { WebuiConfigSchema } from '../../../src/config/platform-schemas.js';
import { createWebuiAdapter } from '../../../src/platform/webui/index.js';

const [port, dir, token] = process.argv.slice(2);
const adapter = createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token }), id: 'web', host: '127.0.0.1', port: Number(port), title: 'form' });
const PROMPT = 'Sign in to **example.com**';
const BUTTONS = [{ id: 'ask:r1:0', label: 'Submit' }, { id: 'ask:r1:1', label: 'Cancel' }];
const zones = Array.from({ length: 8 }, (_, i) => ({ label: `Zone ${i}`, value: `z${i}` }));
const fields = [
  { key: 'account', label: 'Account', required: true, kind: 'text' },
  { key: 'password', label: 'Password', description: 'A long line of words about it. '.repeat(8), required: true, kind: 'text' },
  { key: 'port', label: 'Port', required: false, kind: 'number', integer: true, default: 443 },
  { key: 'keep', label: 'Stay signed in', required: false, kind: 'boolean' },
  { key: 'zone', label: 'Zone', required: false, kind: 'choice', options: zones },
  { key: 'by', label: 'Confirm by', required: true, kind: 'choice', options: zones.slice(0, 3), default: 'z1' },
];
const card = (over) => ({ ask: { variant: 'form', prompt: PROMPT, options: [], multi: false, acceptsText: false, state: 'open', fields, ...over } });

const clicks = [];
const tell = () => fs.writeFileSync(path.join(dir, 'told.json'), JSON.stringify(clicks));
tell();
let form;
adapter.onMessage(() => {});
adapter.onButton((ev) => {
  clicks.push({ buttonId: ev.buttonId, form: ev.form });
  tell();
  void adapter.editButtons(form, PROMPT, [], undefined, card(ev.form ? { state: 'answered', submitted: ev.form } : { state: 'cancelled' }));
});
await adapter.start();
const topic = async (name) => (await adapter.createThread(undefined, name, {})).address;
const other = await topic('Another topic');
await adapter.sendMessage(other, 'Nothing to fill in here.');
const main = await topic('A form');
await adapter.sendMessage(main, 'So far so good.');
form = await adapter.sendButtons(main, PROMPT, BUTTONS, undefined, card());

createInterface({ input: process.stdin }).on('line', (line) => {
  const { problem, say } = JSON.parse(line);
  if (problem !== undefined) void adapter.editButtons(form, PROMPT, BUTTONS, undefined, card({ problem }));
  if (say !== undefined) void adapter.sendMessage(main, say);
});
console.log(`READY ${JSON.stringify({ main: main.thread, other: other.thread })}`);
process.on('SIGTERM', () => void adapter.stop().finally(() => process.exit(0)));
