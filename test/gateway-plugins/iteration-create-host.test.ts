// @vitest-environment jsdom
import { html, render } from 'lit-html';
import { expect, it, vi } from 'vitest';
import '../../plugins/iteration/web/src/i18n/create.js';
import '../../plugins/iteration/web/src/i18n/d2a.js';
import { translate } from '../../plugins/iteration/web/src/core/i18n.js';
import { getPage } from '../../plugins/iteration/web/src/core/registry.js';
import type { PageContext } from '../../plugins/iteration/web/src/core/types.js';
import { defaultDraft, loadDraft, saveDraft } from '../../plugins/iteration/web/src/pages/create.js';

const agents = [
  { agentId: 'worker', host: 'devbox' },
  { agentId: 'review', host: 'devbox' },
  { agentId: 'desktop', host: 'local' },
  { agentId: 'unknown' },
];

it.each(['local', 'server'])('restores a %s draft and targets the selected host for preview and start', async (source) => {
  const draft = defaultDraft();
  draft.host = 'local';
  draft.roles.worker = [{ agentId: 'worker' }];
  draft.roles.reviewer = [{ agentId: 'review' }];
  if (source === 'local') saveDraft(draft);

  const container = document.createElement('div');
  const call = vi.fn(async (method: string, params?: { host: string }) => {
    if (method === 'ui.create.meta') {
      return { agents, templates: [{ id: 'checklist', enabled: true }], draft: source === 'server' ? draft : null };
    }
    if (method === 'ui.create.preview') {
      // A permissive preview exercises the page's own guards.
      return { valid: true, summary: { host: params?.host || 'local', agents: [] }, issues: [] };
    }
    if (method === 'ui.create.start') return { iterationId: 'iter-1' };
  });
  const navigate = vi.fn();
  const handle = await getPage('create')!.mount({
    sdk: { call } as unknown as PageContext['sdk'],
    ui: {
      html, render, showToast: vi.fn(),
      renderTag: ({ label }: { label: string }) => label,
      renderNotice: ({ message }: { message: string }) => message,
    } as unknown as PageContext['ui'],
    container, locale: 'en', route: { page: 'create' }, navigate,
    t: (key, vars) => translate('en', key, vars),
    recordCursor: vi.fn(), onPush: vi.fn(),
  });
  const start = () => container.querySelector<HTMLButtonElement>('.iter-start-btn')!;
  const remove = (role: string) =>
    container.querySelector<HTMLButtonElement>(`[data-role="${role}"] li:last-child .iter-role-actions button:last-child`)!.click();
  const select = (role: string, id: string) => {
    const input = container.querySelector<HTMLSelectElement>(`[data-role="${role}"] select`)!;
    input.value = id;
    input.dispatchEvent(new Event('change'));
  };
  try {
    await vi.waitFor(() => expect(start().disabled).toBe(false));
    expect(call.mock.calls.filter(([name]) => name === 'ui.create.preview').map(([, p]) => p?.host)).toEqual(['devbox']);
    expect(loadDraft().draft.host).toBe('devbox');
    expect(container.querySelector('[data-testid="summary-host"]')?.textContent).toContain('devbox (Remote)');

    for (const role of ['worker', 'reviewer', 'manager']) {
      for (const id of ['unknown', 'desktop']) {
        select(role, id);
        await Promise.resolve();
        expect(start().disabled, role + ' ' + id).toBe(true);
        start().dispatchEvent(new MouseEvent('click'));
        expect(call).not.toHaveBeenCalledWith('ui.create.start', expect.anything());
        remove(role);
      }
    }
    if (source === 'local') {
      remove('worker');
      expect(start().disabled).toBe(true);
      select('worker', 'desktop');
      expect(start().disabled).toBe(true);
      remove('reviewer');
      select('reviewer', 'desktop');
    }
    const host = source === 'local' ? 'local' : 'devbox';
    await vi.waitFor(() => expect(start().disabled).toBe(false));
    expect(call).toHaveBeenLastCalledWith('ui.create.preview', expect.objectContaining({ host }));
    start().click();
    expect(call).toHaveBeenLastCalledWith('ui.create.start', expect.objectContaining({ host }));
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ page: 'detail', iterationId: 'iter-1' }));
  } finally {
    handle.dispose();
    localStorage.clear();
  }
});
