import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { HistoryStore } from './store.js';

const dirs: string[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-rewind-hist-'));
  dirs.push(dir);
  return path.join(dir, 'history.db');
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('HistoryStore rewind & truncated fork', () => {
  it('migrates an older turns table idempotently and refuses pre-upgrade turns without anchors', () => {
    const file = tempDb();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (f: string) => { exec(s: string): void; close(): void };
    };
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        agent TEXT NOT NULL DEFAULT '',
        host TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'normal',
        started_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL
      );
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        agent TEXT NOT NULL DEFAULT '',
        generation INTEGER NOT NULL DEFAULT 0,
        trigger TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT,
        detail TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO sessions (key, platform, title, agent, host, cwd, kind, started_at, last_at)
      VALUES ('web#main#a1b2c3d4', 'web', 'old', 'cc', 'myhost', '/home/me/projects', 'normal', 1000, 2000);
      INSERT INTO turns (session_id, seq, agent, generation, trigger, started_at, ended_at, outcome, detail)
      VALUES (1, 1, 'cc', 0, 'person', 1000, 1500, 'done', ''),
             (1, 2, 'cc', 0, 'person', 1600, 2000, 'done', '');
    `);
    raw.close();

    const store = new HistoryStore(file);
    try {
      // Turn 1 (first in generation) is still clearable, turn 2 cannot rewind because turn 1 has no anchor.
      expect(store.planRewind('web#main#a1b2c3d4', 1, 0)).toMatchObject({ ok: true, kind: 'clear', turn: 1 });
      expect(store.planRewind('web#main#a1b2c3d4', 2, 0)).toEqual({ ok: false, reason: 'no-anchor', prevTurn: 1 });
      expect(store.forkPointForTurn('web#main#a1b2c3d4', 1, 0)).toEqual({ ok: false, reason: 'no-anchor' });
    } finally {
      store.close();
    }
    // Opening a second time is idempotent.
    const again = new HistoryStore(file);
    expect(again.available).toBe(true);
    again.close();
  });

  it('records anchors with 1-based fingerprint occurrence, plans rewinds, and filters rolled-back turns from reads', () => {
    const store = new HistoryStore(tempDb());
    try {
      const key = 'web#main#11223344';
      const sid = store.session({ key, platform: 'web', agent: 'cc', host: 'myhost', cwd: '/home/me/projects', at: 1000 })!;

      const t1 = store.startTurn(sid, { agent: 'cc', generation: 0, trigger: 'person', at: 1000 })!;
      store.message(sid, { ts: 1001, role: 'user', kind: 'normal', text: 'first prompt', turn: t1 });
      store.message(sid, { ts: 1002, role: 'agent', kind: 'normal', text: 'OK', turn: t1 });
      store.endTurn(t1, { outcome: 'done', at: 1003, anchor: { messageId: 'msg_1', sha256: 'sha256:aaaa' } });

      const t2 = store.startTurn(sid, { agent: 'cc', generation: 0, trigger: 'person', at: 2000 })!;
      store.message(sid, { ts: 2001, role: 'user', kind: 'normal', text: 'second prompt\n[attachments: a.png]', turn: t2 });
      store.message(sid, { ts: 2002, role: 'user', kind: 'normal', text: 'steered follow-up', turn: t2 });
      store.message(sid, { ts: 2003, role: 'agent', kind: 'normal', text: 'OK', turn: t2 });
      store.endTurn(t2, { outcome: 'done', at: 2004, anchor: { messageId: 'msg_2', sha256: 'sha256:aaaa' } });

      const t3 = store.startTurn(sid, { agent: 'cc', generation: 0, trigger: 'person', at: 3000 })!;
      store.message(sid, { ts: 3001, role: 'user', kind: 'normal', text: 'third prompt', turn: t3 });
      store.message(sid, { ts: 3002, role: 'agent', kind: 'normal', text: 'third reply', turn: t3 });
      store.endTurn(t3, { outcome: 'done', at: 3003, anchor: { messageId: 'msg_3', sha256: 'sha256:bbbb' } });

      // Turn 2's anchor has occurrence=2 because turn 1 had the same sha256.
      expect(store.forkPointForTurn(key, 2, 0)).toEqual({
        ok: true,
        turn: 2,
        anchor: { messageId: 'msg_2', sha256: 'sha256:aaaa', occurrence: 2 },
      });

      // Rewinding to before turn 2 uses turn 1's anchor and collects both user prompts from turn 2.
      expect(store.planRewind(key, 2, 0)).toEqual({
        ok: true,
        kind: 'truncate',
        turn: 2,
        generation: 0,
        prevTurn: 1,
        anchor: { messageId: 'msg_1', sha256: 'sha256:aaaa', occurrence: 1 },
        userText: 'second prompt\nsteered follow-up',
      });

      // Soft-mark turns >= 2 as rolled back.
      expect(store.markTurnsRolledBack(key, 0, 2, 4000)).toBe(2);

      // Rolled-back turns are excluded from rewind, fork, turnRecord, read, list, --since, and search.
      expect(store.planRewind(key, 2, 0)).toEqual({ ok: false, reason: 'already-rolled-back' });
      expect(store.forkPointForTurn(key, 3, 0)).toEqual({ ok: false, reason: 'already-rolled-back' });
      expect(store.turnRecord(key, 'last')?.turn).toBe(1);
      const readAfter = store.read(key);
      expect(readAfter.messages.map((m) => m.text)).toEqual(['first prompt', 'OK']);
      expect(readAfter.session.messages).toBe(2);
      expect(store.list({ all: true }).find((s) => s.key === key)?.messages).toBe(2);
      // Message id 3 belongs to rolled-back turn 2 and must be rejected as a --since cursor.
      expect(() => store.read(key, { since: 3 })).toThrow(/not in conversation/);
      expect(store.search('third')).toEqual([]);

      // Next turn continues seq at 4 and can still rewind to before turn 4 using turn 1's anchor.
      const t4 = store.startTurn(sid, { agent: 'cc', generation: 0, trigger: 'person', at: 5000 })!;
      expect(store.turnSeq(t4)).toBe(4);
      store.message(sid, { ts: 5001, role: 'user', kind: 'normal', text: 'retry second', turn: t4 });
      store.endTurn(t4, { outcome: 'done', at: 5002, anchor: { messageId: 'msg_4', sha256: 'sha256:cccc' } });

      expect(store.planRewind(key, 4, 0)).toMatchObject({
        ok: true,
        kind: 'truncate',
        turn: 4,
        prevTurn: 1,
        anchor: { messageId: 'msg_1' },
      });
      expect(store.listRewindableTurns(key, 0).map((r) => r.turn)).toEqual([4, 1]);
    } finally {
      store.close();
    }
  });
});
