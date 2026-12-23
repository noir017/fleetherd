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
    { conversationId: 'web:t:1', agentId: 'cc', token: 'sess_x', agent: { hostId: 'box', childId: 'p3', def: 'abc', carriage: 'c1', state: { sessionId: 'S' } } },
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

  it('carries what the parents are owed, and keeps it when the hosts have stopped waiting', () => {
    const at = { platform: 'web', address: { channel: 'main', thread: 'p1' } };
    const delegation = {
      owed: ['web#main#c1'],
      said: [{ id: 'web#main#c1', said: { text: 'use the other API', total: 17, attachments: [], moreAttachments: 0, turns: [2], unnumbered: false } }],
      readTurn: [{ id: 'web#main#c2', turn: 4 }],
      updates: [{ key: 'web#main#p1', at, children: ['web#main#c2'], fromLoop: [] }],
      batches: [{ key: 'web#main#p1', at, startedAt: 5, members: ['web#main#c1', 'web#main#c2'], held: ['web#main#c2'], heldSince: 9 }],
    };
    const dir = makeTempDir('fh-handover-');
    writeHandover(dir, handover({ delegation }));
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)?.delegation).toEqual(delegation);
    writeHandover(dir, handover({ delegation }));
    expect(takeHandover(dir, 'g0123456789ab', 1_000_000 + HANDOVER_WAIT_MS + 1)).toMatchObject({ hosts: {}, conversations: [], delegation });
    writeHandover(dir, handover({ delegation: { ...delegation, owed: [1] } as unknown as Handover['delegation'] }));
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toBeUndefined();
  });

  it('carries the bash runs left on their hosts, and keeps them when the hosts have stopped waiting', () => {
    const runs = [{ task: 'a1b2c3', planned: 900_000, startedAt: 900_100, manual: false, host: 'box', rid: 'r5' }];
    const withRuns = (): Handover => {
      const h = handover({ runs });
      h.hosts.box!.state.runs = ['r5'];
      return h;
    };
    const dir = makeTempDir('fh-handover-');
    writeHandover(dir, withRuns());
    expect(takeHandover(dir, 'g0123456789ab', 1_000_500)).toEqual(withRuns());
    // Too late for the host, which stopped the command: still read, so the run is recorded and wakes.
    writeHandover(dir, withRuns());
    expect(takeHandover(dir, 'g0123456789ab', 1_000_000 + HANDOVER_WAIT_MS + 1)).toMatchObject({ hosts: {}, conversations: [], runs });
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
