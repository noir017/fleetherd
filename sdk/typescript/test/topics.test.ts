import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ERROR_CODES,
  GATEWAY_RESTARTING_REASON,
  ProtocolError,
  isGatewayRestartingError,
  TOPICS_EVENT_SOURCE,
  TOPICS_MANAGE_CAPABILITY,
  TOPICS_METHODS,
  TOPICS_STOP_CAPABILITY,
  TOPICS_STOP_METHODS,
  closeTopic,
  ensureTopic,
  getTopic,
  getTopicTurn,
  listTopics,
  openWorkSession,
  sendTopicMessage,
  setTopicTools,
  setTopicVisibility,
  setTopicStatus,
  controlTopic,
  pauseAllTopics,
  resumeAllTopics,
  resetTopicSession,
  createOrdinaryTopic,
  readTopicMessages,
  deliverTopicMessage,
  getHumanPresence,
  listPendingPermissions,
  decidePermission,
  stopTopic,
  type TopicRpcCaller,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const FIXTURE_PATH = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/topics-manage.json'
);

test('topics-manage fixture matches TypeScript SDK RPC wrappers', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const responses: Record<string, unknown> = {
    [TOPICS_METHODS.ensure]: fixture.ensureResult,
    [TOPICS_METHODS.open]: fixture.openResult,
    [TOPICS_METHODS.send]: fixture.sendResult,
    [TOPICS_METHODS.get]: {
      topic: (fixture.ensureResult as { topic: unknown }).topic,
      latestTurn: fixture.turnDone,
      pendingInbound: [fixture.inboundEvent],
    },
    [TOPICS_METHODS.list]: {
      topics: [(fixture.openResult as { topic: unknown }).topic],
    },
    [TOPICS_METHODS.getTurn]: {
      turn: fixture.turnFailed,
    },
    [TOPICS_METHODS.close]: fixture.closeResult,
    [TOPICS_METHODS.control]: fixture.controlResult,
    [TOPICS_METHODS.pauseAll]: fixture.pauseAllResult,
    [TOPICS_METHODS.resumeAll]: fixture.resumeAllResult,
    [TOPICS_METHODS.reset]: fixture.resetResult,
  };

  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return responses[method] as TResult;
    },
  };

  assert.equal(TOPICS_MANAGE_CAPABILITY, 'topics.manage');
  assert.equal(TOPICS_EVENT_SOURCE, 'gateway.topics');

  const ensured = await ensureTopic(caller, fixture.ensureRequest as Parameters<typeof ensureTopic>[1]);
  assert.equal(ensured.created, true);
  assert.equal(ensured.topic.role, 'primary');

  const opened = await openWorkSession(caller, fixture.openRequest as Parameters<typeof openWorkSession>[1]);
  assert.equal(opened.created, true);
  assert.equal(opened.topic.role, 'work');
  assert.equal(opened.topic.model, 'model-fast');

  const sent = await sendTopicMessage(caller, fixture.sendRequest as Parameters<typeof sendTopicMessage>[1]);
  assert.equal(sent.source, 'user');
  assert.equal(sent.deduplicated, false);
  const sendCall = calls.find((c) => c.method === TOPICS_METHODS.send);
  assert.equal(
    sendCall?.params?.instructions,
    (fixture.sendRequest as { instructions?: string }).instructions
  );
  assert.ok(typeof sendCall?.params?.instructions === 'string' && sendCall.params.instructions.length > 0);

  const got = await getTopic(caller, { topicId: ensured.topic.topicId });
  assert.equal(got.pendingInbound.length, 1);
  assert.equal(got.latestTurn?.status, 'done');

  const listed = await listTopics(caller, { role: 'work' });
  assert.equal(listed.topics.length, 1);

  const turn = await getTopicTurn(caller, { topicId: opened.topic.topicId, turnId: 'turn-003' });
  assert.equal(turn.turn?.status, 'failed');
  assert.equal(turn.turn?.failureReason, 'limit');

  const closed = await closeTopic(caller, fixture.closeRequest as Parameters<typeof closeTopic>[1]);
  assert.equal(closed.closed, true);

  const controlled = await controlTopic(caller, fixture.controlRequest as Parameters<typeof controlTopic>[1]);
  assert.equal(controlled.topic.controlStatus, 'paused');
  assert.equal(controlled.changed, true);

  const pausedAll = await pauseAllTopics(caller, fixture.pauseAllRequest as Parameters<typeof pauseAllTopics>[1]);
  assert.equal(pausedAll.pausedAll, true);

  const resumedAll = await resumeAllTopics(caller, fixture.resumeAllRequest as Parameters<typeof resumeAllTopics>[1]);
  assert.equal(resumedAll.pausedAll, false);

  const reset = await resetTopicSession(caller, fixture.resetRequest as Parameters<typeof resetTopicSession>[1]);
  assert.equal(reset.generation, 1);
  assert.equal(reset.sessionId, 'sess-new-001');

  assert.deepEqual(
    calls.map((c) => c.method),
    [
      TOPICS_METHODS.ensure,
      TOPICS_METHODS.open,
      TOPICS_METHODS.send,
      TOPICS_METHODS.get,
      TOPICS_METHODS.list,
      TOPICS_METHODS.getTurn,
      TOPICS_METHODS.close,
      TOPICS_METHODS.control,
      TOPICS_METHODS.pauseAll,
      TOPICS_METHODS.resumeAll,
      TOPICS_METHODS.reset,
    ]
  );
});

test('topics-manage bound tools fixtures and setTopicTools wrapper', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === TOPICS_METHODS.open) return fixture.openWithToolsResult as TResult;
      if (method === TOPICS_METHODS.setTools) return fixture.setToolsResult as TResult;
      throw new Error(`unexpected method: ${method}`);
    },
  };

  const opened = await openWorkSession(
    caller,
    fixture.openWithToolsRequest as Parameters<typeof openWorkSession>[1]
  );
  assert.deepEqual(opened.topic.tools, ['submit_result', 'report_progress']);

  const updated = await setTopicTools(
    caller,
    fixture.setToolsRequest as Parameters<typeof setTopicTools>[1]
  );
  assert.equal(updated.topicId, 'web:t:main:th-102');
  assert.deepEqual(updated.tools, ['submit_result']);
  assert.deepEqual(
    calls.map((c) => c.method),
    [TOPICS_METHODS.open, TOPICS_METHODS.setTools]
  );
});

test('topics-manage visibility fixtures and setTopicVisibility wrapper', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === TOPICS_METHODS.setVisibility) return fixture.setVisibilityResult as TResult;
      throw new Error(`unexpected method: ${method}`);
    },
  };

  const updated = await setTopicVisibility(
    caller,
    fixture.setVisibilityRequest as Parameters<typeof setTopicVisibility>[1]
  );
  assert.equal(updated.topicId, 'web:t:main:th-101');
  assert.equal(updated.visibility, 'collapsed');
  assert.equal(updated.changed, true);
  assert.deepEqual(
    calls.map((c) => c.method),
    [TOPICS_METHODS.setVisibility]
  );
});

test('topics-manage status fixtures and setTopicStatus wrapper', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === TOPICS_METHODS.setStatus) {
        return (params?.text == null ? fixture.clearStatusResult : fixture.setStatusResult) as TResult;
      }
      throw new Error(`unexpected method: ${method}`);
    },
  };

  const set = await setTopicStatus(
    caller,
    fixture.setStatusRequest as Parameters<typeof setTopicStatus>[1]
  );
  assert.equal(set.topicId, 'web:t:main:th-100');
  assert.equal(set.changed, true);
  assert.equal(set.status?.text, '30/32 · 2 waiting for you');
  assert.equal(set.status?.tone, 'warn');

  const cleared = await setTopicStatus(
    caller,
    fixture.clearStatusRequest as Parameters<typeof setTopicStatus>[1]
  );
  assert.equal(cleared.topicId, 'web:t:main:th-100');
  assert.equal(cleared.changed, true);
  assert.equal(cleared.status, undefined);

  assert.deepEqual(
    calls.map((c) => c.method),
    [TOPICS_METHODS.setStatus, TOPICS_METHODS.setStatus]
  );
});

test('topics-manage tells how many background tasks an agent has left', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const caller: TopicRpcCaller = {
    async request<TResult>(): Promise<TResult> {
      return fixture.waitingOnCommandResult as TResult;
    },
  };
  const got = await getTopic(caller, { topicId: 'web:t:main:th-101' });
  assert.equal(got.topic.backgroundTasks, 1);
  assert.equal(got.latestTurn?.backgroundTasks, 1);
});

test('topics-manage full reply fixtures and getTopicTurn parameters', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const results = [
    fixture.getTurnFullReplyCompleteResult,
    fixture.getTurnFullReplyEmptyResult,
    fixture.getTurnFullReplyTruncatedResult,
    fixture.getTurnFullReplyUnavailableResult,
  ];
  let idx = 0;
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return results[idx++] as TResult;
    },
  };

  const complete = await getTopicTurn(
    caller,
    fixture.getTurnFullReplyRequest as Parameters<typeof getTopicTurn>[1]
  );
  assert.equal(complete.fullReplyStatus, 'complete');
  assert.equal(complete.fullReply, 'Full reply from history.');
  assert.deepEqual(calls[0]?.params, {
    topicId: 'web:t:main:th-101',
    turnSeq: 1,
    includeFullReply: true,
  });

  const empty = await getTopicTurn(caller, { topicId: 'web:t:main:th-101', turnSeq: 2, includeFullReply: true });
  assert.equal(empty.fullReplyStatus, 'empty');
  assert.equal(empty.fullReply, '');

  const truncated = await getTopicTurn(caller, { topicId: 'web:t:main:th-101', turnSeq: 3, includeFullReply: true });
  assert.equal(truncated.fullReplyStatus, 'truncated');
  assert.equal(typeof truncated.fullReply, 'string');

  const unavailable = await getTopicTurn(caller, { topicId: 'web:t:main:th-101', turnId: 'turn-old', includeFullReply: true });
  assert.equal(unavailable.fullReplyStatus, 'unavailable');
  assert.equal(unavailable.fullReply, undefined);
  assert.equal(unavailable.turn, undefined);
});

test('topics-manage ordinary topic creation, incremental read, and cross-session delivery fixtures', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const results = [
    fixture.createOrdinaryResult,
    fixture.readMessagesResult,
    fixture.deliverResult,
  ];
  let idx = 0;
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return results[idx++] as TResult;
    },
  };

  const created = await createOrdinaryTopic(
    caller,
    fixture.createOrdinaryRequest as Parameters<typeof createOrdinaryTopic>[1]
  );
  assert.equal(calls[0]?.method, TOPICS_METHODS.createOrdinary);
  assert.equal(created.agentId, 'worker-default');
  assert.equal(created.link, '?t=th-201');

  const read = await readTopicMessages(
    caller,
    fixture.readMessagesRequest as Parameters<typeof readTopicMessages>[1]
  );
  assert.equal(calls[1]?.method, TOPICS_METHODS.readMessages);
  assert.equal(read.nextMessageId, 11);
  assert.equal(read.messages.length, 1);

  const delivered = await deliverTopicMessage(
    caller,
    fixture.deliverRequest as Parameters<typeof deliverTopicMessage>[1]
  );
  assert.equal(calls[2]?.method, TOPICS_METHODS.deliver);
  assert.equal(delivered.status, 'queued');
  assert.equal(delivered.workId, 'work-101');
});

test('topics-manage presence and permission decision fixtures', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const results = [
    fixture.presenceResult,
    fixture.permissionsResult,
    fixture.permissionDecideResult,
  ];
  let idx = 0;
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return results[idx++] as TResult;
    },
  };

  const presence = await getHumanPresence(
    caller,
    fixture.presenceRequest as Parameters<typeof getHumanPresence>[1]
  );
  assert.equal(calls[0]?.method, TOPICS_METHODS.presence);
  assert.equal(presence.known, true);
  assert.equal(presence.offline, true);

  const pending = await listPendingPermissions(
    caller,
    fixture.permissionsRequest as Parameters<typeof listPendingPermissions>[1]
  );
  assert.equal(calls[1]?.method, TOPICS_METHODS.permissions);
  assert.equal(pending.permissions.length, 1);
  assert.equal(pending.permissions[0]?.options.length, 2);

  const decided = await decidePermission(
    caller,
    fixture.permissionDecideRequest as Parameters<typeof decidePermission>[1]
  );
  assert.equal(calls[2]?.method, TOPICS_METHODS.permissionDecide);
  assert.equal(decided.ok, true);
  assert.equal(decided.outcome, 'settled');
});

test('topics-manage list pagination fixture', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return fixture.listResult as TResult;
    },
  };

  const res = await listTopics(
    caller,
    fixture.listRequest as Parameters<typeof listTopics>[1]
  );
  assert.equal(calls[0]?.method, TOPICS_METHODS.list);
  assert.deepEqual(calls[0]?.params, {
    includeOrdinary: true,
    limit: 100,
    cursor: 'web:t:main:th-100',
  });
  assert.equal(res.topics.length, 1);
  assert.equal(res.nextCursor, 'web:t:main:th-101');
});

test('topics-stop fixture matches TypeScript SDK stopTopic wrapper', async () => {
  const stopFixturePath = path.join(
    REPO_ROOT,
    'protocol/gateway-plugins/v1/payloads/topics-stop.json'
  );
  const fixture = JSON.parse(fs.readFileSync(stopFixturePath, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let callIdx = 0;
  const caller: TopicRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return (callIdx++ === 0 ? fixture.stopResultStopped : fixture.stopResultIdle) as TResult;
    },
  };

  assert.equal(TOPICS_STOP_CAPABILITY, 'topics.stop');
  assert.equal(TOPICS_STOP_METHODS.stop, 'topics.stop');

  const stopped = await stopTopic(
    caller,
    fixture.stopBySessionRequest as Parameters<typeof stopTopic>[1]
  );
  assert.equal(calls[0]?.method, TOPICS_STOP_METHODS.stop);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.subAgentsStopped, 1);

  const idle = await stopTopic(
    caller,
    fixture.stopByCardRequest as Parameters<typeof stopTopic>[1]
  );
  assert.equal(calls[1]?.method, TOPICS_STOP_METHODS.stop);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.stopped, false);
});

test('isGatewayRestartingError recognizes gatewayRestartingError fixture and rejects non-matching errors', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as {
    gatewayRestartingError: { code: number; message: string; data: { reason: string } };
  };
  const fromFixture = new ProtocolError(
    fixture.gatewayRestartingError.code,
    fixture.gatewayRestartingError.message,
    fixture.gatewayRestartingError.data
  );
  assert.equal(fixture.gatewayRestartingError.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(fixture.gatewayRestartingError.data.reason, GATEWAY_RESTARTING_REASON);
  assert.equal(isGatewayRestartingError(fromFixture), true);
  assert.equal(
    isGatewayRestartingError(
      new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'the gateway is restarting', {
        reason: GATEWAY_RESTARTING_REASON,
      })
    ),
    false
  );
  assert.equal(
    isGatewayRestartingError(
      new ProtocolError(ERROR_CODES.INTERNAL_ERROR, 'offline', { reason: 'host_offline' })
    ),
    false
  );
  assert.equal(isGatewayRestartingError(new Error('the gateway is restarting')), false);
});
