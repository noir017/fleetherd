import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CarriedInput } from '../core/inbound-merger.js';
import type { InboundMessage } from '../types.js';
import type { HandedOverAgent } from './agent.js';
import type { CarriedDelegation } from './delegation.js';
import type { HandedOverHost } from './remote-hosts.js';

/**
 * A gateway restart that leaves its agents running (docs/remote-hosts.md, "Restarts").
 *
 * On SIGTERM — an update, a container restart — the stopping process hands every agent on a host
 * over instead of stopping it, between turns or in one, and writes here what the next process needs
 * to carry on: each host's link (remote/host.ts HostHandover) and each conversation's agent (agent.ts
 * HandedOverAgent) with its token, which the agent's environment still holds — and `inbox`, what was
 * sent to a conversation that no agent has yet (InboundMerger.handOff): messages queued behind a
 * turn, a turn whose agent was still starting, a scheduled prompt waiting its turn — and `delegation`,
 * what the parents are still to be told about their sub-agents (Delegation.carry) — and `runs`, the
 * scheduled bash commands going on their hosts, whose answer the next process claims instead of this one
 * waiting for them (ScheduleService.letGoOfRuns). The next process
 * reads the file once at start and deletes it; whatever in it no longer fits — a host whose entry
 * changed, an idle agent that was redefined, a host whose daemon was replaced — starts fresh instead, the
 * way every restart did before. The host's daemon waits HANDOVER_WAIT_MS for it and then stops what
 * was left; the inbox and the parents' reports are kept however long the restart took.
 *
 * Owner-only, like conversations.json beside it: the tokens are what an agent's reverse commands are
 * accepted on.
 */

export const HANDOVER_FILE = 'handover.json';

/** How long a host keeps a restarting gateway's agents for it (remote/daemon.go `handover`). */
export const HANDOVER_WAIT_MS = 15 * 60_000;

export interface HandedOverConversation {
  conversationId: string;
  agentId: string;
  token: string;
  agent: HandedOverAgent;
  /** Handed over mid-turn: the next process carries the turn on (ConversationRegistry.resumeTakenOverTurns). */
  inTurn?: true;
}

/** A conversation's input no agent has yet, carried to the next process (ConversationRegistry.carriedInbox). */
/**
 * A scheduled bash run a restart left going on its host (ScheduleService.letGoOfRuns): the host's
 * `run` request `rid`, whose answer the next process claims (RemoteHost.takeBackRun).
 */
export interface CarriedRun {
  task: string;
  planned: number;
  startedAt: number;
  manual: boolean;
  host: string;
  rid: string;
}

export interface CarriedConversation {
  conversationId: string;
  agentId: string;
  input: CarriedInput;
}

export interface Handover {
  v: 1;
  /** When it was written (epoch ms): older than HANDOVER_WAIT_MS, every host has stopped it all. */
  at: number;
  /** The gateway's namespace on its hosts (remote-hosts.ts gatewayNamespace). */
  ns: string;
  hosts: Record<string, HandedOverHost>;
  conversations: HandedOverConversation[];
  /** Absent in a handover from before 3.89.0. */
  inbox?: CarriedConversation[];
  /** Absent in a handover from before 3.89.3, or with nothing owed. */
  delegation?: CarriedDelegation;
  /** Scheduled bash runs left going on their hosts (ScheduleService.letGoOfRuns). Absent from an older gateway. */
  runs?: CarriedRun[];
}

const TopicAtSchema = z.object({
  platform: z.string(),
  address: z.object({ channel: z.string(), thread: z.string().optional() }),
});

const DelegationSchema = z.object({
  owed: z.array(z.string()),
  said: z.array(
    z.object({
      id: z.string(),
      said: z.object({
        text: z.string(),
        total: z.number(),
        attachments: z.array(z.string()),
        moreAttachments: z.number(),
        turns: z.array(z.number()),
        unnumbered: z.boolean(),
      }),
    })
  ),
  readTurn: z.array(z.object({ id: z.string(), turn: z.number() })),
  updates: z.array(z.object({ key: z.string(), at: TopicAtSchema, children: z.array(z.string()), fromLoop: z.array(z.string()) })),
  batches: z.array(
    z.object({
      key: z.string(),
      at: TopicAtSchema,
      startedAt: z.number(),
      members: z.array(z.string()),
      held: z.array(z.string()),
      heldSince: z.number().optional(),
      expired: z.literal(true).optional(),
    })
  ),
});

// Data the adapter produced, checked only as far as the merger relies on it.
const MessageSchema = z
  .object({
    conversation: z.object({ platform: z.string(), channel: z.string() }).passthrough(),
    messageId: z.string(),
    content: z.string(),
    timestamp: z.number(),
  })
  .passthrough() as unknown as z.ZodType<InboundMessage>;

const HandoverSchema = z.object({
  v: z.literal(1),
  at: z.number(),
  ns: z.string(),
  hosts: z.record(
    z.string(),
    z.object({
      key: z.string(),
      state: z.object({
        epoch: z.string(),
        link: z.object({
          sendSeq: z.number().int().nonnegative(),
          recv: z.number().int().nonnegative(),
          unacked: z.array(z.object({ seq: z.number().int().positive(), frame: z.string() })),
        }),
        seq: z.number().int().nonnegative(),
        children: z.array(z.object({ id: z.string(), pid: z.number().optional(), tail: z.string().optional() })),
        clis: z.array(
          z.object({
            cid: z.string(),
            argv: z.array(z.string()),
            cwd: z.string(),
            token: z.string(),
            env: z.record(z.string(), z.string()),
            tail: z.string().optional(),
          })
        ),
        runs: z.array(z.string()).optional(),
      }),
    })
  ),
  conversations: z.array(
    z.object({
      conversationId: z.string(),
      agentId: z.string(),
      token: z.string().min(1),
      agent: z.object({
        hostId: z.string(),
        childId: z.string(),
        def: z.string(),
        carriage: z.string().optional(),
        state: z.record(z.string(), z.unknown()),
      }),
      inTurn: z.literal(true).optional(),
    })
  ),
  inbox: z
    .array(
      z.object({
        conversationId: z.string(),
        agentId: z.string(),
        input: z.object({
          held: z.array(MessageSchema),
          queued: z.array(MessageSchema),
          solo: z.array(z.array(MessageSchema)),
        }),
      })
    )
    .optional(),
  delegation: DelegationSchema.optional(),
  runs: z
    .array(
      z.object({
        task: z.string(),
        planned: z.number(),
        startedAt: z.number(),
        manual: z.boolean(),
        host: z.string(),
        rid: z.string(),
      })
    )
    .optional(),
});

/** Owner-only, because it holds the agents' tokens: their one time on disk (security invariant 2). */
export function writeHandover(dir: string, handover: Handover): void {
  const file = path.join(dir, HANDOVER_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(handover), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * The handover the previous gateway process left, if there is a usable one — read once: the file is
 * gone afterwards whatever it held, so a later start never acts on it a second time, and the tokens
 * in it do not stay on disk (security invariant 2).
 */
export function takeHandover(dir: string, ns: string, now = Date.now()): Handover | undefined {
  const file = path.join(dir, HANDOVER_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  fs.rmSync(file, { force: true });
  let parsed: z.ZodSafeParseResult<Handover>;
  try {
    parsed = HandoverSchema.safeParse(JSON.parse(raw)) as z.ZodSafeParseResult<Handover>;
  } catch (e) {
    console.warn(`[handover] ${file} is not JSON (${(e as Error).message}); every agent starts fresh`);
    return undefined;
  }
  if (!parsed.success) {
    console.warn(`[handover] ${file} does not read as a handover (${parsed.error.issues[0]?.message ?? 'invalid'}); every agent starts fresh`);
    return undefined;
  }
  const h = parsed.data;
  if (h.ns !== ns) {
    console.warn(`[handover] ${file} was written by another gateway (namespace ${h.ns}); ignored`);
    return undefined;
  }
  if (now - h.at > HANDOVER_WAIT_MS) {
    console.log(`[handover] the previous process stopped ${Math.round((now - h.at) / 60_000)} min ago; its hosts have stopped what it left`);
    // The messages and the reports are not the hosts': they still go where they were meant to. The
    // runs the hosts stopped are still recorded, and wake whoever waited on them (ScheduleService.takeBack).
    return h.inbox?.length || h.delegation || h.runs?.length ? { ...h, hosts: {}, conversations: [] } : undefined;
  }
  return h;
}
