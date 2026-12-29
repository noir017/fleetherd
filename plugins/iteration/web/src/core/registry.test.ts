import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { _resetMessagesForTest, normalizeLocale, registerMessages, translate } from './i18n.js';
import {
  _resetRegistriesForTest,
  getPage,
  listDetailActions,
  listListActions,
  listPages,
  listTabs,
  registerDetailAction,
  registerListAction,
  registerPage,
  registerTab,
} from './registry.js';

describe('iteration web self-registration', () => {
  beforeEach(() => {
    _resetRegistriesForTest();
    _resetMessagesForTest();
  });

  it('orders pages and tabs explicitly and rejects duplicates', () => {
    registerPage({ id: 'detail', order: 20, mount: () => ({ dispose() {} }) });
    registerPage({ id: 'list', order: 10, mount: () => ({ dispose() {} }) });
    assert.deepEqual(
      listPages().map((p) => p.id),
      ['list', 'detail'],
    );
    assert.ok(getPage('list'));
    assert.throws(() => registerPage({ id: 'list', order: 5, mount: () => ({ dispose() {} }) }), /duplicate page/);

    registerTab({ id: 'dag', order: 30, labelKey: 'dag.title', mount: () => ({ dispose() {} }) });
    registerTab({ id: 'board', order: 10, labelKey: 'board.title', mount: () => ({ dispose() {} }) });
    assert.deepEqual(
      listTabs().map((t) => t.id),
      ['board', 'dag'],
    );
    assert.throws(
      () => registerTab({ id: 'board', order: 20, labelKey: 'board.title', mount: () => ({ dispose() {} }) }),
      /duplicate tab/,
    );
  });

  it('supports list and detail action self-registration and rejects duplicates', () => {
    registerListAction({ id: 'create', order: 10, build: () => null });
    assert.equal(listListActions().length, 1);
    assert.throws(() => registerListAction({ id: 'create', order: 10, build: () => null }), /duplicate list action/);

    registerDetailAction({ id: 'pause', order: 10, build: () => null });
    assert.equal(listDetailActions().length, 1);
    assert.throws(
      () => registerDetailAction({ id: 'pause', order: 10, build: () => null }),
      /duplicate detail action/,
    );
  });

  it('resolves per-page i18n messages in en and zh-CN with interpolation', () => {
    registerMessages('sample', {
      en: { greet: 'Hello {name}' },
      'zh-CN': { greet: '你好 {name}' },
    });
    assert.equal(normalizeLocale('zh-Hans'), 'zh-CN');
    assert.equal(normalizeLocale('en-US'), 'en');
    assert.equal(translate('zh-CN', 'sample.greet', { name: 'D1a' }), '你好 D1a');
    assert.equal(translate('en', 'sample.greet', { name: 'D1a' }), 'Hello D1a');
    assert.equal(translate('fr', 'sample.greet', { name: 'D1a' }), 'Hello D1a');
    assert.throws(() => registerMessages('sample', { en: {}, 'zh-CN': {} }), /duplicate namespace/);
  });
});
