// Minimal ACP agent over stdio for Web UI e2e tests.
// Behavior per request is read from $FAKE_MODE: ok | rich | slow | prompt-error | permission | form | relay | refuse | hang.
// While a permission request or a form of its own is open, `withdraw` has it taken back ($/cancel_request) and `exit` ends the process.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const agentId = process.env.FAKE_AGENT || 'alpha';
const modeFile = process.env.FAKE_MODE || '';
const logFile = process.env.FAKE_LOG || '';
const activePrompts = new Map();
const waitingPermissions = new Map();
const waitingForms = new Map();

function readMode() {
  if (!modeFile) return 'ok';
  try {
    return fs.readFileSync(modeFile, 'utf8').trim() || 'ok';
  } catch {
    return 'ok';
  }
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, message, data) {
  const error = data ? { code: -32603, message, data } : { code: -32603, message };
  send({ jsonrpc: '2.0', id, error });
}

function emitUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

const FORM = {
  type: 'object',
  properties: {
    account: { type: 'string', title: 'Account' },
    secret: { type: 'string', title: 'Password', format: 'password' },
    port: { type: 'integer', title: 'Port', default: 443 },
    note: { type: 'string', title: 'Note' },
  },
  required: ['account'],
};

function withdrawWhenTold(requestId, waiting) {
  const timer = setInterval(() => {
    if (waiting.has(requestId) && readMode() === 'exit') process.exit(1);
    if (waiting.has(requestId) && readMode() !== 'withdraw') return;
    clearInterval(timer);
    if (waiting.has(requestId)) send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId } });
  }, 25);
  timer.unref();
}

function handlePrompt(msg, mode) {
  const sessionId = String(msg.params?.sessionId ?? '');
  const prompt = extractPromptText(msg.params);
  if (logFile) {
    fs.appendFileSync(logFile, `${JSON.stringify({ agent: agentId, sessionId, prompt })}\n`);
  }
  if (mode === 'prompt-error') {
    fail(msg.id, 'synthetic prompt failure');
    return;
  }
  if (mode === 'permission') {
    // Asks to run the prompt as a command, and says which option came back.
    const requestId = `perm-${msg.id}`;
    waitingPermissions.set(requestId, { sessionId, promptId: msg.id });
    send({
      jsonrpc: '2.0',
      id: requestId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'p1', title: prompt, kind: 'execute', status: 'pending', rawInput: { command: prompt } },
        options: [
          { optionId: 'once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    withdrawWhenTold(requestId, waitingPermissions);
    return;
  }
  if (mode === 'form') {
    // Puts a form up, and says what came back for it.
    const requestId = `form-${msg.id}`;
    waitingForms.set(requestId, { sessionId, promptId: msg.id });
    send({ jsonrpc: '2.0', id: requestId, method: 'elicitation/create', params: { mode: 'form', sessionId, message: 'Sign in to example.com', requestedSchema: FORM } });
    withdrawWhenTold(requestId, waitingForms);
    return;
  }
  if (mode === 'relay' || mode === 'plugin-call') {
    // relay: sends what follows the first line to the topic that line names. plugin-call: calls the plugin
    // action on the first line with the JSON after it. Either says what the command answered.
    const [first, ...rest] = prompt.split('\n');
    const args = mode === 'relay' ? ['sessions', 'send', first, '-'] : ['plugin-call', ...first.split(' '), '-'];
    const cli = fileURLToPath(new URL('../../../src/cli.ts', import.meta.url));
    const run = spawn(process.execPath, ['--import', 'tsx', cli, ...args], { cwd: fileURLToPath(new URL('../../..', import.meta.url)) });
    let said = '';
    for (const out of [run.stdout, run.stderr]) out.on('data', (chunk) => (said += chunk));
    run.stdin.end(rest.join('\n'));
    run.on('close', (code) => {
      emitUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${mode} (${code}): ${said.trim()}` } });
      reply(msg.id, { stopReason: 'end_turn' });
    });
    return;
  }
  if (mode === 'rich' || mode === 'slow') {
    emitUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'Read src/sample.ts',
      kind: 'read',
      status: 'completed',
    });
    emitUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `Rich reply (${agentId}) for: ${prompt}\n\n- item one\n- item two\n\n\`\`\`ts\nexport const ok = true;\n\`\`\``,
      },
    });
    if (mode === 'slow') {
      activePrompts.set(sessionId, msg.id);
      return;
    }
    reply(msg.id, { stopReason: 'end_turn' });
    return;
  }
  // Stream in two chunks so e2e tests exercise live update + final settle.
  emitUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `echo(${agentId}): ` },
  });
  setTimeout(() => {
    emitUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: prompt },
    });
    reply(msg.id, { stopReason: 'end_turn' });
  }, 40);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const mode = readMode();
  const permission = msg.method ? undefined : waitingPermissions.get(msg.id);
  if (permission) {
    waitingPermissions.delete(msg.id);
    const chosen = msg.result?.outcome?.optionId ?? 'none';
    emitUpdate(permission.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission: ${chosen}` } });
    reply(permission.promptId, { stopReason: 'end_turn' });
    return;
  }
  const form = msg.method ? undefined : waitingForms.get(msg.id);
  if (form) {
    waitingForms.delete(msg.id);
    emitUpdate(form.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `form: ${msg.result?.action ?? 'error'}` } });
    reply(form.promptId, { stopReason: 'end_turn' });
    return;
  }
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    return;
  }
  if (msg.method === 'session/new') {
    if (mode === 'refuse') {
      fail(msg.id, 'session refused', 'synthetic session/new refusal');
      return;
    }
    if (mode === 'hang') return;
    reply(msg.id, { sessionId: `${agentId}-${process.pid}-${Date.now()}` });
    return;
  }
  if (msg.method === 'session/prompt') {
    handlePrompt(msg, mode);
    return;
  }
  if (msg.method === 'session/cancel') {
    const sessionId = String(msg.params?.sessionId ?? '');
    const openId = activePrompts.get(sessionId);
    if (openId !== undefined) {
      activePrompts.delete(sessionId);
      reply(openId, { stopReason: 'cancelled' });
    }
    return;
  }
  if (msg.id !== undefined && msg.method) {
    reply(msg.id, {});
  }
});
