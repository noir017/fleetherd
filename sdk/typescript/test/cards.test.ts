import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CARDS_EVENT_SOURCE,
  CARDS_METHODS,
  CARD_EVENT_TYPES,
  UI_CARDS_CAPABILITY,
  closeCard,
  getCard,
  listCards,
  postCard,
  updateCard,
  type CardActionEventData,
  type CardCancelledEventData,
  type CardRpcCaller,
  type CardSubmittedEventData,
} from '../src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const FIXTURE_PATH = path.join(
  REPO_ROOT,
  'protocol/gateway-plugins/v1/payloads/ui-cards.json'
);

test('ui-cards fixture matches TypeScript SDK RPC wrappers and event types', async () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const card = (fixture.postResult as { card: unknown }).card;
  const responses: Record<string, unknown> = {
    [CARDS_METHODS.post]: fixture.postResult,
    [CARDS_METHODS.update]: { card },
    [CARDS_METHODS.close]: { card },
    [CARDS_METHODS.get]: { card },
    [CARDS_METHODS.list]: { cards: [card] },
  };

  const caller: CardRpcCaller = {
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      calls.push({ method, ...(params ? { params } : {}) });
      return responses[method] as TResult;
    },
  };

  assert.equal(UI_CARDS_CAPABILITY, 'ui.cards');
  assert.equal(CARDS_EVENT_SOURCE, 'gateway.cards');
  assert.equal(CARD_EVENT_TYPES.action, 'card.action');
  assert.equal(CARD_EVENT_TYPES.submitted, 'card.submitted');
  assert.equal(CARD_EVENT_TYPES.cancelled, 'card.cancelled');

  const posted = await postCard(caller, fixture.postRequest as Parameters<typeof postCard>[1]);
  assert.equal(posted.created, true);
  assert.equal(posted.card.cardKey, 'release-approval-42');

  await postCard(caller, fixture.postFormRequest as Parameters<typeof postCard>[1]);
  await postCard(caller, fixture.postLocalizedRequest as Parameters<typeof postCard>[1]);
  assert.deepEqual(calls.at(-1)?.params?.title, { default: 'Sign-in needed', 'zh-CN': '需要登录' });
  await updateCard(caller, fixture.updateRequest as Parameters<typeof updateCard>[1]);
  await closeCard(caller, fixture.closeRequest as Parameters<typeof closeCard>[1]);
  const got = await getCard(caller, { cardId: posted.card.cardId });
  assert.equal(got.card.cardId, posted.card.cardId);
  const listed = await listCards(caller, { topicId: posted.card.topicId, state: 'open' });
  assert.equal(listed.cards.length, 1);

  const actionEv = fixture.actionEvent as CardActionEventData;
  assert.equal(actionEv.actionId, 'approve');
  const submittedEv = fixture.submittedEvent as CardSubmittedEventData;
  assert.equal(submittedEv.values.version, '2.1.0');
  const cancelledEv = fixture.cancelledEvent as CardCancelledEventData;
  assert.equal(cancelledEv.actor.userId, 'operator');
  assert.equal(calls.length, 7);
});
