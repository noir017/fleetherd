import { describe, expect, it } from 'vitest';
import { useWorlds, World } from './iterate-world.test-helpers.js';

useWorlds();

describe('who may be one of the three', () => {
  it('is no private agent, neither when it is set up nor later, and the page is told the same as a command', async () => {
    const w = new World();
    w.config.agents.push({ ...w.config.agents[0]!, id: 'secret', private: true });
    const secret = { follow: false, agent: 'secret' } as const;
    const refused = { ok: false, error: expect.stringMatching(/worker: "secret" is a private agent/) };
    expect(await w.panel.create({ dir: w.dir, direction: 'x', roles: { worker: secret } })).toEqual(refused);
    expect(w.service.deps.store.list()).toEqual([]);
    await w.create();
    expect(await w.panel.edit(w.id, { name: 'other', roles: { worker: secret } })).toEqual(refused);
    expect([w.it.name, w.it.roles.worker]).toEqual(['app', { follow: true }]);
  });
});
