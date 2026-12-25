import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpAgentFactory } from './agent-acp.js';
import { parseConfig } from '../config/schema.js';
import type { AgentSession } from './agent.js';
import { adapterModule } from './claude-adapter.test-helpers.js';
import type { AgentElicitation, ElicitAnswer } from '../types.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * A question from the agent, end to end through a real child, so that it goes through the SDK's own
 * validation: parseFormElicitation given the raw request passes on fields the SDK never lets through.
 * The forms are built by the installed claude-agent-acp.
 */
const { askUserQuestionsToCreateRequest } = await adapterModule<{
  askUserQuestionsToCreateRequest(questions: unknown[], sessionId: string, toolCallId?: string, airClient?: boolean): unknown;
}>('elicitation.js');

/** Asks the form in argv[2] on every prompt, and logs what the client answered to argv[3]. */
const FAKE_AGENT = /* js */ `
const readline = require('node:readline');
const fs = require('node:fs');
const [form, log] = process.argv.slice(2);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let prompt;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 'ask-1' && !msg.method) {
    fs.writeFileSync(log, JSON.stringify(msg.error ?? msg.result));
    return send({ id: prompt, result: { stopReason: 'end_turn' } });
  }
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's1' } });
  if (msg.method === 'session/prompt') {
    prompt = msg.id;
    return send({ id: 'ask-1', method: 'elicitation/create', params: JSON.parse(fs.readFileSync(form, 'utf8')) });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

let live: AgentSession | undefined;
afterEach(() => {
  live?.dispose();
  live = undefined;
});

/** Run one turn that asks `questions`: what reached onElicit, and what went back to the agent. */
const ask = (questions: unknown[], answer: ElicitAnswer): ReturnType<typeof askForm> =>
  askForm(askUserQuestionsToCreateRequest(questions, 's1', 'toolu_1', true), answer);

async function askForm(request: unknown, answer: ElicitAnswer): Promise<{ asked: AgentElicitation[]; answered: unknown }> {
  const dir = makeTempDir('aa-acp-elicit-');
  const [script, form, log] = [join(dir, 'fake.cjs'), join(dir, 'form.json'), join(dir, 'answer.json')];
  writeFileSync(script, FAKE_AGENT);
  writeFileSync(form, JSON.stringify(request));
  const cfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'fake', harness: 'custom', command: process.execPath, args: [script, form, log], cwd: dir }],
    routing: { default: 'fake', pipeline: [] },
  });
  const store = { agentSession: () => undefined, setAgentSession: () => {}, conversationCwd: () => undefined } as unknown as Parameters<
    typeof createAcpAgentFactory
  >[2];
  const session = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [] }).getOrCreate('conv#1', 'fake');
  live = session;
  const asked: AgentElicitation[] = [];
  await session.runTurn(
    { prompt: 'ask', sessionToken: 't' },
    {
      onText: () => {},
      onToolStart: () => {},
      onToolFinish: () => {},
      onSegmentBreak: () => {},
      onElicit: async (form) => (asked.push(form), answer),
    }
  );
  return { asked, answered: existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : undefined };
}

const LOGIN = {
  question: 'How should people sign in?',
  header: 'Sign-in',
  multiSelect: false,
  options: [
    { label: 'Cookie', description: 'Works with the pages as they are.', preview: 'Set-Cookie: sid=…' },
    { label: 'Token', description: 'Needed once there is a mobile app.' },
    { label: 'Decide later' },
  ],
};
const EXTRAS = {
  question: 'What else goes in?',
  header: 'Extras',
  multiSelect: true,
  options: [
    { label: 'Audit log', description: 'Who signed in, and when.' },
    { label: 'Rate limit', description: 'Five tries a minute.' },
    { label: 'Nothing' },
  ],
};

const LOGIN_OPTIONS = [
  { label: 'Cookie', value: 'Cookie', description: 'Works with the pages as they are.' },
  { label: 'Token', value: 'Token', description: 'Needed once there is a mobile app.' },
  { label: 'Decide later', value: 'Decide later' },
];
const EXTRAS_OPTIONS = [
  { label: 'Audit log', value: 'Audit log', description: 'Who signed in, and when.' },
  { label: 'Rate limit', value: 'Rate limit', description: 'Five tries a minute.' },
  { label: 'Nothing', value: 'Nothing' },
];

describe('the ACP runtime putting elicitation/create to the person', () => {
  it('keeps what each option of a single-select means', async () => {
    const { asked } = await ask([LOGIN], { action: 'accept', content: { question_0: 'Cookie' } });
    expect(asked.map((f) => f.questions.map((q) => q.options))).toEqual([[LOGIN_OPTIONS]]);
  });

  it('keeps what each option of a multi-select means', async () => {
    const { asked } = await ask([EXTRAS], { action: 'accept', content: { question_0: ['Audit log'] } });
    expect(asked.map((f) => f.questions.map((q) => [q.multi, q.options]))).toEqual([[[true, EXTRAS_OPTIONS]]]);
  });

  it('keeps them on every question of a form', async () => {
    const { asked } = await ask([LOGIN, EXTRAS], { action: 'cancel' });
    expect(asked.map((f) => f.questions.map((q) => q.options))).toEqual([[LOGIN_OPTIONS, EXTRAS_OPTIONS]]);
  });

  it('sends a tapped, a ticked and a typed answer back as they were given', async () => {
    const content = { question_0: 'Token', question_1: ['Audit log', 'Rate limit'], question_1_custom: 'and a captcha' };
    const { answered } = await ask([LOGIN, EXTRAS], { action: 'accept', content });
    expect(answered).toEqual({ action: 'accept', content });
  });

  it('puts a form to fill in to the person whole, whatever format a field names, and sends each value back in its type', async () => {
    const request = {
      mode: 'form',
      sessionId: 's1',
      message: 'Sign in to example.com',
      requestedSchema: {
        type: 'object',
        properties: {
          user: { type: 'string', title: 'User name' },
          secret: { type: 'string', title: 'Password', format: 'password' },
          port: { type: 'integer' },
          save: { type: 'boolean', default: true },
          region: { type: 'string', enum: ['eu', 'ap'] },
        },
        required: ['user', 'secret'],
      },
    };
    const content = { user: 'demo', secret: 'open sesame', port: 443, save: false, region: 'ap' };
    const { asked, answered } = await askForm(request, { action: 'accept', content });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.questions).toEqual([]);
    expect(asked[0]!.fields!.map((f) => [f.key, f.kind, f.required])).toEqual([
      ['user', 'text', true],
      ['secret', 'text', true],
      ['port', 'number', false],
      ['save', 'boolean', false],
      ['region', 'choice', false],
    ]);
    expect(answered).toEqual({ action: 'accept', content });
  });
});
