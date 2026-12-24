import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory } from './agent.js';
import { Daemon } from './daemon.js';
import { IterateService } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';

/** What a gateway process does about iterations as it starts, and when. */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iterate-start-'));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a gateway that starts', () => {
  it('does the clearings a restart got in the way of before any platform takes a message, and after taking its agents back', async () => {
    vi.stubEnv('FLEETHERD_CONFIG_DIR', dir);
    const order: string[] = [];
    const platform = (id: string): PlatformAdapter =>
      ({
        platformType: 'webui',
        capabilities: {},
        onMessage: () => void order.push(`${id} listens`),
        onButton: () => {},
        onCommand: () => {},
        start: async () => {
          order.push(`${id} starts`);
          if (id === 'b') throw new Error('far enough');
        },
      }) as unknown as PlatformAdapter;
    const config = parseConfig({ platforms: { web: { type: 'webui', token: 'a-secret-of-some-length-0123' } }, agents: [{ id: 'cc', harness: 'claude' }], routing: { default: 'cc' } });
    const agents = { getOrCreate: () => { throw new Error('no agent here'); }, peek: () => undefined, dispose: () => {} } as unknown as AgentFactory;
    vi.spyOn(IterateService.prototype, 'clearAsked').mockImplementation(() => void order.push('clearings'));
    const daemon = new Daemon(config, new Map([['a', platform('a')], ['b', platform('b')]]), agents, path.join(dir, 's.sock'), undefined, undefined, undefined, undefined, new IterateStore(path.join(dir, 'iterate')));
    const back = vi.spyOn(daemon as unknown as { takeBackHandedOver(): void }, 'takeBackHandedOver').mockImplementation(() => void order.push('agents back'));
    await expect(daemon.run()).rejects.toThrow('far enough');
    expect(back).toHaveBeenCalledOnce();
    expect(order).toEqual(['agents back', 'a listens', 'b listens', 'clearings', 'a starts', 'b starts']);
  });
});
