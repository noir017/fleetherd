import type { PromptResponse, SessionUpdate } from '@agentclientprotocol/sdk';
import { addTokens } from '../core/token-count.js';
import type { Money, TurnUsage, TokenCount } from '../types.js';
import { readSubagentStamp } from './acp-native-subagents.js';
import { autonomousResultOrigin, claudeAttribution } from './agent-acp-translate.js';

/** What a prompt came to: its answer, nothing when it broke off, `unsent` when the agent never got it. */
export type PromptEnd = PromptResponse | 'unsent' | undefined;

/** The meter in plain data, for the next gateway process. */
export interface TurnMeterState {
  session?: string;
  fresh?: true;
  tokens?: TokenCount;
  short?: true;
  cost?: Money;
  lastAmount?: number;
  agents: string[];
  calls: string[];
  counted: number;
}

/**
 * What one agent session uses, turn by turn, off what its harness says on the way: the answers to
 * its prompts for tokens, `usage_update` for money, its updates for the sub-agents it starts. The
 * shapes were recorded on the real adapters (2026-12-24, claude-agent-acp 0.119.2, codex-acp 2.5.0)
 * and are replayed in the test; README.md, "What a turn used", has what they leave out.
 */
export class TurnMeter {
  private session: string | undefined;
  /** Opened by this process, and no turn of it told of yet. */
  private fresh = false;
  private tokens: TokenCount | undefined;
  private short = false;
  private cost: Money | undefined;
  private lastAmount: number | undefined;
  /** Prompts of this turn the agent got, and those it has not answered. */
  private prompts = 0;
  private readonly open = new Set<symbol>();
  /** It worked with no prompt open. */
  private alone = false;
  /** Sub-agents by their own ids, and by the calls that start them where a harness gives no more than that. */
  private readonly agents = new Set<string>();
  private readonly calls = new Set<string>();
  private counted = 0;

  /** The harness began a conversation: nothing was used in it yet. */
  sessionOpened(id: string): void {
    this.session = id;
    this.fresh = true;
    this.cost = undefined;
    this.lastAmount = undefined;
  }

  /** A prompt is on its way; what this returns takes how it ended. */
  sent(session: string): (end: PromptEnd) => void {
    const mark = Symbol(session);
    this.session = session;
    this.prompts++;
    this.open.add(mark);
    return (end) => {
      // Of a turn that is over: its tokens still count, with the next one's.
      const mine = this.open.delete(mark);
      if (end === 'unsent') {
        if (mine) this.prompts--;
        return;
      }
      const tokens = end && tokensOf(end);
      if (tokens) this.tokens = addTokens(this.tokens, tokens);
      else if (mine) this.short = true;
    };
  }

  heard(update: SessionUpdate, inTurn: boolean): void {
    if (update.sessionUpdate === 'usage_update') return this.paid(update, inTurn);
    const stamp = readSubagentStamp(update._meta);
    if (stamp?.task?.kind === 'spawned' && stamp.task.taskType === 'agent') this.agents.add(stamp.task.id);
    const tool = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update';
    if (tool && this.startedByCall(update)) return;
    const says = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'agent_message_chunk';
    if (!inTurn && says && !stamp && claudeAttribution(update._meta).parent === undefined) this.alone = true;
  }

  private paid(update: Extract<SessionUpdate, { sessionUpdate: 'usage_update' }>, inTurn: boolean): void {
    const cost = moneyOf(update.cost);
    if (!cost) return;
    const spent = cost.amount !== this.lastAmount;
    this.cost = cost;
    this.lastAmount = cost.amount;
    // A cycle claude runs by itself is in the cost and in no prompt's tokens (acp-agent.js, "Skip autonomous
    // results"). One that cost nothing is a placeholder: several tasks that ended get one answer.
    if (!spent || autonomousResultOrigin(update) === undefined) return;
    this.short = true;
    if (!inTurn) this.alone = true;
  }

  /** The call that starts a sub-agent, as each harness has it. True: it is only news of one codex runs. */
  private startedByCall(update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>): boolean {
    const input = isRecord(update.rawInput) ? update.rawInput : {};
    if (typeof input.agentThreadId === 'string') {
      this.agents.add(input.agentThreadId);
      // codex counts its own thread alone.
      if (input.activityKind === 'started' || input.activityKind === 'interacted') this.short = true;
      return true;
    }
    const agy = /^Run (?:invoke|browser)_subagent$/.test(update.title?.trim() ?? '');
    if (agy || typeof input.subagent_type === 'string' || claudeAttribution(update._meta).spawnsSubagent) this.calls.add(update.toolCallId);
    return false;
  }

  /** The agent did something since the last turn ended with no prompt open: that is a turn too. */
  get workedAlone(): boolean {
    return this.alone;
  }

  /** What the last process left unanswered will not be heard. */
  lost(): void {
    this.short = true;
  }

  /** The turn is over. Undefined when nothing of it reached the agent: that is none. */
  end(): TurnUsage | undefined {
    const ran = this.prompts > 0 || this.alone;
    const short = this.short || this.open.size > 0;
    this.prompts = 0;
    this.open.clear();
    if (!ran || this.session === undefined) return undefined;
    const started = Math.max(this.agents.size, this.calls.size);
    // An interrupted turn answers with zeros: that is nothing reported, not nothing used.
    const tokens = this.tokens?.total ? this.tokens : undefined;
    const used: TurnUsage = {
      session: this.session,
      ...(this.fresh ? { opened: true } : {}),
      ...(tokens ? { tokens, ...(short ? { tokensShort: true } : {}) } : {}),
      ...(this.cost ? { sessionCost: this.cost } : {}),
      subagents: started - this.counted,
    };
    this.counted = started;
    this.fresh = false;
    this.tokens = undefined;
    this.short = false;
    this.cost = undefined;
    this.alone = false;
    return used;
  }

  /** Prompts still out are not in it: the ledger hands those over, and the next process puts them out again. */
  snapshot(): TurnMeterState {
    return {
      ...(this.session !== undefined ? { session: this.session } : {}),
      ...(this.fresh ? { fresh: true } : {}),
      ...(this.tokens ? { tokens: this.tokens } : {}),
      ...(this.short ? { short: true } : {}),
      ...(this.cost ? { cost: this.cost } : {}),
      ...(this.lastAmount !== undefined ? { lastAmount: this.lastAmount } : {}),
      agents: [...this.agents],
      calls: [...this.calls],
      counted: this.counted,
    };
  }

  restore(from: TurnMeterState): void {
    this.session = from.session;
    this.fresh = from.fresh === true;
    this.tokens = from.tokens;
    this.short = from.short === true;
    this.cost = from.cost;
    this.lastAmount = from.lastAmount;
    for (const id of from.agents) this.agents.add(id);
    for (const id of from.calls) this.calls.add(id);
    this.counted = from.counted;
  }
}

/**
 * The tokens a prompt's answer reports, zeros included; undefined when it reports none. By model first:
 * claude's own total leaves its sub-agents out, and is zero for a turn that was stopped where the rows
 * by model are not.
 */
export function tokensOf(answer: PromptResponse): TokenCount | undefined {
  const quota = isRecord(answer._meta) && isRecord(answer._meta.quota) ? answer._meta.quota : {};
  const rows = Array.isArray(quota.model_usage) ? quota.model_usage : [];
  const byModel = rows.reduce<TokenCount | undefined>((sum, row) => {
    const count = isRecord(row) ? countOf(row.token_count) : undefined;
    return count ? addTokens(sum, count) : sum;
  }, undefined);
  const all = [byModel, countOf(quota.token_count), countOf(answer.usage)];
  return all.find((c) => c && c.total > 0) ?? all.find((c) => c !== undefined);
}

/** One count, under the names ACP, claude-agent-acp and codex-acp each give its parts. */
function countOf(v: unknown): TokenCount | undefined {
  if (!isRecord(v)) return undefined;
  const of = (...names: string[]): number => {
    const n = names.map((name) => v[name]).find((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0);
    return typeof n === 'number' ? n : 0;
  };
  const parts = {
    input: of('inputTokens'),
    cacheRead: of('cachedInputTokens', 'cachedReadTokens'),
    cacheWrite: of('cachedWriteTokens', 'cacheWriteInputTokens'),
    output: of('outputTokens'),
  };
  return { total: of('totalTokens') || parts.input + parts.cacheRead + parts.cacheWrite + parts.output, ...parts };
}

/** Money is what names a currency: CodeBuddy reports credits, one call at a time, with an empty one. */
function moneyOf(cost: unknown): Money | undefined {
  if (!isRecord(cost) || typeof cost.amount !== 'number' || !Number.isFinite(cost.amount) || cost.amount < 0) return undefined;
  return typeof cost.currency === 'string' && /^[A-Za-z]{3}$/.test(cost.currency) ? { amount: cost.amount, currency: cost.currency.toUpperCase() } : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
