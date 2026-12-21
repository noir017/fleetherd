import type { AgentDef } from '../config/schema.js';
import type { QuotaPool } from '../types.js';
import { customOptionsOf, type AcpOptionState } from './agent-acp-options.js';
import type { QuotaHub } from './quota-hub.js';
import { extractAccountFromHeaders } from './quota-meter.js';

/**
 * One session's part in its agent's quota (quota-hub.ts): it says when it would like a reading and
 * which account and model it is on, and reads nothing itself. What the conversation shows is
 * composed from the hub when its status is sent.
 */
export class SessionQuota {
  /** Whether this session has asked for a reading yet (firstOutput). */
  private asked = false;
  private account: string | undefined;
  /** The cwd of the turn running, while one is. */
  private running: string | undefined;

  constructor(
    private readonly def: AgentDef,
    private readonly conversationId: string,
    private readonly options: AcpOptionState,
    private readonly hub: QuotaHub | undefined,
    private readonly isDisposed: () => boolean
  ) {}

  /** Tell the hub this session's account and model: they decide which pools it shows, and how. */
  report(): void {
    if (!this.hub || this.isDisposed()) return;
    const model = this.options.liveModel;
    this.hub.facts(this.def, this.conversationId, {
      ...(this.account ? { account: this.account } : {}),
      options: customOptionsOf(this.options.liveConfigOptions),
      ...(model ? { model } : {}),
    });
  }

  /** The upstream account a relay response named (`quotaAccountHeader`). */
  observeRelayHeaders(headers: Record<string, string>): void {
    const cfg = this.def.quotaAccountHeader;
    if (!cfg || this.isDisposed()) return;
    const account = extractAccountFromHeaders(headers, cfg);
    if (!account || account === this.account) return;
    this.account = account;
    this.report();
  }

  /** The harness reported quota by itself (claude's rate-limit events). */
  record(pools: QuotaPool[]): void {
    if (!this.hub || this.isDisposed()) return;
    this.hub.record(this.def, pools);
  }

  /**
   * A turn starts: say so, and what this session is on. Not a reading — asking now would race the
   * agent's own start: a web agent's browser for this account is often still opening, its quota
   * command then has nothing for the account, and the strip went blank for the whole turn
   * (measured 2026-11-21).
   */
  turnStarted(cwd: string): void {
    if (!this.hub || this.isDisposed()) return;
    this.running = cwd;
    this.hub.busy(this.def, cwd, this.conversationId, true);
    this.report();
  }

  /** The turn showed its first output: the agent is up, so read — once per session. */
  firstOutput(cwd: string): void {
    if (!this.asked) this.demand(cwd);
  }

  /** A turn ended, however: read what it spent. */
  turnEnded(cwd: string): void {
    this.idle();
    this.demand(cwd);
  }

  dispose(): void {
    this.idle();
  }

  private idle(): void {
    if (this.running === undefined) return;
    this.hub?.busy(this.def, this.running, this.conversationId, false);
    this.running = undefined;
  }

  private demand(cwd: string): void {
    if (!this.hub || this.isDisposed()) return;
    this.asked = true;
    void this.hub.demand(this.def, cwd).catch(() => {});
  }
}
