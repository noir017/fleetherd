import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { MessageNotEditableError } from '../../core/outbound-errors.js';
import { PAGE_SIZE, PAGE_SIZE_MAX, WORKDIR_PAGE_SIZE_MAX, resolvePageSize } from '../../core/paging.js';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { KEEP_DOWNLOADS_MS, createWebuiAdapter, diskDownloadStore, diskTranscriptStore, diskUploadStore } from './index.js';
import { historyMessages } from './message-html.js';
import { RoomFilesPanel } from './panels/files.js';
import { RoomGitPanel } from './panels/git.js';
import { CHANNEL, type Kept } from './room.js';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../adapter.js';
import { StateFile } from '../state-file.js';

let dir = '';
let saved: string | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-adapter-'));
  saved = process.env.FLEETHERD_CONFIG_DIR;
  process.env.FLEETHERD_CONFIG_DIR = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
  else process.env.FLEETHERD_CONFIG_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

function adapter(): PlatformAdapter {
  return createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'webui' });
}

/** The adapter opens one topic on a fresh install; this is how a test gets an address into it. */
async function somewhere(a: PlatformAdapter): Promise<ConversationAddress> {
  const { address } = await a.createThread({ address: { channel: CHANNEL }, messageId: '' }, 'a topic');
  return address;
}

describe('webui adapter: what it says it can do', () => {
  it('declares topics, and that they can be named', () => {
    const caps = adapter().capabilities;
    expect(caps.thread).toBe(true);
    // A topic here is made from nothing, so a scheduled run with no message can open one — what
    // the daily-session registration gate asks (capabilities.standaloneThread).
    expect(caps.standaloneThread).toBe(true);
    // Only true because a topic IS a lane: `retitleLane` refuses any address without one, so
    // the channel-per-topic alternative would have left this permanently inert.
    expect(caps.renameThread).toBe(true);
  });

  it('declares that only a topic takes a message, which is what it does', async () => {
    const a = adapter();
    expect(a.capabilities.topicOnly).toBe(true);
    await expect(a.sendMessage({ channel: CHANNEL }, 'x')).rejects.toThrow('addresses topics as main/<topic id>');
    const { address } = await a.createThread({ address: { channel: CHANNEL }, messageId: '' }, 'a topic');
    await a.sendMessage(address, 'x');
  });

  it('declares the largest menu page core allows', () => {
    // More than the chat platforms' 12 on purpose: the page lays a menu out as a grid, so a page
    // here costs a fraction of the rows it does there. Equal to the ceiling and not past it, or core
    // would quietly draw a smaller page than this adapter believes it asked for.
    const size = adapter().capabilities.menuPageSize;
    expect(size).toBe(PAGE_SIZE_MAX);
    expect(size).toBeGreaterThan(PAGE_SIZE);
    expect(resolvePageSize(size)).toBe(size);
  });

  it('gives /cd the whole scan on one page, without raising the shared menu size', () => {
    // The two menus are bounded by different things: 24 keeps a page of long model ids to one phone
    // screen, while a list of short directory names only has the scan's 60. A browser scrolls, so
    // paging a workspace it can show at once was cost with no cause.
    const caps = adapter().capabilities;
    expect(caps.workdirPageSize).toBe(WORKDIR_PAGE_SIZE_MAX);
    expect(resolvePageSize(caps.workdirPageSize, WORKDIR_PAGE_SIZE_MAX)).toBe(caps.workdirPageSize);
    expect(caps.menuPageSize).toBe(PAGE_SIZE_MAX);
  });

  it('is handed a form whole: the page draws it as one card', () => {
    expect(adapter().capabilities.forms).toBe(true);
  });

  it('declares itself unpaced so back-to-back turns never wait on chat-platform rate limits', () => {
    // No remote API meters writes here; WebRoom's own hold queue coalesces streaming edits
    // (daemon/paced-adapter.ts).
    expect(adapter().capabilities.unpaced).toBe(true);
  });

  it('says one Send is one message, so a turn does not wait for the rest of it', () => {
    expect(adapter().capabilities.wholeMessages).toBe(true);
  });

  it('claims buttons AND editButtons, without which /model, /cd and /setting degrade to text', () => {
    const caps = adapter().capabilities;
    expect(caps.buttons).toBe(true);
    expect(caps.editButtons).toBe(true);
  });

  it('leaves the per-message edit budget unset, because nothing here refuses an edit', () => {
    expect(adapter().capabilities.maxEditsPerMessage).toBeUndefined();
  });

  it('declares its typing a state, so the pacer never drops the start that lights the dot', () => {
    expect(adapter().capabilities.typingUntilStopped).toBe(true);
  });

  it('asks for whole commands in its tool bubbles, which the page folds itself', () => {
    // Far above the operator default (40), or the page's "Show all" would open a line onto the
    // same cut-off command it was already showing.
    const limit = adapter().capabilities.toolPreviewLimit ?? 0;
    expect(limit).toBeGreaterThanOrEqual(1_000);
    // ...and still under one message, so a single line can never be what seals a bubble.
    expect(limit).toBeLessThan(adapter().capabilities.maxMessageLength);
  });

  it('measures the raw markdown, never the html it renders', () => {
    // maxMessageLength bounds the text the writer is chunking. Measuring the rendered html
    // would make a fenced code block read several times its real size and chop replies at a
    // fraction of the stated limit for no reason.
    const src = '```\nconst a = 1 < 2 && 3 > 2;\n```';
    expect(adapter().measureRendered(src)).toBe(src.length);
  });
});

describe('webui adapter: the daemon\'s panels', () => {
  it('hands the git panel to the room, which is the only place the page can reach it', () => {
    // The adapter's optional member is easy to leave undefined: it type-checks, and the window
    // then answers "This daemon offers no git window" while every other test is green.
    const handed = vi.spyOn(RoomGitPanel.prototype, 'useGitPanel');
    const a = adapter();
    const panel = {
      status: async () => ({ ok: false as const, reason: 'not-git' as const, text: 'no' }),
      file: async () => ({ ok: false as const, text: 'no' }),
      branches: async () => ({ ok: false as const, text: 'no' }),
      log: async () => ({ ok: false as const, reason: 'not-git' as const, text: 'no' }),
      commit: async () => ({ ok: false as const, reason: 'not-git' as const, text: 'no' }),
      commitFile: async () => ({ ok: false as const, text: 'no' }),
    };
    a.workbench?.useGitPanel(panel);
    expect(handed).toHaveBeenCalledWith(panel);
    handed.mockRestore();
  });
});

describe('webui adapter: topics', () => {
  it('opens a topic and returns it as a lane', async () => {
    const a = adapter();
    const address = await somewhere(a);
    // The shape `adapter.ts` documents for a platform whose threads are lanes, and what
    // `--channel main/<id>` parses back to.
    expect(address).toEqual({ channel: CHANNEL, thread: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown as string });
  });

  it('names a topic', async () => {
    const a = adapter();
    const address = await somewhere(a);
    // The string the automatic namer produces (`formatLaneTitle`), which is what actually
    // arrives here in a real turn.
    await expect(a.renameThread(address, '[cc] fix the login timeout')).resolves.toBeUndefined();
  });

  it('deletes a topic for the daemon that opened it, once, and says when there was none', async () => {
    const a = adapter();
    const { address } = await a.createThread({ address: { channel: CHANNEL }, messageId: '' }, 'an iteration');
    expect(a.topics?.removeThread?.(address)).toBe(true);
    expect(a.topics?.hasThread(address)).toBe(false);
    expect(a.topics?.removeThread?.(address)).toBe(false);
    expect(a.topics?.removeThread?.({ channel: 'elsewhere', thread: address.thread! })).toBe(false);
  });

  it('refuses an address that is not one of its topics', async () => {
    const a = adapter();
    // A `--channel` override on a reverse command is how this happens. Posting it into
    // whichever room happened to be first would be the wrong kind of helpful.
    await expect(a.sendMessage({ channel: 'elsewhere', thread: 'x' }, 'x')).rejects.toThrow(/addresses topics as/);
    await expect(a.sendMessage({ channel: CHANNEL }, 'x')).rejects.toThrow(/addresses topics as/);
    await expect(a.sendMessage({ channel: CHANNEL, thread: 'deadbeef' }, 'x')).rejects.toThrow(/no such topic/);
  });

  it('keeps each topic history to itself', async () => {
    const a = adapter();
    const one = await somewhere(a);
    const two = await somewhere(a);
    await a.sendMessage(one, 'in one');
    expect((await a.fetchHistory(one, {})).map((m) => m.content)).toEqual(['in one']);
    expect(await a.fetchHistory(two, {})).toEqual([]);
  });

  it('marks a topic a scheduled run opened, and only that one', async () => {
    // The page reads this flag off the topic list to keep the run out of the switcher and in the
    // panel's Sessions tab; it has to survive in the file, not just in memory.
    const a = adapter();
    const run = await a.createThread({ address: { channel: CHANNEL }, messageId: '' }, '[cc] ⏰ run', { scheduled: true });
    const normal = await somewhere(a);

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'webui-topics-webui.json'), 'utf8')) as Record<
      string,
      { scheduled?: boolean }
    >;
    expect(stored[run.address.thread!]?.scheduled).toBe(true);
    expect(stored[normal.thread!]).not.toHaveProperty('scheduled');
  });

  it('shows a status strip, and refuses one for an address that is not its topic', async () => {
    // The one platform that implements setStatus. It throws on a bad address like every outbound
    // method here; the daemon's status board is what swallows that.
    const a = adapter();
    expect(typeof a.presence?.setStatus).toBe('function');
    const address = await somewhere(a);
    expect(() => a.presence!.setStatus(address, { agent: 'cc' })).not.toThrow();
    expect(() => a.presence!.setStatus({ channel: CHANNEL, thread: 'deadbeef' }, { agent: 'cc' })).toThrow(/no such topic/);
  });
});

describe('webui adapter: outbound', () => {
  it('sends, edits and deletes through one stable ref', async () => {
    const a = adapter();
    const address = await somewhere(a);
    const ref = await a.sendMessage(address, 'hello');
    expect(ref.address).toEqual(address);
    await expect(a.editMessage(ref, 'hello again')).resolves.toBeUndefined();
    await expect(a.deleteMessage(ref)).resolves.toBeUndefined();
    // Deleted, so no longer editable — and it says so in the vocabulary the writers understand.
    await expect(a.editMessage(ref, 'x')).rejects.toBeInstanceOf(MessageNotEditableError);
  });

  it('posts buttons and retires them with an empty list', async () => {
    const a = adapter();
    const address = await somewhere(a);
    const ref = await a.sendButtons(address, 'Pick one', [{ id: 'ask:r:0', label: 'Yes' }]);
    await expect(a.editButtons(ref, 'Pick one\n\nanswered', [])).resolves.toBeUndefined();
  });

  it('marks a dispatch and a report, and renders a report one line per row so the page can fold it', async () => {
    // What `delegation.ts` sends: the card and the task a sub-agent is handed are dispatches; its
    // `[sub-agent updates]` card is a report. The mark has to survive the send, and a report's
    // lines have to reach the page as rows — markdown would merge them into one paragraph and
    // there would be nothing left to fold.
    const a = adapter();
    const address = await somewhere(a);
    await a.sendMessage(address, '**↳ From [Parent](?t=aaaaaaaa)**\n\ndo the thing', { kind: 'dispatch' });
    await a.sendMessage(address, '🔔 a (cc) — finished: done.', { kind: 'report' });
    await a.sendButtons(address, 'wants to start a sub-agent', [{ id: 'ask:r:0', label: 'Start it' }], undefined, {
      kind: 'dispatch',
    });
    // Buttons and a line-based kind together: still rows, so the page never shows a "Show all"
    // over a body that has no `.tl` to open.
    await a.sendButtons(address, '🔔 a (cc) — done.', [{ id: 'ask:r:1', label: 'OK' }], undefined, { kind: 'report' });
    // A subagent's card: rows under the header the page builds its card from, and the series that
    // ties it to the subagent's other messages.
    await a.sendMessage(address, '↳ back end ✓ 2.0s\n💻 Bash: "ls" ✓ 5ms', { kind: 'subagent', series: 'toolu_A' });
    await a.stop();

    const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
    const written = JSON.parse(fs.readFileSync(at, 'utf8')) as Kept[];
    expect(written.map((k) => k.msg.kind)).toEqual(['dispatch', 'report', 'dispatch', 'report', 'subagent']);
    expect(written[4]?.msg.html).toMatch(/^<div class="sa-h" data-st="ok" data-d="2\.0s">back end<\/div><div class="tools"><div class="tl">/);
    // A dispatch is prose (the card, or the task text) and stays markdown; a report is rows.
    expect(written[0]?.msg.html).not.toContain('class="tl"');
    expect(written[1]?.msg.html).toContain('<div class="tools"><div class="tl">');
    expect(written[3]?.msg.html).toContain('<div class="tools"><div class="tl">');
    // And the transcript store carries the kinds across a restart, which is what a reload paints.
    const restored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
    expect(restored.map((k) => k.msg.kind)).toEqual(['dispatch', 'report', 'dispatch', 'report', 'subagent']);
    expect(written.map((k) => k.msg.series)).toEqual([undefined, undefined, undefined, undefined, 'toolu_A']);
    expect(restored.map((k) => k.msg.series)).toEqual([undefined, undefined, undefined, undefined, 'toolu_A']);
  });

  it("keeps how a subagent ended across a restart, though its card never said and its task is long forgotten", async () => {
    const a = adapter();
    const address = await somewhere(a);
    await a.sendMessage(address, '↳ back end\n💻 Bash: "ls"', { kind: 'subagent', series: 'toolu_A' });
    const agent = { id: 'a1', kind: 'agent' as const, name: 'back end', toolCallId: 'toolu_A', startedAt: 1_000, lastAt: 9_000, stoppable: false, hasOutput: false };
    a.presence!.setBackgroundTasks!(address, { tasks: [{ ...agent, state: 'running', holds: true }], settled: [] });
    a.presence!.setBackgroundTasks!(address, { tasks: [], settled: [{ ...agent, state: 'failed', endedAt: 9_000, holds: false }] });
    await a.stop();
    const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
    const kept = () => diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '')?.map((k) => k.msg.subagentEnd);
    expect(kept()).toEqual([{ state: 'failed', ms: 8_000 }]);
    fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace('"state":"failed"', '"state":"<b>"'));
    expect(kept()).toEqual([undefined]);
  });

  it('draws a scheduled task\'s card from its data, keeps its text for a reader, and keeps both across a restart', async () => {
    const a = adapter();
    expect(a.capabilities.scheduleCard).toBe(true);
    const address = await somewhere(a);
    const text = '⏰ Scheduled task registered — `#a1b2c3` **brief**\n• Prompt:\n> morning brief';
    await a.sendMessage(address, text, {
      schedule: {
        verb: 'registered',
        title: 'Scheduled task registered',
        id: 'a1b2c3',
        name: 'brief',
        state: 'active',
        stateLabel: 'active',
        rows: [{ key: 'postsTo', label: 'Posts to', value: '`web:main`' }],
        body: { label: 'Prompt', text: 'morning brief', code: false },
        words: { changes: 'Changed', noChanges: 'Nothing changed — the task is as it was.', changed: 'changed', unchanged: 'unchanged', newText: 'New text' },
        footer: '',
      },
    });
    await a.stop();

    const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
    const written = JSON.parse(fs.readFileSync(at, 'utf8')) as Kept[];
    expect(written[0]?.msg.kind).toBe('schedule');
    expect(written[0]?.msg.html).toMatch(/^<div class="sc" data-v="registered">/);
    // What fetch-messages hands an agent reading the topic back is the card as a chat would say it.
    expect(written[0]?.text).toBe(text);
    const restored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
    expect(restored[0]?.msg).toMatchObject({ kind: 'schedule', html: written[0]?.msg.html });
  });

  it('quotes the message a reply answers', async () => {
    const a = adapter();
    const address = await somewhere(a);
    const target = await a.sendMessage(address, 'the question');
    await expect(a.replyMessage(target, 'the answer')).resolves.toMatchObject({ address });
  });

  it('marks a side answer and names the /btw it replies to, across a restart', async () => {
    // What sendAside (turn-runner.ts) sends: the page pairs the answer with its question by the
    // replied-to id, and takes both out of the transcript.
    const a = adapter();
    const address = await somewhere(a);
    const question = await a.sendMessage(address, '/btw which branch?');
    await a.replyMessage(question, '↪ btw: which branch?\n\nfeat/x', { kind: 'aside' });
    await a.stop();

    const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
    const restored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
    expect(restored[1]?.msg).toMatchObject({ kind: 'aside', quote: { id: question.messageId } });
    // Prose, like any answer.
    expect(restored[1]?.msg.html).toContain('<p>feat/x</p>');
  });

  it('records and persists endedAt on tool bubbles across edits and restarts, leaving legacy rows without it', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-01-01T10:00:00.000Z'));
      const a = adapter();
      const address = await somewhere(a);
      const toolRef = await a.sendMessage(address, '📖 Read: "a.ts"', { kind: 'tools' });
      const replyRef = await a.sendMessage(address, 'hello');
      vi.advanceTimersByTime(7_000);
      await a.editMessage(toolRef, '📖 Read: "a.ts" ✓ 1ms\n💻 Bash: "ls" ✓ 2s');
      await a.stop();

      const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
      const restored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
      const toolMsg = restored.find((k) => k.msg.id === toolRef.messageId)?.msg;
      const replyMsg = restored.find((k) => k.msg.id === replyRef.messageId)?.msg;
      expect(toolMsg?.at).toBe(new Date('2027-01-01T10:00:00.000Z').getTime());
      expect(toolMsg?.endedAt).toBe(new Date('2027-01-01T10:00:07.000Z').getTime());
      expect(replyMsg?.endedAt).toBeUndefined();

      // Legacy message without endedAt loads cleanly without fabricating endedAt.
      const raw = JSON.parse(fs.readFileSync(at, 'utf8')) as Kept[];
      delete raw[0]!.msg.endedAt;
      fs.writeFileSync(at, JSON.stringify(raw));
      const legacyRestored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
      expect(legacyRestored[0]?.msg.endedAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets endedAt on multi-step history tool runs when timestamps span time, without fabricating it on single rows', () => {
    const msgs = historyMessages([
      { id: 1, role: 'tool', kind: 'tool', at: 10_000, text: '📖 Read: "a.ts"' },
      { id: 2, role: 'tool', kind: 'tool', at: 18_000, text: '💻 Bash: "npm test"' },
      { id: 3, role: 'assistant', kind: 'reply', at: 19_000, text: 'done' },
      { id: 4, role: 'tool', kind: 'tool', at: 25_000, text: '[12 tool calls: Bash ×12]' },
    ]);
    expect(msgs[0]).toMatchObject({ kind: 'tools', at: 10_000, endedAt: 18_000 });
    expect(msgs[1]?.endedAt).toBeUndefined();
    expect(msgs[2]).toMatchObject({ kind: 'tools', at: 25_000 });
    expect(msgs[2]?.endedAt).toBeUndefined();
  });

  it('keeps a compaction a compaction through its edit and a restart', async () => {
    const a = adapter();
    const address = await somewhere(a);
    const line = await a.sendMessage(address, 'Compacting the context…', { kind: 'compaction' });
    await a.editMessage(line, 'Context compacted: 369k → 17k');
    await a.stop();
    const restored = diskTranscriptStore(path.join(dir, 'webui-transcripts-webui')).load().get(address.thread ?? '') ?? [];
    expect(restored[0]?.msg).toMatchObject({ kind: 'compaction', html: expect.stringContaining('369k → 17k') });
  });

  it('takes reactions and typing without complaint, since nothing gates them', async () => {
    // The daemon never reads capabilities.reaction or .typing — it calls these unconditionally
    // and swallows failures. So the real obligation is that they are safe to call.
    const a = adapter();
    const address = await somewhere(a);
    const ref = await a.sendMessage(address, 'x');
    await expect(a.addReaction(ref, '👀')).resolves.toBeUndefined();
    await expect(a.removeReaction(ref, '👀')).resolves.toBeUndefined();
    await expect(a.startTyping(address)).resolves.toBeUndefined();
    await expect(a.stopTyping(address)).resolves.toBeUndefined();
  });

  it('publishes a sent file behind a token rather than its path', async () => {
    const a = adapter();
    const address = await somewhere(a);
    const source = path.join(dir, 'report.pdf');
    fs.writeFileSync(source, 'pdf bytes');
    const ref = await a.sendFile(address, { path: source, name: 'report.pdf' });
    expect((await a.fetchHistory(address, {})).some((m) => m.messageId === ref.messageId)).toBe(true);
  });

  it('keeps its own copy of a sent file, so the download outlives the path it came from', async () => {
    // What a remote agent's send-file looks like from here: the daemon fetches the file into a
    // temporary one and removes it as soon as sendFile returns (daemon.ts sendAgentFile).
    const a = adapter();
    const address = await somewhere(a);
    const tmp = fs.mkdtempSync(path.join(dir, 'fleetherd-file-'));
    const source = path.join(tmp, 'pushme.apk');
    fs.writeFileSync(source, 'apk bytes', { mode: 0o644 });
    await a.sendFile(address, { path: source, name: 'pushme.apk' });
    fs.rmSync(tmp, { recursive: true, force: true });
    const kept = path.join(dir, 'webui-uploads-webui');
    const files = fs.readdirSync(kept);
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(kept, files[0]!), 'utf8')).toBe('apk bytes');
  });

  it('fails a send-file whose path cannot be read, instead of publishing a link to nothing', async () => {
    const a = adapter();
    const address = await somewhere(a);
    await expect(a.sendFile(address, { path: path.join(dir, 'nope.pdf') })).rejects.toThrow(/ENOENT/);
    expect((await a.fetchHistory(address, {})).length).toBe(0);
  });

  it('offers the reader for a file it can render, and for no other', async () => {
    const a = adapter();
    const address = await somewhere(a);
    for (const name of ['plan.md', 'report.pdf']) {
      fs.writeFileSync(path.join(dir, name), 'bytes');
      await a.sendFile(address, { path: path.join(dir, name), name });
    }
    // Read back from the transcript `stop` writes: the message as the page was sent it.
    await a.stop();
    const at = path.join(dir, 'webui-transcripts-webui', `${address.thread ?? ''}.json`);
    const written = JSON.parse(fs.readFileSync(at, 'utf8')) as Kept[];
    const [md, pdf] = written.map((k) => k.msg.file);
    expect(md?.view).toBe(md?.url.replace(/^f\//, 'view/'));
    expect(pdf?.name).toBe('report.pdf');
    expect(pdf?.view).toBeUndefined();
    // Not read back from the transcript file: whether the token is still served is the kept
    // download table's to say, and the room puts `view` back once it has (WebRoom.useDownloads).
    const restored = diskTranscriptStore(path.dirname(at)).load().get(address.thread ?? '') ?? [];
    expect(restored[0]?.msg.file).toEqual({ name: 'plan.md', url: md?.url });
  });

  it('accepts all three inbound registrations, including the one it never calls', () => {
    // The daemon wires onMessage/onButton/onCommand on every adapter before starting it, so
    // refusing the slash-interaction one would fail Daemon.run() — even though a slash command
    // reaches this platform as an ordinary message and no interaction is ever emitted.
    const a = adapter();
    expect(() => {
      a.onMessage(() => {});
      a.onButton(() => {});
      a.onCommand(() => {});
    }).not.toThrow();
  });

  it('remembers its topics across a restart', async () => {
    const first = adapter();
    const address = await somewhere(first);
    // A second adapter over the same config dir is what a daemon restart looks like from here.
    await expect(adapter().sendMessage(address, 'still there')).resolves.toBeDefined();
  });
});

describe('webui adapter: where the operator\'s pictures and the agent\'s files are kept', () => {
  it('writes one under a name of its own, readable once `ready` settles, and deletes it on discard', async () => {
    const at = path.join(dir, 'uploads');
    const store = diskUploadStore(at);
    const { path: file, ready } = store.save('../../etc/evil name.PNG', Buffer.from('picture bytes').toString('base64'));
    // The browser's name never becomes a path: only its extension survives, lowercased.
    expect(path.dirname(file)).toBe(at);
    expect(path.basename(file)).toMatch(/^[0-9a-f-]{36}\.png$/);
    await ready;
    expect(fs.readFileSync(file, 'utf8')).toBe('picture bytes');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    store.discard(file);
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(file)).toBe(false);
  });

  it('no longer empties its directory when built: the kept download table decides what stays', async () => {
    const at = path.join(dir, 'uploads');
    const first = diskUploadStore(at);
    const { path: file, ready } = first.save('a.png', 'AAAA');
    await ready;
    diskUploadStore(at);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('writes under a part name and renames once whole, so a killed write never leaves a short file under a kept name', async () => {
    const at = path.join(dir, 'uploads');
    const store = diskUploadStore(at);
    const { path: file, ready } = store.save('shot.png', Buffer.from('picture bytes').toString('base64'));
    // The name the table holds does not exist until the bytes are all there.
    expect(fs.existsSync(file)).toBe(false);
    await ready;
    const source = path.join(dir, 'report.md');
    fs.writeFileSync(source, '# report');
    const copy = await store.copy(source);
    expect(fs.readdirSync(at).sort()).toEqual([path.basename(file), path.basename(copy)].sort());
  });

  it('settles `ready` even when the write fails, so a download waiting on it is answered', async () => {
    // A FILE where the directory should be: mkdir fails, and the failure must not become a rejection
    // nobody handles — the download that awaits this answers 404 instead.
    const at = path.join(dir, 'not-a-dir');
    const store = diskUploadStore(at);
    fs.writeFileSync(at, 'x');
    await expect(store.save('a.png', 'AAAA').ready).resolves.toBeUndefined();
  });

  it('copies an agent\'s file under a name of its own, owner-only whatever the source was', async () => {
    const at = path.join(dir, 'uploads');
    const store = diskUploadStore(at);
    const source = path.join(dir, 'report of the week.pdf');
    fs.writeFileSync(source, 'report bytes', { mode: 0o644 });
    const file = await store.copy(source);
    expect(path.dirname(file)).toBe(at);
    expect(path.basename(file)).toMatch(/^[0-9a-f-]{36}$/);
    expect(fs.readFileSync(file, 'utf8')).toBe('report bytes');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // The source is only read.
    expect(fs.readFileSync(source, 'utf8')).toBe('report bytes');
  });

  it('rejects a copy it cannot make, and leaves nothing behind', async () => {
    const at = path.join(dir, 'uploads');
    const store = diskUploadStore(at);
    await expect(store.copy(path.join(dir, 'gone.pdf'))).rejects.toThrow(/ENOENT/);
    await expect(store.copy(dir)).rejects.toThrow();
    expect(fs.readdirSync(at)).toEqual([]);
  });
});

describe('webui adapter: the kept download table', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1_800_000_000_000;
  const T1 = 'a'.repeat(32);
  const T2 = 'b'.repeat(32);
  const T3 = 'c'.repeat(32);
  let uploads = '';
  let table = '';
  beforeEach(() => {
    uploads = path.join(dir, 'uploads');
    table = path.join(dir, 'downloads.json');
    fs.mkdirSync(uploads, { mode: 0o700 });
  });
  /** A file in the upload directory under a name `diskUploadStore` would give it. */
  const kept = (name: string, bytes = 'bytes'): string => {
    fs.writeFileSync(path.join(uploads, name), bytes, { mode: 0o600 });
    return name;
  };
  const uuid = (n: number, ext = ''): string => `${String(n).repeat(8)}-1111-2222-3333-444444444444${ext}`;
  const writeTable = (files: unknown[]): void => fs.writeFileSync(table, JSON.stringify({ v: 1, files }));
  const store = (): ReturnType<typeof diskDownloadStore> => diskDownloadStore(table, uploads, () => NOW);

  it('writes only what names a file in its directory, owner-only, and reads it back in order', () => {
    const a = kept(uuid(1, '.png'));
    const b = kept(uuid(2));
    store().save([
      { token: T2, path: path.join(uploads, b), name: 'report.md', at: NOW - DAY },
      { token: T1, path: path.join(uploads, a), name: 'shot.png', at: NOW },
      // Not one of the upload store's: never written, so never read back as one.
      { token: T3, path: path.join(dir, 'elsewhere.txt'), name: 'x.txt', at: NOW },
    ]);
    expect(fs.statSync(table).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(table), path.basename(uploads)]);
    expect(store().load()).toEqual([
      { token: T2, path: path.join(uploads, b), name: 'report.md', at: NOW - DAY },
      { token: T1, path: path.join(uploads, a), name: 'shot.png', at: NOW },
    ]);
  });

  it('drops a file past 30 days, and deletes it', () => {
    const old = kept(uuid(1));
    const young = kept(uuid(2));
    writeTable([
      { token: T1, file: old, name: 'old.md', at: NOW - KEEP_DOWNLOADS_MS - 1 },
      { token: T2, file: young, name: 'young.md', at: NOW - KEEP_DOWNLOADS_MS + DAY },
    ]);
    expect(store().load().map((k) => k.token)).toEqual([T2]);
    expect(fs.readdirSync(uploads)).toEqual([young]);
  });

  it('drops an entry whose file is gone', () => {
    writeTable([{ token: T1, file: uuid(1), name: 'gone.md', at: NOW }]);
    expect(store().load()).toEqual([]);
  });

  it('never follows an entry out of its directory, and never deletes what a link points at', () => {
    const outside = path.join(dir, 'secret.txt');
    fs.writeFileSync(outside, 'not the gateway\'s');
    const link = uuid(1);
    fs.symlinkSync(outside, path.join(uploads, link));
    writeTable([
      { token: T1, file: link, name: 'secret.txt', at: NOW },
      { token: T2, file: '../secret.txt', name: 'secret.txt', at: NOW },
      { token: T3, file: `/${uuid(3)}`, name: 'x', at: NOW },
    ]);
    expect(store().load()).toEqual([]);
    // The link is removed as a stray; the file it named is untouched.
    expect(fs.readdirSync(uploads)).toEqual([]);
    expect(fs.readFileSync(outside, 'utf8')).toBe('not the gateway\'s');
  });

  /** The originals set aside beside the table. */
  const copies = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('downloads.json.damaged-'));
  const logs = (): (() => string) => {
    let text = '';
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void (text += `${args.join(' ')}\n`));
    }
    return () => text;
  };
  const good = JSON.stringify({
    v: 1,
    files: [
      { token: T1, file: uuid(1, '.png'), name: 'shot.png', at: NOW - DAY },
      { token: T2, file: uuid(2), name: 'private plan.md', at: NOW },
    ],
  });
  const damages: Array<[string, string, () => void]> = [
    ['cut short', 'it is not valid JSON', () => fs.writeFileSync(table, good.slice(0, 90))],
    ['empty', 'it is empty', () => fs.writeFileSync(table, '')],
    ['not JSON', 'it is not valid JSON', () => fs.writeFileSync(table, 'private plan.md')],
    ['null', 'it is not a JSON object', () => fs.writeFileSync(table, 'null')],
    ['an array', 'it is not a JSON object', () => fs.writeFileSync(table, '[]')],
    ['of another version', 'it is not a table this version writes', () => fs.writeFileSync(table, JSON.stringify({ v: 2, files: [] }))],
    ['without a list', 'it is not a table this version writes', () => fs.writeFileSync(table, JSON.stringify({ v: 1, files: {} }))],
    ['a list of something else', 'it is not a table this version writes', () => fs.writeFileSync(table, JSON.stringify({ v: 1, files: [7, { token: T1 }] }))],
    ['something that is not a file', 'EISDIR', () => fs.mkdirSync(table)],
    ['not readable by the gateway', 'EACCES', () => {
      fs.writeFileSync(table, good, { mode: 0o000 });
      if (process.getuid?.() !== 0) return;
      // Root reads a file of any mode, so there the read is refused by hand.
      const read = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementationOnce(((...args: Parameters<typeof read>) => {
        if (args[0] === table) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return read(...args);
      }) as typeof read);
    }],
  ];

  it.each(damages)('deletes nothing when the table is %s, at that start or the next, and sets it aside', (_what, why, damage) => {
    kept(uuid(1, '.png'));
    kept(uuid(2));
    // Named by no table, good or bad: it goes only on the word of one that was read.
    kept(uuid(3));
    const before = fs.readdirSync(uploads);
    damage();
    const original = fs.statSync(table).ino;
    const logged = logs();
    try {
      const first = store();
      expect(first.load()).toEqual([]);
      expect(fs.readdirSync(uploads)).toEqual(before);
      expect(copies()).toHaveLength(1);
      expect(first.intact()).toBe(false);
      const copy = path.join(dir, copies()[0]!);
      expect(fs.statSync(copy).ino).toBe(original);
      expect(fs.statSync(copy).mode & 0o177).toBe(0);
      // Which file, why, where it is now — and nothing it holds: a file's name is the person's.
      expect(logged()).toContain(`could not read ${table} (${why}`);
      expect(logged()).toContain(`kept it as ${copy}`);
      expect(logged()).not.toContain('private');

      // From here on a good table is written, and is no word on the files it does not name.
      const sent = kept(uuid(4));
      first.save([{ token: T3, path: path.join(uploads, sent), name: 'new.md', at: NOW }]);
      const second = store();
      expect(second.load().map((k) => k.token)).toEqual([T3]);
      expect(second.intact()).toBe(false);
      expect(fs.readdirSync(uploads)).toEqual([...before, sent]);
      expect(copies()).toHaveLength(1);
      expect(logged()).toContain(`a damaged copy of ${table} is still beside it`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('serves the files again from the repaired table, and clears away once the damaged copy is gone', () => {
    const files = [kept(uuid(1, '.png')), kept(uuid(2)), kept(uuid(3))];
    fs.writeFileSync(table, good.slice(0, 90));
    logs();
    try {
      store().load();
      fs.writeFileSync(table, good);
      expect(store().load().map((k) => k.name)).toEqual(['shot.png', 'private plan.md']);
      expect(fs.readdirSync(uploads)).toEqual(files);

      fs.rmSync(path.join(dir, copies()[0]!));
      const last = store();
      expect(last.load()).toHaveLength(2);
      expect(last.intact()).toBe(true);
      expect(fs.readdirSync(uploads)).toEqual(files.slice(0, 2));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('deletes nothing while a damaged copy is there, though the table is missing or its entries are old', () => {
    const old = kept(uuid(1));
    const files = [old, kept(uuid(2))];
    fs.writeFileSync(`${table}.damaged-2026-01-01T00-00-00-000Z`, good);
    logs();
    try {
      expect(store().load()).toEqual([]);
      expect(fs.readdirSync(uploads)).toEqual(files);
      writeTable([{ token: T1, file: old, name: 'old.md', at: NOW - KEEP_DOWNLOADS_MS - 1 }]);
      expect(store().load()).toEqual([]);
      expect(fs.readdirSync(uploads)).toEqual(files);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('clears away what a first start finds, with no table yet', () => {
    kept(uuid(1));
    const first = store();
    expect(first.load()).toEqual([]);
    expect(fs.readdirSync(uploads)).toEqual([]);
    expect(copies()).toEqual([]);
  });

  it('never writes over a table it could neither read nor move', () => {
    const files = [kept(uuid(1, '.png'))];
    fs.writeFileSync(table, 'half a ta');
    const logged = logs();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === table) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      rename(from, to);
    });
    try {
      const first = store();
      expect(first.load()).toEqual([]);
      first.save([{ token: T1, path: path.join(uploads, files[0]!), name: 'new.md', at: NOW }]);
      expect(fs.readFileSync(table, 'utf8')).toBe('half a ta');
      expect(fs.readdirSync(uploads)).toEqual(files);
      expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
      expect(logged()).toContain(`could not read ${table} (it is not valid JSON), nor set it aside`);

      // Movable again: the next change sets it aside and is saved.
      vi.mocked(fs.renameSync).mockImplementation(rename);
      first.save([{ token: T1, path: path.join(uploads, files[0]!), name: 'new.md', at: NOW }]);
      expect(fs.readFileSync(path.join(dir, copies()[0]!), 'utf8')).toBe('half a ta');
      expect(store().load().map((k) => k.token)).toEqual([T1]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('passes over a malformed entry and keeps the rest', () => {
    const good = kept(uuid(1));
    const other = kept(uuid(2));
    writeTable([
      'not an entry',
      { token: 'short', file: other, name: 'x', at: NOW },
      { token: T2, file: other, name: '', at: NOW },
      { token: T3, file: other, name: 'x', at: 'yesterday' },
      { token: T1, file: good, name: 'good.md', at: NOW },
      // The same token or the same file twice: the first one stands.
      { token: T1, file: other, name: 'again.md', at: NOW },
      { token: T2, file: good, name: 'again.md', at: NOW },
    ]);
    expect(store().load()).toEqual([{ token: T1, path: path.join(uploads, good), name: 'good.md', at: NOW }]);
    expect(fs.readdirSync(uploads)).toEqual([good]);
  });

  it('removes files no entry names, a killed write\'s part among them — and never takes a part for a file', () => {
    const named = kept(uuid(1, '.png'));
    kept(uuid(2));
    // What a write killed before its rename leaves: the part, and an entry whose file never arrived.
    fs.writeFileSync(path.join(uploads, '.part-5f0c9d3e-1111-2222-3333-444444444444'), 'half a pic');
    writeTable([
      { token: T1, file: named, name: 'shot.png', at: NOW },
      { token: T2, file: uuid(3, '.png'), name: 'half.png', at: NOW },
      { token: T3, file: '.part-5f0c9d3e-1111-2222-3333-444444444444', name: 'half.png', at: NOW },
    ]);
    expect(store().load().map((k) => k.token)).toEqual([T1]);
    expect(fs.readdirSync(uploads)).toEqual([named]);
  });

  it('has nothing to serve and nothing to sweep when the directory was never made', () => {
    fs.rmSync(uploads, { recursive: true });
    writeTable([{ token: T1, file: uuid(1), name: 'x.md', at: NOW }]);
    expect(store().load()).toEqual([]);
  });
});

describe('webui adapter: where a topic keeps its transcript', () => {
  const kept = (id: string, extra: Record<string, unknown> = {}): Kept => ({
    text: `text of ${id}`,
    msg: { id, own: false, html: `<p>${id}</p>`, at: 1, g: 42, buttons: [], reactions: ['✅'], ...extra },
  });

  it('writes a topic to a file of its own that only the operator can read, and reads it back', async () => {
    const at = path.join(dir, 'transcripts');
    const store = diskTranscriptStore(at);
    await store.save('a1b2c3d4', [
      kept('w1', { nonce: 'n1', kind: 'tools' }),
      kept('w2'),
      kept('w3', { kind: 'dispatch' }),
      kept('w4', { kind: 'report' }),
      kept('w5', { turnChanges: { turn: 2, files: 3, additions: 12, deletions: 4 } }),
      // A malformed entry is dropped, not carried to the page.
      kept('w6', { turnChanges: { turn: -1, files: 'x' } }),
    ]);

    const file = path.join(at, 'a1b2c3d4.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(at).mode & 0o777).toBe(0o700);
    // No temporary file left beside it: the write is a rename.
    expect(fs.readdirSync(at)).toEqual(['a1b2c3d4.json']);
    expect(diskTranscriptStore(at).load().get('a1b2c3d4')).toEqual([
      kept('w1', { nonce: 'n1', kind: 'tools' }),
      kept('w2'),
      kept('w3', { kind: 'dispatch' }),
      kept('w4', { kind: 'report' }),
      // A turn's change entry survives a restart with the reply it hangs off.
      kept('w5', { turnChanges: { turn: 2, files: 3, additions: 12, deletions: 4 } }),
      kept('w6'),
    ]);

    store.drop('a1b2c3d4');
    expect(fs.existsSync(file)).toBe(false);
  });

  const PERMISSION = {
    variant: 'permission', prompt: 'npm test', detail: '$ npm test', multi: false, acceptsText: false, timeoutMin: 60,
    options: [{ label: 'Allow', allows: true }, { label: 'Always allow', allows: true, always: true }, { label: 'Reject', allows: false }],
  } as const;
  const QUESTION = {
    variant: 'question', prompt: 'Which one?', step: { n: 1, of: 2 }, multi: false, acceptsText: true,
    options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }],
  } as const;
  const FORM = {
    variant: 'form', prompt: 'Sign in', options: [], multi: false, acceptsText: false,
    fields: [
      { key: 'user', label: 'User', description: 'As on the site', required: true, kind: 'text', default: 'ada', minLength: 1, maxLength: 9 },
      { key: 'pass', label: 'Password', required: false, kind: 'text', secret: true },
      { key: 'port', label: 'Port', required: false, kind: 'number', integer: true, default: 443, min: 1, max: 65_535 },
      { key: 'save', label: 'Save', required: false, kind: 'boolean', default: true },
      { key: 'region', label: 'Region', required: false, kind: 'choice', default: 'eu', options: [{ label: 'Europe', value: 'eu', description: 'Near' }] },
    ],
  } as const;

  it('reads a question\'s card back whole, however it ended', () => {
    const cards = [
      { ...QUESTION, state: 'answered', picked: [1] },
      { ...QUESTION, state: 'answered', typed: 'Green' },
      { ...QUESTION, state: 'timeout' },
      { ...QUESTION, state: 'replaced' },
      { ...QUESTION, state: 'withdrawn' },
      { ...QUESTION, state: 'cancelled', reason: 'stopped' },
      { ...QUESTION, multi: true, state: 'open', picked: [], emptyDone: true },
      { ...PERMISSION, state: 'answered', picked: [0] },
      { ...PERMISSION, state: 'answered', picked: [2] },
      { ...PERMISSION, state: 'timeout' },
      { ...FORM, state: 'answered', submitted: { user: 'ada', port: 443, save: false } },
      { ...FORM, state: 'open', problem: 'No such user.' },
    ];
    const at = path.join(dir, 'transcripts');
    diskTranscriptStore(at).saveNow('a1b2c3d4', cards.map((ask, i) => kept(`w${i + 1}`, { ask })));
    expect(diskTranscriptStore(at).load().get('a1b2c3d4')?.map((k) => k.msg.ask)).toEqual(cards);
  });

  it('shows a message whose kept question is not one as its text, and leaves the others alone', () => {
    const good = { ...QUESTION, state: 'answered', picked: [1] };
    const broken: unknown[] = [
      null, 'Which one?', [], {},
      { ...good, state: 'later' },
      { ...good, variant: 'poll' },
      { ...good, prompt: 7 },
      // The page writes both numbers into its markup as they are.
      { ...good, step: { n: '<img src=x>', of: 2 } },
      { ...good, options: 'Red' },
      { ...good, options: [{ label: 'Red' }, null] },
      { ...good, options: [{ label: { toString: 'Red' } }] },
      { ...good, picked: 1 },
      { ...good, picked: ['1'] },
      { ...good, typed: ['Green'] },
      { ...good, reason: {} },
      { ...good, multi: 'no' },
      { ...PERMISSION, state: 'answered', options: [{ label: 'Allow', allows: 'yes' }] },
      { ...PERMISSION, state: 'open', timeoutMin: '60' },
      { ...FORM, state: 'answered', fields: [{ key: 'user', label: 'User', required: true, kind: 'file' }] },
      { ...FORM, state: 'answered', fields: [{ key: 'region', label: 'Region', required: true, kind: 'choice' }] },
      { ...FORM, state: 'answered', submitted: { user: { name: 'ada' } } },
    ];
    const at = path.join(dir, 'transcripts');
    fs.mkdirSync(at);
    fs.writeFileSync(
      path.join(at, 'a1b2c3d4.json'),
      JSON.stringify([kept('w1', { ask: good }), ...broken.map((ask, i) => kept(`w${i + 2}`, { ask })), kept('w99', { ask: { ...good, onclick: 'x' } })])
    );
    const restored = diskTranscriptStore(at).load().get('a1b2c3d4') ?? [];
    expect(restored.slice(1, -1)).toEqual(broken.map((_, i) => kept(`w${i + 2}`)));
    // What the card does not have is not carried across either.
    expect([restored[0], restored.at(-1)]).toEqual([kept('w1', { ask: good }), kept('w99', { ask: good })]);
  });

  /** A transcript big enough that writing it takes more than one turn of the event loop. */
  const long = (tag: string): Kept[] =>
    Array.from({ length: 400 }, (_, i) => ({ ...kept(`w${i + 1}`), text: `${tag} ${'x'.repeat(2_000)}` }));
  const textOf = (at: string, topic: string): string | undefined =>
    diskTranscriptStore(at).load().get(topic)?.[0]?.text.split(' ')[0];

  it('writes the same file the exit write does, in the background, and the newest write wins', async () => {
    const at = path.join(dir, 'transcripts');
    const store = diskTranscriptStore(at);
    const messages = long('first');
    // Byte for byte what one JSON.stringify makes: the background write serialises a message at a
    // time so it can yield, and a file that differed would be a format nobody else reads.
    store.saveNow('a1b2c3d4', messages);
    const once = fs.readFileSync(path.join(at, 'a1b2c3d4.json'), 'utf8');
    await store.save('a1b2c3d4', messages);
    expect(fs.readFileSync(path.join(at, 'a1b2c3d4.json'), 'utf8')).toBe(once);

    // Queued one behind another, the one asked for last is what is on disk.
    const a = store.save('a1b2c3d4', long('older'));
    const b = store.save('a1b2c3d4', long('newer'));
    await Promise.all([a, b]);
    expect(textOf(at, 'a1b2c3d4')).toBe('newer');
    expect(fs.readdirSync(at)).toEqual(['a1b2c3d4.json']);
  });

  it('does not let a background write already under way land over the exit write', async () => {
    // The exit write runs while a background one may be half-way: serialised, or its bytes still on
    // the thread pool. Renamed after the exit write, it would put the older transcript back.
    const at = path.join(dir, 'transcripts');
    const store = diskTranscriptStore(at);
    const behind = store.save('a1b2c3d4', long('older'));
    await new Promise((r) => setImmediate(r));
    store.saveNow('a1b2c3d4', long('final'));
    await behind;
    expect(textOf(at, 'a1b2c3d4')).toBe('final');
    expect(fs.readdirSync(at)).toEqual(['a1b2c3d4.json']);
  });

  it('does not let a background write bring back a transcript dropped while it was under way', async () => {
    const at = path.join(dir, 'transcripts');
    const store = diskTranscriptStore(at);
    store.saveNow('a1b2c3d4', [kept('w1')]);
    const behind = store.save('a1b2c3d4', long('late'));
    await new Promise((r) => setImmediate(r));
    store.drop('a1b2c3d4');
    await behind;
    expect(fs.readdirSync(at)).toEqual([]);
  });

  it('clears away what a write killed half-way left behind', () => {
    const at = path.join(dir, 'transcripts');
    fs.mkdirSync(at);
    fs.writeFileSync(path.join(at, 'a1b2c3d4.json'), JSON.stringify([kept('w1')]));
    fs.writeFileSync(path.join(at, 'a1b2c3d4.json.tmp'), '[{"te');
    fs.writeFileSync(path.join(at, 'b2c3d4e5.json.exit.tmp'), '[');
    expect([...diskTranscriptStore(at).load().keys()]).toEqual(['a1b2c3d4']);
    expect(fs.readdirSync(at)).toEqual(['a1b2c3d4.json']);
  });

  it('carries across only what a message is, and passes over a file it cannot read', () => {
    const at = path.join(dir, 'transcripts');
    fs.mkdirSync(at);
    fs.writeFileSync(
      path.join(at, 'a1b2c3d4.json'),
      JSON.stringify([
        { text: 'ok', msg: { ...kept('w1').msg, buttons: [{ id: 'b', label: 'stale' }], onclick: 'x' } },
        { text: 'no run', msg: { id: 'w2', own: false, html: '<p>x</p>', at: 1 } },
        'not a message',
      ])
    );
    fs.writeFileSync(path.join(at, 'b2c3d4e5.json'), '{ torn');
    fs.writeFileSync(path.join(at, 'not-a-topic.json'), '[]');

    const loaded = diskTranscriptStore(at).load();

    expect([...loaded.keys()]).toEqual(['a1b2c3d4']);
    // Buttons are never restored, and nothing outside WebMessage's own fields rides along.
    expect(loaded.get('a1b2c3d4')).toEqual([{ ...kept('w1'), text: 'ok' }]);
  });

  it('comes back after the adapter is built again, for a starred topic', async () => {
    const first = adapter();
    const where = await somewhere(first);
    await first.sendMessage(where, 'said before the restart');
    const topics = path.join(dir, 'webui-topics-webui.json');
    // Starred the way the page does it, through the store the adapter persists.
    const saved = JSON.parse(fs.readFileSync(topics, 'utf8')) as Record<string, { starred?: boolean }>;
    saved[where.thread!]!.starred = true;
    fs.writeFileSync(topics, JSON.stringify(saved));
    // A second adapter reads the star; its first change writes the kept transcript.
    const second = adapter();
    await second.sendMessage(where, 'said in the second run');
    await second.stop();

    const third = adapter();
    const history = await third.fetchHistory!(where, { limit: 10 });
    expect(history.map((m) => m.content)).toEqual(['said in the second run']);
  });
});

describe('webui adapter: a topic list that cannot be read', () => {
  const STARRED = 'aaaaaaa1';
  const QUIET = 'aaaaaaa2';
  const TORN = 'aaaaaaa3';
  const listFile = (): string => path.join(dir, 'webui-topics-webui.json');
  const list = (): Record<string, { title: string; lastAt: number; starred?: boolean }> =>
    JSON.parse(fs.readFileSync(listFile(), 'utf8')) as ReturnType<typeof list>;
  /** Every transcript and upload on disk, with its bytes. */
  const kept = (): Record<string, string> =>
    Object.fromEntries(
      ['webui-transcripts-webui', 'webui-uploads-webui'].flatMap((d) =>
        fs.readdirSync(path.join(dir, d)).map((name) => [`${d}/${name}`, fs.readFileSync(path.join(dir, d, name), 'utf8')])
      )
    );
  /** Uploads are discarded without waiting: give a delete that should not happen the time to. */
  const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
  const copies = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('webui-topics-webui.json.damaged-'));

  let logged = '';
  let good = '';
  beforeEach(() => {
    logged = '';
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void (logged += `${args.join(' ')}\n`));
    }
    const transcripts = path.join(dir, 'webui-transcripts-webui');
    const uploads = path.join(dir, 'webui-uploads-webui');
    const files = [STARRED, QUIET, TORN].map((_, i) => ({
      token: String(i).repeat(32),
      file: `${String(i).repeat(8)}-0000-4000-8000-000000000000.png`,
      name: `shot-${i}.png`,
      at: Date.now(),
    }));
    fs.mkdirSync(uploads, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(uploads, f.file), `bytes of ${f.name}`);
    fs.writeFileSync(path.join(dir, 'webui-downloads-webui.json'), JSON.stringify({ v: 1, files }));
    const say = (n: number, own: boolean, text: string, at: number): Kept => ({
      text,
      msg: { id: `w${n}`, own, html: `<p>${text}</p>`, at, g: 1, buttons: [], reactions: [], file: { name: files[n % 3]!.name, url: `f/${files[n % 3]!.token}` } },
    });
    const disk = diskTranscriptStore(transcripts);
    disk.saveNow(STARRED, [say(3, true, '/agent cc', 9), say(6, true, 'plan the release', 10), say(9, false, 'a plan', 20)]);
    disk.saveNow(QUIET, [say(4, false, 'a report nobody asked for', 30)]);
    // One transcript is torn too: the only message showing the third upload is in it.
    fs.writeFileSync(path.join(transcripts, `${TORN}.json`), '[{"text":"half of i');
    good = JSON.stringify(
      {
        [STARRED]: { title: 'Release plan', lastAt: 20, starred: true },
        [QUIET]: { title: 'Report', lastAt: 30, parent: STARRED },
        [TORN]: { title: 'Torn', lastAt: 40 },
      },
      null,
      2
    );
  });
  afterEach(() => vi.restoreAllMocks());

  const damages: Array<[string, () => void]> = [
    ['cut short', () => fs.writeFileSync(listFile(), good.slice(0, 90))],
    ['empty', () => fs.writeFileSync(listFile(), '')],
    ['null', () => fs.writeFileSync(listFile(), 'null')],
    ['an array', () => fs.writeFileSync(listFile(), '[]')],
    ['rows of the wrong type', () => fs.writeFileSync(listFile(), JSON.stringify({ [STARRED]: 'Release plan', [QUIET]: 7, [TORN]: null }))],
    ['fields of the wrong type', () => fs.writeFileSync(listFile(), JSON.stringify({ [STARRED]: { title: 7, lastAt: 'soon', starred: true } }))],
    ['something that is not a file', () => fs.mkdirSync(listFile())],
    ['not readable by the gateway', () => fs.writeFileSync(listFile(), good, { mode: 0o000 })],
  ];

  it.each(damages)('keeps every transcript and upload when it is %s, sets it aside, and lists the topics again', async (what, damage) => {
    // Root reads a file of any mode.
    if (what.startsWith('not readable') && process.getuid?.() === 0) return;
    damage();
    const before = kept();
    expect(Object.keys(before)).toHaveLength(6);

    const first = adapter();
    await settled();
    expect(kept()).toEqual(before);
    expect(copies()).toHaveLength(1);
    expect(logged).toContain(`could not read the topic list ${listFile()}`);
    expect(logged).toContain(copies()[0]!);
    // Named from the person's first words that are not a command, else from what was said to them.
    expect(list()).toMatchObject({ [STARRED]: { title: 'plan the release', lastAt: 20 }, [QUIET]: { title: 'a report nobody asked for', lastAt: 30 } });
    const history = await first.fetchHistory!({ channel: CHANNEL, thread: STARRED }, { limit: 10 });
    expect(history.map((m) => m.content)).toContain('a plan');
    // And the page goes on working: a new topic, a message in it, and the list saved.
    const where = await somewhere(first);
    await first.sendMessage(where, 'after the damage');
    await first.stop();
    expect(list()).toHaveProperty(where.thread!);

    // The next start reads a good list, and still removes nothing: the damaged copy is not dealt with.
    const second = adapter();
    await second.stop();
    await settled();
    expect(kept()).toMatchObject(before);
    expect(copies()).toHaveLength(1);
  });

  it('gets the stars and names back when the repaired copy is put back, without losing what was opened since', async () => {
    fs.writeFileSync(listFile(), good, { mode: 0o000 });
    if (process.getuid?.() === 0) return;
    const first = adapter();
    const where = await somewhere(first);
    await first.sendMessage(where, 'after the damage');
    await first.stop();
    const before = kept();

    // docs/web-ui.md, "If the topic list cannot be read": copied back, the damaged copy left in place.
    const copy = path.join(dir, copies()[0]!);
    fs.chmodSync(copy, 0o600);
    fs.copyFileSync(copy, listFile());
    const second = adapter();
    await second.stop();
    expect(list()).toMatchObject({ [STARRED]: { title: 'Release plan', starred: true }, [QUIET]: { title: 'Report', parent: STARRED } });
    expect(list()).toHaveProperty(where.thread!);
    await settled();
    expect(kept()).toEqual(before);

    // The copy removed, an upload no message shows is cleared away at start again.
    fs.rmSync(copy);
    await adapter().stop();
    await settled();
    expect(Object.keys(before).filter((f) => !(f in kept()))).toEqual(['webui-uploads-webui/22222222-0000-4000-8000-000000000000.png']);
  });

  it('puts topics back from their transcripts when the list is not there at all', async () => {
    const before = kept();
    await adapter().stop();
    await settled();
    expect(kept()).toEqual(before);
    expect(Object.keys(list()).sort()).toEqual([STARRED, QUIET]);
  });

  it('never writes over a list it could neither read nor move', async () => {
    if (process.getuid?.() === 0) return;
    fs.writeFileSync(listFile(), 'half a li');
    const before = kept();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === listFile()) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      rename(from, to);
    });
    const first = adapter();
    const where = await somewhere(first);
    await first.sendMessage(where, 'still talking');
    await settled();
    expect(fs.readFileSync(listFile(), 'utf8')).toBe('half a li');
    expect(kept()).toEqual(before);
    expect(logged.match(/nor move it aside/g)).toHaveLength(1);

    // Movable again: the next change sets it aside and saves.
    vi.mocked(fs.renameSync).mockImplementation(rename);
    await somewhere(first);
    expect(fs.readFileSync(path.join(dir, copies()[0]!), 'utf8')).toBe('half a li');
    expect(list()).toHaveProperty(where.thread!);
    await first.stop();
  });
});

describe('webui adapter: files outlive a restart', () => {
  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
      });
    });
  const served = (port: number): PlatformAdapter =>
    createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'webui', host: '127.0.0.1', port });
  const signIn = async (base: string): Promise<string> => {
    const res = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'secret' }),
    });
    return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  };

  it('opens what the person and the agent sent before it, and hands it to fetch-file only where it is shown', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const first = served(port);
    await first.start();
    const address = await somewhere(first);
    const elsewhere = await somewhere(first);
    let before: Array<{ name?: string; url: string }> = [];
    try {
      const cookie = await signIn(base);
      const sent = await fetch(`${base}/api/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          topic: address.thread,
          text: 'look at this',
          files: [{ name: 'shot.png', mime: 'image/png', data: Buffer.from('png bytes').toString('base64') }],
        }),
      });
      expect(sent.status).toBe(202);
      const source = path.join(dir, 'plan.md');
      fs.writeFileSync(source, '# the plan');
      await first.sendFile(address, { path: source, name: 'plan.md' });
      fs.rmSync(source);
      before = (await first.fetchHistory!(address, {})).flatMap((m) => m.attachments ?? []);
      // Served once here too, which also waits out the picture's write.
      for (const a of before) expect((await fetch(`${base}/${a.url}`, { headers: { cookie } })).status).toBe(200);
    } finally {
      await first.stop();
    }
    expect(before.map((a) => a.name)).toEqual(['shot.png', 'plan.md']);
    expect(fs.statSync(path.join(dir, 'webui-downloads-webui.json')).mode & 0o777).toBe(0o600);

    // Another port, so no pooled connection to the first server is picked up again.
    const port2 = await freePort();
    const base2 = `http://127.0.0.1:${port2}`;
    const second = served(port2);
    await second.start();
    try {
      const cookie = await signIn(base2);
      const bodies: string[] = [];
      for (const a of before) {
        const res = await fetch(`${base2}/${a.url}`, { headers: { cookie } });
        expect(res.status).toBe(200);
        bodies.push(await res.text());
      }
      expect(bodies).toEqual(['png bytes', '# the plan']);
      // The reader comes back with the file it reads.
      const snap = (await (await fetch(`${base2}/api/topic?t=${address.thread}`, { headers: { cookie } })).json()) as {
        messages: Array<{ file?: { name: string; url: string; view?: string } }>;
      };
      const plan = snap.messages.find((m) => m.file?.name === 'plan.md')?.file;
      expect(plan?.view).toBe(plan?.url.replace(/^f\//, 'view/'));
      expect((await fetch(`${base2}/${plan?.view}`, { headers: { cookie } })).status).toBe(200);
      // What fetch-file and the external fetch_file both call: the topic that shows it gets it,
      // a topic that does not is refused exactly as before.
      for (const a of before) {
        const token = a.url.slice(2);
        await expect(second.readPublishedFile!(address, token, 1 << 20)).resolves.toMatchObject({ name: a.name });
        await expect(second.readPublishedFile!(elsewhere, token, 1 << 20)).resolves.toBeUndefined();
        // And what a message linking to it brings along, its size checked before it is read.
        const got = await second.fetchAttachment!(a.url, 1 << 20);
        expect({ ...got, bytes: String(got?.bytes) }).toEqual(
          a.name === 'plan.md' ? { name: 'plan.md', bytes: '# the plan' } : { name: 'shot.png', bytes: 'png bytes', mime: 'image/png' }
        );
        await expect(second.fetchAttachment!(a.url, 3)).rejects.toThrow(/over the 3-byte limit/);
      }
      await expect(second.fetchAttachment!(`f/${'0'.repeat(32)}`)).rejects.toThrow(/no longer keeps it/);
      for (const url of ['data:text/plain;base64,aGk=', 'https://example.org/f/x', `../f/${'0'.repeat(32)}`]) {
        await expect(second.fetchAttachment!(url)).resolves.toBeUndefined();
      }
    } finally {
      await second.stop();
    }
  });

  it('opens the old links again once a damaged table is repaired and put back, and serves new files meanwhile', async () => {
    const table = path.join(dir, 'webui-downloads-webui.json');
    const uploads = path.join(dir, 'webui-uploads-webui');
    const run = async <T>(during: (a: PlatformAdapter, status: (url: string) => Promise<[number, string]>) => Promise<T>): Promise<T> => {
      // Another port each time, so no pooled connection to an earlier server is picked up again.
      const port = await freePort();
      const a = served(port);
      await a.start();
      try {
        const cookie = await signIn(`http://127.0.0.1:${port}`);
        return await during(a, async (url) => {
          const res = await fetch(`http://127.0.0.1:${port}/${url}`, { headers: { cookie } });
          return [res.status, res.status === 200 ? await res.text() : ''];
        });
      } finally {
        await a.stop();
      }
    };
    const send = async (a: PlatformAdapter, address: ConversationAddress, name: string): Promise<string> => {
      const source = path.join(dir, name);
      fs.writeFileSync(source, `bytes of ${name}`);
      await a.sendFile(address, { path: source, name });
      fs.rmSync(source);
      const sent = (await a.fetchHistory!(address, {})).flatMap((m) => m.attachments ?? []).find((f) => f.name === name);
      return sent?.url ?? '';
    };
    let address: ConversationAddress = { channel: CHANNEL };
    const [plan, log] = await run(async (a) => {
      address = await somewhere(a);
      return [await send(a, address, 'plan.md'), await send(a, address, 'run.log')];
    });
    const good = fs.readFileSync(table, 'utf8');
    const files = fs.readdirSync(uploads);
    expect(files).toHaveLength(2);

    fs.writeFileSync(table, good.slice(0, 90));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fresh = await run(async (a, get) => {
        expect(fs.readdirSync(uploads)).toEqual(files);
        expect((await get(plan))[0]).toBe(404);
        const url = await send(a, address, 'fresh.txt');
        expect(await get(url)).toEqual([200, 'bytes of fresh.txt']);
        return url;
      });
      await run(async (_a, get) => {
        expect(fs.readdirSync(uploads)).toEqual(expect.arrayContaining(files));
        expect(await get(fresh)).toEqual([200, 'bytes of fresh.txt']);
      });

      // docs/web-ui.md, "If the table of sent files cannot be read": the entries made since go in too.
      const entries = (text: string): unknown[] => (JSON.parse(text) as { files: unknown[] }).files;
      fs.writeFileSync(table, JSON.stringify({ v: 1, files: [...entries(good), ...entries(fs.readFileSync(table, 'utf8'))] }));
      for (const copy of fs.readdirSync(dir).filter((n) => n.includes('.damaged-'))) fs.rmSync(path.join(dir, copy));
      await run(async (_a, get) => {
        expect(await get(plan)).toEqual([200, 'bytes of plan.md']);
        expect(await get(log)).toEqual([200, 'bytes of run.log']);
        expect(await get(fresh)).toEqual([200, 'bytes of fresh.txt']);
        expect((await get(plan.replace(/^f\//, 'view/')))[0]).toBe(200);
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('webui adapter: push storage access errors', () => {
  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
      });
    });
  const served = (port: number): PlatformAdapter =>
    createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret-login-token' }), id: 'webui', host: '127.0.0.1', port });
  const signIn = async (base: string): Promise<string> => {
    const res = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'secret-login-token' }),
    });
    expect(res.status).toBe(200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  };
  const verifyChatWorks = async (a: PlatformAdapter, base: string, cookie: string): Promise<void> => {
    const pushRes = await fetch(`${base}/api/push`, { headers: { cookie } });
    expect(pushRes.status).toBe(200);
    expect(await pushRes.json()).toEqual({ enabled: false });

    const address = await somewhere(a);
    const sent = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ topic: address.thread, text: 'hello without push' }),
    });
    expect(sent.status).toBe(202);
    await a.sendMessage(address, 'reply without push');
    const snap = (await (await fetch(`${base}/api/topic?t=${address.thread}`, { headers: { cookie } })).json()) as {
      messages: Array<{ html: string }>;
    };
    expect(snap.messages.some((m) => m.html.includes('hello without push'))).toBe(true);
    expect(snap.messages.some((m) => m.html.includes('reply without push'))).toBe(true);
  };

  it('starts without push when the push directory cannot be created', async () => {
    const pushDir = path.join(dir, 'webui-push-webui');
    const mkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((...args: Parameters<typeof mkdir>) => {
      if (args[0] === pushDir) throw Object.assign(new Error(`EACCES: permission denied, mkdir '${pushDir}'`), { code: 'EACCES' });
      return mkdir(...args);
    }) as typeof mkdir);
    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let a: PlatformAdapter | undefined;
    try {
      a = served(port);
      await a.start();
      const cookie = await signIn(base);
      await verifyChatWorks(a, base, cookie);
      const log = warns.join('\n');
      expect(log).toMatch(/push.*unavailable/i);
      expect(log).toContain('EACCES');
      expect(log).not.toContain('secret-login-token');
    } finally {
      await a?.stop();
      vi.restoreAllMocks();
    }
  });

  it('starts without push when existing vapid.json cannot be read, preserves files, and restores original key once readable', async () => {
    const pushDir = path.join(dir, 'webui-push-webui');
    const keyFile = path.join(pushDir, 'vapid.json');
    const subsFile = path.join(pushDir, 'subscriptions.json');
    const subEndpoint = 'https://fcm.googleapis.com/fcm/send/device-preserved';

    const port1 = await freePort();
    const base1 = `http://127.0.0.1:${port1}`;
    const first = served(port1);
    await first.start();
    let originalKey = '';
    try {
      const cookie = await signIn(base1);
      const res = (await (await fetch(`${base1}/api/push`, { headers: { cookie } })).json()) as { enabled: boolean; key?: string };
      expect(res.enabled).toBe(true);
      originalKey = res.key ?? '';
      expect(originalKey.length).toBeGreaterThan(20);
    } finally {
      await first.stop();
    }

    const keyBefore = fs.readFileSync(keyFile, 'utf8');
    const privateD = (JSON.parse(keyBefore) as { d: string }).d;
    const subsBefore = JSON.stringify([{ endpoint: subEndpoint, keys: { p256dh: 'p', auth: 'a' } }]);
    fs.writeFileSync(subsFile, subsBefore, { mode: 0o600 });

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    });
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    fs.chmodSync(keyFile, 0o200);
    if (process.getuid?.() === 0) {
      const read = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
        if (args[0] === keyFile) throw Object.assign(new Error(`EACCES: permission denied, open '${keyFile}'`), { code: 'EACCES' });
        return read(...args);
      }) as typeof read);
    }

    const port2 = await freePort();
    const base2 = `http://127.0.0.1:${port2}`;
    let second: PlatformAdapter | undefined;
    try {
      second = served(port2);
      await second.start();
      const cookie = await signIn(base2);
      await verifyChatWorks(second, base2, cookie);
      expect(writeSpy.mock.calls.some((c) => c[0] === keyFile)).toBe(false);
      const log = warns.join('\n');
      expect(log).toMatch(/push.*unavailable/i);
      expect(log).toContain('EACCES');
      expect(log).not.toContain(privateD);
      expect(log).not.toContain(originalKey);
      expect(log).not.toContain(subEndpoint);
      expect(log).not.toContain('secret-login-token');
    } finally {
      await second?.stop();
      vi.restoreAllMocks();
      fs.chmodSync(keyFile, 0o600);
    }

    expect(fs.readFileSync(keyFile, 'utf8')).toBe(keyBefore);
    expect(fs.readFileSync(subsFile, 'utf8')).toBe(subsBefore);

    const port3 = await freePort();
    const base3 = `http://127.0.0.1:${port3}`;
    const third = served(port3);
    await third.start();
    try {
      const cookie = await signIn(base3);
      const res = (await (await fetch(`${base3}/api/push`, { headers: { cookie } })).json()) as { enabled: boolean; key?: string };
      expect(res).toEqual({ enabled: true, key: originalKey });
    } finally {
      await third.stop();
    }
  });

  it('starts without push when vapid.json cannot be written on first start', async () => {
    const pushDir = path.join(dir, 'webui-push-webui');
    const keyFile = path.join(pushDir, 'vapid.json');
    fs.mkdirSync(pushDir, { mode: 0o500 });
    if (process.getuid?.() === 0) {
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: Parameters<typeof write>) => {
        if (typeof args[0] === 'string' && args[0].startsWith(keyFile)) {
          throw Object.assign(new Error(`EACCES: permission denied, open '${args[0]}'`), { code: 'EACCES' });
        }
        return write(...args);
      }) as typeof write);
    }
    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let a: PlatformAdapter | undefined;
    try {
      a = served(port);
      await a.start();
      const cookie = await signIn(base);
      await verifyChatWorks(a, base, cookie);
      const log = warns.join('\n');
      expect(log).toMatch(/push.*unavailable/i);
      expect(log).toContain('EACCES');
      expect(log).not.toContain('secret-login-token');
    } finally {
      await a?.stop();
      vi.restoreAllMocks();
      fs.chmodSync(pushDir, 0o700);
    }
  });

  it('does not swallow startup exceptions from non-storage push errors or other modules', () => {
    vi.spyOn(StateFile.prototype, 'readArray').mockImplementationOnce(() => {
      throw new Error('unexpected push error');
    });
    try {
      expect(() => adapter()).toThrow('unexpected push error');
    } finally {
      vi.restoreAllMocks();
    }

    vi.spyOn(RoomFilesPanel.prototype, 'useBookmarks').mockImplementationOnce(() => {
      throw new Error('bookmark startup failure');
    });
    try {
      expect(() => adapter()).toThrow('bookmark startup failure');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
