import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { HANDOVER_FILE, HANDOVER_WAIT_MS, takeHandover, writeHandover, type Handover } from './handover.js';

const makeTempDir = useTempDirs();

const handover = (over: Partial<Handover> = {}): Handover => ({
  v: 1,
  at: 1_000_000,
  ns: 'g0123456789ab',
  hosts: {
    box: {
      key: '["me@box","",""]',
      state: {
        epoch: 'e1',
        link: { sendSeq: 4, recv: 9, unacked: [{ seq: 4, frame: 'AAAA' }] },
        seq: 7,
        children: [{ id: 'p3', pid: 42, tail: 'cGFy' }],
        clis: [{ cid: 'c2', argv: ['mcp'], cwd: '/w', token: 'sess_x', env: {} }],
      },
    },
  },
  conversations: [
    { conversationId: 'web:t:1', agentId: 'cc', token: 'sess_x', agent: { hostId: 'box', childId: 'p3', def: 'abc', state: { sessionId: 'S' } } },
  ],
  ...over,
});

describe('handover.json', () => {
  it('is read back once, then gone, and owner-only while it exists', () => {
    const dir = makeTempDir('fh-handover-');
    writeHandover(dir, handover());
    expect(fs.statSync(path.join(dir, HANDOVER_FILE)).mode & 0o777).toBe(0o600);
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toEqual(handover());
    expect(fs.existsSync(path.join(dir, HANDOVER_FILE))).toBe(false);
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toBeUndefined();
  });

  it('is ignored — and still removed — when it is another gateway\'s, too old, or not a handover', () => {
    const dir = makeTempDir('fh-handover-');
    writeHandover(dir, handover());
    expect(takeHandover(dir, 'gffffffffffff', 1_000_500)).toBeUndefined();
    writeHandover(dir, handover());
    expect(takeHandover(dir, 'g0123456789ab', 1_000_000 + HANDOVER_WAIT_MS + 1)).toBeUndefined();
    fs.writeFileSync(path.join(dir, HANDOVER_FILE), '{"v":2}');
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toBeUndefined();
    fs.writeFileSync(path.join(dir, HANDOVER_FILE), 'not json');
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, HANDOVER_FILE))).toBe(false);
  });
});
