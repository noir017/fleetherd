// Scripted fake ACP agent over stdio for gateway-plugin integration tests.
// Reads behavior rules from $SCRIPTED_SCENARIO_FILE and appends JSONL trace events to $SCRIPTED_TRACE_FILE.
// Supported actions: submit_result | no_submit | error | quota_exhausted | slow | crash | request_permission.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const agentId = process.env.SCRIPTED_AGENT_ID || 'worker-a';
const scenarioFile = process.env.SCRIPTED_SCENARIO_FILE || '';
const traceFile = process.env.SCRIPTED_TRACE_FILE || '';
const stateFile = process.env.SCRIPTED_STATE_FILE || '';
const repoRoot = process.env.SCRIPTED_REPO_ROOT || process.cwd();

let sessionSeq = 0;
/** @type {Map<string, { cwd: string; mcpServers: Array<Record<string, unknown>>; turnCount: number }>} */
const sessions = new Map();
/** @type {Map<string, { cancelled: boolean; onCancel?: () => void }>} */
const activePrompts = new Map();
let clientReqSeq = 0;
/** @type {Map<number, { resolve: (v: { result?: unknown; error?: { code?: number; message?: string } }) => void }>} */
const pendingClientRequests = new Map();

function callClient(method, params, cancelState) {
  return new Promise((resolve) => {
    const id = ++clientReqSeq;
    let done = false;
    const finish = (outcome) => {
      if (done) return;
      done = true;
      pendingClientRequests.delete(id);
      resolve(outcome);
    };
    pendingClientRequests.set(id, { resolve: finish });
    if (cancelState) {
      const prev = cancelState.onCancel;
      cancelState.onCancel = () => {
        prev?.();
        finish({ error: { code: -32800, message: 'cancelled' } });
      };
    }
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function trace(event, extra = {}) {
  if (!traceFile) return;
  const entry = { ts: Date.now(), agentId, pid: process.pid, event, ...extra };
  fs.appendFileSync(traceFile, `${JSON.stringify(entry)}\n`);
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, message, code = -32603, data = undefined) {
  const error = data !== undefined ? { code, message, data } : { code, message };
  send({ jsonrpc: '2.0', id, error });
}

function emitChunk(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

function readScenario() {
  if (!scenarioFile) return { rules: [] };
  try {
    return JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  } catch {
    return { rules: [] };
  }
}

function readConsumedOnceIds() {
  if (!stateFile) return new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return new Set(Array.isArray(parsed?.consumedOnce) ? parsed.consumedOnce : []);
  } catch {
    return new Set();
  }
}

function markConsumedOnce(ruleId) {
  if (!stateFile || !ruleId) return;
  const set = readConsumedOnceIds();
  set.add(ruleId);
  fs.writeFileSync(stateFile, JSON.stringify({ consumedOnce: [...set] }));
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

function matchRule(scenario, { phase, prompt, turn, cwd }) {
  const rules = Array.isArray(scenario?.rules) ? scenario.rules : [];
  const consumed = readConsumedOnceIds();
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule || typeof rule !== 'object') continue;
    const rulePhase = rule.phase || 'prompt';
    if (rulePhase !== phase) continue;
    const ruleId = rule.id || `rule-${i}`;
    if (rule.once && consumed.has(ruleId)) continue;
    if (rule.agentId && rule.agentId !== agentId) continue;
    if (rule.turn !== undefined && rule.turn !== turn) continue;
    if (rule.promptIncludes && !prompt.includes(rule.promptIncludes)) continue;
    if (rule.cwdIncludes && !String(cwd || '').includes(rule.cwdIncludes)) continue;
    if (rule.promptRegex) {
      const re = new RegExp(rule.promptRegex);
      if (!re.test(prompt)) continue;
    }
    if (rule.once) markConsumedOnce(ruleId);
    return { ruleId, action: rule.action || { type: 'no_submit' } };
  }
  if (phase === 'prompt' && scenario?.defaultAction) {
    return { ruleId: 'default', action: scenario.defaultAction };
  }
  return null;
}

function resolveMcpLaunch(session) {
  const listed = Array.isArray(session?.mcpServers) ? session.mcpServers : [];
  const first = listed.find((s) => s && typeof s.command === 'string');
  if (first) {
    const env = { ...process.env };
    if (Array.isArray(first.env)) {
      for (const item of first.env) {
        if (item && typeof item.name === 'string' && typeof item.value === 'string') {
          env[item.name] = item.value;
        }
      }
    }
    return {
      command: String(first.command),
      args: Array.isArray(first.args) ? first.args.map(String) : [],
      env,
      source: 'acp_mcp_servers',
    };
  }
  const cliPath = path.join(repoRoot, 'src', 'cli.ts');
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const tsxLoaderUrl = pathToFileURL(req.resolve('tsx')).href;
  return {
    command: process.execPath,
    args: ['--import', tsxLoaderUrl, cliPath, 'mcp'],
    env: { ...process.env },
    source: 'env_fallback',
  };
}

async function runMcpSession(session, fn) {
  const launch = resolveMcpLaunch(session);
  const child = spawn(launch.command, launch.args, {
    cwd: session?.cwd || process.cwd(),
    env: launch.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  let nextId = 1;
  /** @type {Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>} */
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        waiter.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  const onClose = () => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`MCP server exited early: ${stderr.trim()}`));
    }
    pending.clear();
  };
  child.once('exit', onClose);

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`MCP ${method} timed out; stderr=${stderr.trim()}`));
        }
      }, 15_000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'scripted-acp-agent', version: '1.0.0' },
    });
    notify('notifications/initialized', {});
    return await fn({ request, source: launch.source });
  } finally {
    rl.close();
    child.stdin.end();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
    }
  }
}

function writeWorkspaceFiles(cwd, writeFiles) {
  if (!writeFiles || typeof writeFiles !== 'object') return;
  for (const [relPath, content] of Object.entries(writeFiles)) {
    const fullPath = path.resolve(cwd, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, String(content), 'utf8');
  }
}

function commitWorkspaceChanges(cwd, message) {
  if (!message || typeof message !== 'string') return;
  execFileSync('git', ['add', '-A'], { cwd, stdio: 'pipe' });
  // A rework may leave everything as it was.
  if (!execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim()) return;
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test Worker', 'commit', '-m', message],
    { cwd, stdio: 'pipe' }
  );
}

async function waitDelayOrGate(action, cancelState) {
  const delayMs = Number(action.delayMs || 0);
  const waitForFile = typeof action.waitForFile === 'string' ? action.waitForFile : '';
  const deadline = delayMs > 0 ? Date.now() + delayMs : 0;

  return new Promise((resolve) => {
    let done = false;
    const finish = (cancelled) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      resolve(cancelled);
    };
    cancelState.onCancel = () => finish(true);
    const timer = setInterval(() => {
      if (cancelState.cancelled) {
        finish(true);
        return;
      }
      const delayDone = !deadline || Date.now() >= deadline;
      const gateDone = !waitForFile || fs.existsSync(waitForFile);
      if (delayDone && gateDone) {
        finish(false);
      }
    }, 25);
  });
}

async function executeAction(msgId, sessionId, session, turn, action, cancelState) {
  const type = action?.type || 'no_submit';

  if (type === 'request_permission') {
    const toolCallId = String(action.toolCallId || `tc-perm-${turn}`);
    const title = String(action.title || 'Run privileged shell command');
    const kind = String(action.kind || 'execute');
    const rawInput = action.rawInput && typeof action.rawInput === 'object'
      ? action.rawInput
      : { command: String(action.command || 'deploy --prod') };
    const options = Array.isArray(action.options) && action.options.length > 0
      ? action.options
      : [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ];
    trace('permission_requested', { sessionId, turn, toolCallId, title, kind });
    const resp = await callClient(
      'session/request_permission',
      {
        sessionId,
        toolCall: { toolCallId, title, kind, rawInput },
        options,
      },
      cancelState
    );
    const selectedOptionId =
      resp?.result &&
      typeof resp.result === 'object' &&
      resp.result.outcome &&
      resp.result.outcome.outcome === 'selected'
        ? String(resp.result.outcome.optionId || '')
        : '';
    const approved = selectedOptionId.startsWith('allow');
    trace('permission_answered', {
      sessionId,
      turn,
      toolCallId,
      approved,
      optionId: selectedOptionId,
      error: resp?.error?.message || '',
    });
    if (cancelState.cancelled) {
      reply(msgId, { stopReason: 'cancelled' });
      return;
    }
    if (approved) {
      const nextAction = action.onAllow || {
        type: 'submit_result',
        summary: `Completed after human approved ${title}.`,
      };
      await executeAction(msgId, sessionId, session, turn, nextAction, cancelState);
      return;
    }
    const denyAction = action.onDeny || {
      type: 'no_submit',
      text: `Permission declined for ${title}.`,
    };
    await executeAction(msgId, sessionId, session, turn, denyAction, cancelState);
    return;
  }

  if (type === 'slow') {
    if (action.partialText) {
      emitChunk(sessionId, String(action.partialText));
    }
    if (typeof action.touchFile === 'string' && action.touchFile) {
      fs.mkdirSync(path.dirname(action.touchFile), { recursive: true });
      fs.writeFileSync(action.touchFile, `${process.pid}\n`, 'utf8');
    }
    trace('slow_waiting', {
      sessionId,
      turn,
      delayMs: action.delayMs || 0,
      waitForFile: action.waitForFile || '',
    });
    const cancelled = await waitDelayOrGate(action, cancelState);
    if (cancelled) {
      trace('prompt_cancelled', { sessionId, turn });
      reply(msgId, { stopReason: 'cancelled' });
      return;
    }
    const nextAction = action.then || { type: 'no_submit' };
    await executeAction(msgId, sessionId, session, turn, nextAction, cancelState);
    return;
  }

  if (type === 'crash') {
    if (action.partialText) {
      emitChunk(sessionId, String(action.partialText));
    }
    if (action.delayMs > 0) {
      await waitDelayOrGate({ delayMs: action.delayMs }, cancelState);
    }
    const exitCode = Number.isInteger(action.exitCode) ? action.exitCode : 137;
    trace('crashing', { sessionId, turn, exitCode });
    process.exit(exitCode);
  }

  if (type === 'error') {
    const message = String(action.message || 'synthetic scripted agent error');
    trace('prompt_error', { sessionId, turn, message });
    fail(msgId, message, Number.isInteger(action.code) ? action.code : -32603, action.data);
    return;
  }

  if (type === 'quota_exhausted') {
    const message = String(
      action.message ||
        'You have hit your usage limit (429 quota_exhausted). Please try again later.'
    );
    trace('quota_exhausted', { sessionId, turn, mode: action.mode || 'rpc_error', message });
    if (action.mode === 'message') {
      emitChunk(sessionId, message);
      reply(msgId, { stopReason: 'end_turn' });
      return;
    }
    fail(
      msgId,
      message,
      Number.isInteger(action.code) ? action.code : -32603,
      { reason: 'quota_exhausted', ...(action.data || {}) }
    );
    return;
  }

  if (type === 'no_submit') {
    const text = String(action.text || 'Completed turn without calling submit_result.');
    emitChunk(sessionId, text);
    trace('no_submit', { sessionId, turn });
    reply(msgId, { stopReason: 'end_turn' });
    return;
  }

  if (type === 'submit_result') {
    writeWorkspaceFiles(session.cwd, action.writeFiles);
    for (const [to, from] of Object.entries(action.copyFiles ?? {})) {
      fs.mkdirSync(path.dirname(path.resolve(session.cwd, to)), { recursive: true });
      fs.copyFileSync(path.resolve(session.cwd, from), path.resolve(session.cwd, to));
    }
    if (action.gitCommitMessage) {
      commitWorkspaceChanges(session.cwd, String(action.gitCommitMessage));
    }
    const toolName = String(action.toolName || 'iteration_submit_result');
    const toolArgs =
      action.toolArgs && typeof action.toolArgs === 'object'
        ? action.toolArgs
        : {
            status: String(action.status || 'succeeded'),
            summary: String(action.summary || 'Task completed by scripted agent.'),
            ...(action.artifacts !== undefined
              ? { artifactsJson: JSON.stringify(action.artifacts) }
              : action.artifactsJson !== undefined
                ? { artifactsJson: String(action.artifactsJson) }
                : {}),
            ...(action.errorMessage !== undefined ? { errorMessage: String(action.errorMessage) } : {}),
            ...(action.receiptId !== undefined ? { receiptId: String(action.receiptId) } : {}),
          };

    try {
      const mcpOutcome = await runMcpSession(session, async ({ request, source }) => {
        const listed = await request('tools/list', {});
        const toolNames = Array.isArray(listed?.tools) ? listed.tools.map((t) => t.name) : [];
        trace('mcp_tools_listed', { sessionId, turn, source, toolNames });

        const callResult = await request('tools/call', {
          name: toolName,
          arguments: toolArgs,
        });
        trace('mcp_tool_called', { sessionId, turn, toolName, toolArgs, callResult });

        let afterToolNames;
        if (action.verifyToolsAfterSubmit) {
          const after = await request('tools/list', {});
          afterToolNames = Array.isArray(after?.tools) ? after.tools.map((t) => t.name) : [];
          trace('mcp_tools_after_submit', { sessionId, turn, toolNames: afterToolNames });
        }
        return { toolNames, callResult, afterToolNames };
      });

      emitChunk(
        sessionId,
        String(action.text || `Submitted result via ${toolName}: ${toolArgs.summary}`)
      );
      if (typeof action.touchFile === 'string' && action.touchFile) {
        fs.mkdirSync(path.dirname(action.touchFile), { recursive: true });
        fs.writeFileSync(action.touchFile, `${process.pid}\n`, 'utf8');
      }
      trace('submit_result_done', {
        sessionId,
        turn,
        toolName,
        isError: Boolean(mcpOutcome.callResult?.isError),
      });
      reply(msgId, { stopReason: 'end_turn' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      trace('submit_result_failed', { sessionId, turn, message });
      fail(msgId, `scripted submit_result failed: ${message}`);
    }
    return;
  }

  if (type === 'submit_verification') {
    const toolName = String(action.toolName || 'iteration_submit_verification');
    const toolArgs = {
      verdict: String(action.verdict || 'pass'),
      summary: String(action.summary || 'Verified by scripted reviewer.'),
      ...(action.evidence !== undefined
        ? { evidenceJson: JSON.stringify(action.evidence) }
        : action.evidenceJson !== undefined
          ? { evidenceJson: String(action.evidenceJson) }
          : {}),
      ...(action.findings !== undefined
        ? { findingsJson: JSON.stringify(action.findings) }
        : action.findingsJson !== undefined
          ? { findingsJson: String(action.findingsJson) }
          : {}),
      ...(action.requestHumanAccept !== undefined
        ? { requestHumanAccept: Boolean(action.requestHumanAccept) }
        : {}),
      ...(action.humanAcceptReason !== undefined
        ? { humanAcceptReason: String(action.humanAcceptReason) }
        : {}),
      ...(action.verdictId !== undefined ? { verdictId: String(action.verdictId) } : {}),
    };

    try {
      const mcpOutcome = await runMcpSession(session, async ({ request, source }) => {
        const listed = await request('tools/list', {});
        const toolNames = Array.isArray(listed?.tools) ? listed.tools.map((t) => t.name) : [];
        trace('mcp_tools_listed', { sessionId, turn, source, toolNames });

        const callResult = await request('tools/call', {
          name: toolName,
          arguments: toolArgs,
        });
        trace('mcp_tool_called', { sessionId, turn, toolName, toolArgs, callResult });
        return { toolNames, callResult };
      });

      emitChunk(
        sessionId,
        String(action.text || `Submitted verification (${toolArgs.verdict}) via ${toolName}: ${toolArgs.summary}`)
      );
      if (typeof action.touchFile === 'string' && action.touchFile) {
        fs.mkdirSync(path.dirname(action.touchFile), { recursive: true });
        fs.writeFileSync(action.touchFile, `${process.pid}\n`, 'utf8');
      }
      trace('submit_verification_done', {
        sessionId,
        turn,
        toolName,
        verdict: toolArgs.verdict,
        isError: Boolean(mcpOutcome.callResult?.isError),
      });
      reply(msgId, { stopReason: 'end_turn' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      trace('submit_verification_failed', { sessionId, turn, message });
      fail(msgId, `scripted submit_verification failed: ${message}`);
    }
    return;
  }

  fail(msgId, `unknown scripted action type: ${String(type)}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (typeof msg.id === 'number' && !msg.method && pendingClientRequests.has(msg.id)) {
    const waiter = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    waiter.resolve({ result: msg.result, error: msg.error });
    return;
  }

  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
    return;
  }

  if (msg.method === 'session/new') {
    const scenario = readScenario();
    const matched = matchRule(scenario, {
      phase: 'session_new',
      prompt: '',
      turn: 0,
      cwd: msg.params?.cwd || '',
    });
    if (matched?.action?.type === 'error' || matched?.action?.type === 'quota_exhausted') {
      const message = String(matched.action.message || 'synthetic session/new error');
      trace('session_new_error', { ruleId: matched.ruleId, message });
      fail(msg.id, message, -32603, matched.action.data);
      return;
    }
    if (matched?.action?.type === 'crash') {
      trace('session_new_crash', { ruleId: matched.ruleId });
      process.exit(Number.isInteger(matched.action.exitCode) ? matched.action.exitCode : 137);
    }
    const finishSessionNew = () => {
      const sessionId = `${agentId}-${process.pid}-${++sessionSeq}`;
      const cwd = String(msg.params?.cwd || process.cwd());
      const mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      sessions.set(sessionId, { cwd, mcpServers, turnCount: 0 });
      trace('session_new', { sessionId, cwd, mcpServerCount: mcpServers.length });
      reply(msg.id, { sessionId });
    };
    if (matched?.action?.type === 'slow') {
      if (typeof matched.action.touchFile === 'string' && matched.action.touchFile) {
        fs.mkdirSync(path.dirname(matched.action.touchFile), { recursive: true });
        fs.writeFileSync(matched.action.touchFile, `${process.pid}\n`, 'utf8');
      }
      trace('session_new_slow_waiting', {
        ruleId: matched.ruleId,
        delayMs: matched.action.delayMs || 0,
        waitForFile: matched.action.waitForFile || '',
      });
      void waitDelayOrGate(matched.action, { cancelled: false }).then(() => finishSessionNew());
      return;
    }
    finishSessionNew();
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = String(msg.params?.sessionId || '');
    const session = sessions.get(sessionId) || { cwd: process.cwd(), mcpServers: [], turnCount: 0 };
    session.turnCount += 1;
    const turn = session.turnCount;
    const prompt = extractPromptText(msg.params);
    const scenario = readScenario();
    const matched = matchRule(scenario, {
      phase: 'prompt',
      prompt,
      turn,
      cwd: session.cwd || '',
    });
    const ruleId = matched?.ruleId || 'none';
    const action = matched?.action || { type: 'no_submit' };
    trace('prompt_received', { sessionId, turn, ruleId, actionType: action.type, prompt });

    const cancelState = { cancelled: false };
    activePrompts.set(sessionId, cancelState);
    void executeAction(msg.id, sessionId, session, turn, action, cancelState).finally(() => {
      if (activePrompts.get(sessionId) === cancelState) {
        activePrompts.delete(sessionId);
      }
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    const sessionId = String(msg.params?.sessionId || '');
    const active = activePrompts.get(sessionId);
    if (active) {
      active.cancelled = true;
      active.onCancel?.();
    }
    return;
  }

  if (msg.id !== undefined && msg.method) {
    reply(msg.id, {});
  }
});
