import { describe, expect, it, vi } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession } from './agent.js';
import type { InboundMessage, SteerOutcome } from '../types.js';

/**
 * A message sent while a turn runs, routed end to end through the registry: it is handed to the
 * running turn when the agent can take it there, it waits behind the turn when it cannot, and it
 * never cancels the turn — `/stop` does that, and only `/stop`.
 *
 * The agent is a stub; what is pinned is the gateway's half — what reaches `steer`, what is kept
 * from it, and what runs as the next turn instead.
 */

function config(defaultWindow = false): Config {
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
  });
  if (defaultWindow) return parsed;
  // A 1ms merge window: these tests are about what happens mid-turn, not about the merging.
  return { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
}

const drain = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * `steer` undefined = an agent with no way to take input mid-turn (opencode, agy). `whole` = a
 * platform whose messages arrive whole (the web UI), on the DEFAULT merge window with every timer
 * 50 times faster: `waits` has what was asked for.
 */
function rig(steer?: SteerOutcome, opts: { whole?: boolean; fetchAttachment?: PlatformAdapter['fetchAttachment'] } = {}) {
  const waits: number[] = [];
  const said: string[] = [];
  const prompts: string[] = [];
  const steered: string[] = [];
  let aborts = 0;
  let release: () => void = () => {};
  const sessions = new Map<string, AgentSession>();
  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (input) => {
            prompts.push(input.prompt);
            await new Promise<void>((r) => (release = r));
          },
          ...(steer
            ? {
                steer: async (input: { prompt: string }) => {
                  steered.push(input.prompt);
                  return steer;
                },
              }
            : {}),
          abort: () => {
            aborts += 1;
            release();
          },
          dispose: () => {},
        } as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
  };
  const platform = {
    capabilities: { thread: false, editMessage: true, ...(opts.whole ? { wholeMessages: true } : {}) },
    ...(opts.fetchAttachment ? { fetchAttachment: opts.fetchAttachment } : {}),
    sendMessage: async (address: { channel: string }, text: string) => (said.push(text), { address, messageId: 'out' }),
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      waits.push(ms);
      const t = setTimeout(fn, opts.whole ? ms / 50 : ms);
      return () => clearTimeout(t);
    },
  };
  const reg = new ConversationRegistry(config(opts.whole), new Map([['discord', platform]]), factory, clock);
  waits.length = 0;

  let n = 0;
  const post = (content: string, extra: Partial<InboundMessage> = {}): void =>
    reg.route({
      conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
      messageId: `m${++n}`,
      content,
      timestamp: 0,
      ...extra,
    } as InboundMessage);
  const send = async (content: string, extra: Partial<InboundMessage> = {}): Promise<void> => {
    post(content, extra);
    await drain();
  };
  return {
    post,
    send,
    waits,
    said,
    prompts,
    steered,
    aborts: () => aborts,
    /** End the running turn, as the agent finishing it would. */
    finish: async () => {
      release();
      await drain();
    },
  };
}

describe('a message sent while the agent is working', () => {
  it('is handed to the running turn when the agent can take it, and the turn is not cancelled', async () => {
    const r = rig('joined');
    await r.send('run the full suite');
    await r.send('also check the docs', { quotedContent: 'the README is stale' });

    expect(r.aborts()).toBe(0);
    // Built exactly like a turn's prompt, quote line included: to the agent it is the user talking.
    expect(r.steered).toEqual(['(replying to: "the README is stale")\nalso check the docs']);

    await r.finish();
    // Answered inside the first turn: nothing runs after it.
    expect(r.prompts).toEqual(['run the full suite']);
  });

  it('waits behind the turn when the agent cannot take input mid-turn, then runs — still no cancel', async () => {
    const r = rig(); // opencode / agy
    await r.send('run the full suite');
    await r.send('also check the docs');
    expect(r.aborts()).toBe(0);
    expect(r.prompts).toEqual(['run the full suite']);

    await r.finish();
    expect(r.prompts).toEqual(['run the full suite', 'also check the docs']);
  });

  it('waits behind the turn when the agent refuses it', async () => {
    const r = rig('refused');
    await r.send('run the full suite');
    await r.send('also check the docs');
    expect(r.steered).toEqual(['also check the docs']);
    await r.finish();
    expect(r.prompts).toEqual(['run the full suite', 'also check the docs']);
  });

  it('keeps a slash command out of the running turn: it runs after, as a command', async () => {
    const r = rig('joined');
    await r.send('run the full suite');
    await r.send('/compact');
    // Offered mid-turn it would be text inside the task; a command has to start a prompt.
    expect(r.steered).toEqual([]);
    await r.finish();
    expect(r.prompts).toEqual(['run the full suite', '/compact']);
  });

  it('is still stopped by /stop, which is now the only thing that cancels a turn', async () => {
    const r = rig('joined');
    await r.send('run the full suite');
    await r.send('/stop');
    expect(r.aborts()).toBe(1);
  });

  it('supports /recall to withdraw a queued message before the turn ends (non-steerable harness)', async () => {
    const r = rig(); // cannot steer mid-turn -> queued behind turn
    await r.send('run the full suite');
    await r.send('actually skip this');
    await r.send('/recall');

    await r.finish();
    expect(r.prompts).toEqual(['run the full suite']);
  });

  it('supports immediate: true to steer immediately without waiting', async () => {
    const r = rig('joined');
    await r.send('run the full suite');
    await r.send('urgent fix', { immediate: true });
    expect(r.steered).toEqual(['urgent fix']);
    await r.finish();
    expect(r.prompts).toEqual(['run the full suite']);
  });
});

/**
 * A platform whose messages arrive whole (PlatformCapabilities.wholeMessages) starts a turn at once,
 * on the default window — which every other daemon test shrinks to 1ms, so only these notice the
 * capability not reaching the merger. What the window used to cover still holds without it.
 */
describe('a message from a platform that sends it whole', () => {
  it('goes to the agent at once, where a chat app\'s waits 1.5s for the rest of it', async () => {
    const page = rig(undefined, { whole: true });
    page.post('run the full suite');
    expect(page.waits).toEqual([0]);
    await vi.waitFor(() => expect(page.prompts).toEqual(['run the full suite']));
  });

  it('several in a row: the first starts, the rest run after it in one turn, in order', async () => {
    const r = rig(undefined, { whole: true });
    r.post('run the full suite');
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1));
    r.post('then the docs');
    r.post('then the changelog');
    await r.finish();
    expect(r.prompts).toEqual(['run the full suite', 'then the docs\nthen the changelog']);
    expect(r.aborts()).toBe(0);
  });

  it('sent while the agent works: joins the turn after the same 3s in which it can be recalled', async () => {
    const r = rig('joined', { whole: true });
    r.post('run the full suite');
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1));
    r.post('also check the docs');
    expect(r.waits.at(-1)).toBe(3_000);
    expect(r.steered).toEqual([]);
    await vi.waitFor(() => expect(r.steered).toEqual(['also check the docs']));
    await r.finish();
    expect(r.prompts).toEqual(['run the full suite']);
  });

  /** A message with a file whose bytes arrive only when `arrive` is called. */
  function withSlowFile() {
    let arrive: () => void = () => {};
    const bytes = new Promise<void>((r) => (arrive = r));
    const r = rig(undefined, {
      whole: true,
      fetchAttachment: async () => (await bytes, { bytes: new TextEncoder().encode('the numbers'), mime: 'text/plain', name: 'q3.txt' }),
    });
    const attachments: InboundMessage['attachments'] = [{ type: 'file', url: 'page:upload/1', name: 'q3.txt' }];
    return { r, arrive, attachments };
  }

  it('sent while the last one\'s file is still uploading: both reach the agent, the file with its own words', async () => {
    const { r, arrive, attachments } = withSlowFile();
    r.post('summarise this', { attachments });
    await drain();
    r.post('in two lines');
    await drain();
    expect(r.prompts).toEqual([]); // the turn waits for its file, not without it
    arrive();
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1));
    expect(r.prompts[0]).toMatch(/^summarise this[\s\S]*q3\.txt/);
    await r.finish();
    await vi.waitFor(() => expect(r.prompts).toHaveLength(2));
    expect(r.prompts[1]).toBe('in two lines');
  });

  it('linking to files of the page: the agent gets each once, after the words, and no link it could not open', async () => {
    const asked: string[] = [];
    const r = rig(undefined, {
      whole: true,
      fetchAttachment: async (url) => (asked.push(url), { bytes: new TextEncoder().encode(`text of ${url}`) }),
    });
    const plan = { type: 'file' as const, url: 'f/1', name: 'plan.md' };
    r.post('compare https://gw.example/f/1 with the csv', {
      attachments: [{ type: 'file', url: 'page:upload/1', name: 'q3.csv' }],
      linkedFiles: [plan, { ...plan }],
      linkedText: 'compare plan.md with the csv',
    });
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1));
    expect(asked).toEqual(['page:upload/1', 'f/1']);
    expect(r.prompts[0]).toBe(
      'compare plan.md with the csv\n\n---\nAttachments:\n' +
        'Attachment q3.csv:\n```csv\ntext of page:upload/1\n```\nAttachment plan.md:\n```md\ntext of f/1\n```'
    );
    await r.finish();
  });

  it('stopped while its file is still uploading: kept, said, and sent with the next message', async () => {
    const { r, arrive, attachments } = withSlowFile();
    r.post('summarise this', { attachments });
    await drain();
    await r.send('/stop');
    expect(r.said.at(-1)).toMatch(/^⏹ Stopped before the turn started\. Nothing reached the agent\.\nKept this message[\s\S]*\n> summarise this \[1 attachment\]$/);
    arrive();
    await drain(60);
    expect(r.prompts).toEqual([]);
    r.post('in two lines');
    await vi.waitFor(() => expect(r.prompts).toHaveLength(1));
    expect(r.prompts[0]).toMatch(/^summarise this\nin two lines[\s\S]*q3\.txt/);
  });
});
