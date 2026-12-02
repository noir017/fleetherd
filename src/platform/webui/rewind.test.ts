import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TopicStore, WebRoom } from './room.js';

const dirs: string[] = [];

function makeRoom() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-webui-rewind-'));
  dirs.push(dir);
  const topics = new TopicStore(path.join(dir, 'topics.json'));
  const room = new WebRoom(
    { id: 'web', type: 'webui', token: 'test-token-12345678' } as ConstructorParameters<typeof WebRoom>[0],
    topics
  );
  const topic = room.createTopic('Rewind Test');
  return { room, topic };
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('WebRoom rewind support', () => {
  it('marks rewindTurn on own messages, truncates from fromKey onward, and emits rewound SSE event', () => {
    const { room, topic } = makeRoom();
    const events: Array<{ id: string; ev: Record<string, unknown> }> = [];
    room.subscribe(topic.id, (id, ev) => {
      events.push({ id, ev: ev as unknown as Record<string, unknown> });
    });

    const u1 = room.post(topic.id, { own: true, html: '<div class="raw">first</div>' }, 'first');
    room.markRewindTurn(topic.id, u1.id, 1);
    room.post(topic.id, { own: false, html: '<p>reply 1</p>' }, 'reply 1');

    const u2 = room.post(topic.id, { own: true, html: '<div class="raw">second</div>' }, 'second');
    room.markRewindTurn(topic.id, u2.id, 2);
    room.post(topic.id, { own: false, html: '<p>reply 2</p>' }, 'reply 2');
    room.post(topic.id, { own: true, html: '<div class="raw">/rewind 2</div>' }, '/rewind 2');

    const beforeSnap = room.snapshot(topic.id)!;
    expect(beforeSnap.messages.find((m) => m.id === u1.id)?.rewindTurn).toBe(1);
    expect(beforeSnap.messages.find((m) => m.id === u2.id)?.rewindTurn).toBe(2);

    const lastBefore = beforeSnap.last;
    expect(room.rewindTopic(topic.id, 2, 'second')).toBe(true);

    const rewoundEv = events.find((e) => e.ev.t === 'rewound')?.ev;
    expect(rewoundEv).toEqual({
      t: 'rewound',
      topic: topic.id,
      fromKey: `${beforeSnap.epoch}:${u2.id}`,
      turn: 2,
      text: 'second',
    });

    const afterSnap = room.snapshot(topic.id)!;
    expect(afterSnap.messages.map((m) => m.id)).toEqual([u1.id, beforeSnap.messages[1]!.id]);

    // Delta since before rewind falls back to full snapshot (delta is undefined).
    const resync = room.snapshot(topic.id, lastBefore)!;
    expect(resync.delta).toBeUndefined();
    expect(resync.messages.map((m) => m.id)).toEqual([u1.id, beforeSnap.messages[1]!.id]);

    // Clearing rewind turns strips rewindTurn from remaining messages.
    room.clearRewindTurns(topic.id);
    expect(room.snapshot(topic.id)!.messages.find((m) => m.id === u1.id)?.rewindTurn).toBeUndefined();
  });
});
