import type { ConversationAddress } from '../core/conversation.js';
import { StateFile } from '../platform/state-file.js';
import type { ConversationId } from '../types.js';
import type { WorktreePlan } from './worktree-git.js';

/** One proposed sub-task waiting on a confirmation card. */
export interface ProposedItem {
  agent: string;
  text: string;
  cwd?: string;
  title?: string;
  model?: string;
  options?: Record<string, string>;
  worktree?: WorktreePlan;
}

/** One conversation's pending confirmation card, persisted so it survives gateway restarts. */
export interface PendingProposal {
  key: ConversationId;
  at: { platform: string; address: ConversationAddress };
  items: ProposedItem[];
  expiresAt: number;
  messageId?: string;
}

interface ProposalsFile {
  version: 1;
  proposals: PendingProposal[];
}

const VERSION = 1;

export class ProposalStore {
  private readonly items = new Map<ConversationId, PendingProposal>();
  private readonly stateFile: StateFile;

  constructor(
    private readonly file: string,
    private readonly log: (line: string) => void = (l) => console.warn(l)
  ) {
    this.stateFile = new StateFile(file, {
      tag: 'delegation',
      unsaved: 'pending sub-agent confirmation cards will not be saved',
      lost: 'Pending sub-agent confirmation cards started empty.',
      log: this.log,
    });
    for (const p of this.read()) this.items.set(p.key, p);
  }

  get(key: ConversationId): PendingProposal | undefined {
    return this.items.get(key);
  }

  all(): PendingProposal[] {
    return [...this.items.values()];
  }

  set(proposal: PendingProposal): void {
    this.items.set(proposal.key, {
      ...proposal,
      at: { platform: proposal.at.platform, address: { ...proposal.at.address } },
      items: proposal.items.map((item) => ({
        ...item,
        ...(item.options ? { options: { ...item.options } } : {}),
        ...(item.worktree ? { worktree: { ...item.worktree } } : {}),
      })),
    });
    this.write();
  }

  remove(key: ConversationId): boolean {
    if (!this.items.delete(key)) return false;
    this.write();
    return true;
  }

  private read(): PendingProposal[] {
    const res = this.stateFile.read();
    if ('missing' in res) return [];
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.write());
      return [];
    }
    if (!Array.isArray(res.data.proposals)) {
      this.stateFile.recover('it has no proposals list', () => this.write());
      return [];
    }
    return res.data.proposals.filter(isPendingProposal);
  }

  private write(): void {
    const data: ProposalsFile = { version: VERSION, proposals: [...this.items.values()] };
    try {
      this.stateFile.write(`${JSON.stringify(data, null, 2)}\n`);
    } catch (e) {
      this.log(`[delegation] could not write ${this.file}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!isRecord(v)) return false;
  return Object.values(v).every((x) => typeof x === 'string');
}

function isWorktreePlan(v: unknown): v is WorktreePlan {
  if (!isRecord(v)) return false;
  return (
    typeof v.name === 'string' &&
    typeof v.branch === 'string' &&
    typeof v.repoRoot === 'string' &&
    typeof v.path === 'string' &&
    (v.baseBranch === undefined || typeof v.baseBranch === 'string') &&
    typeof v.baseSha === 'string' &&
    (v.host === undefined || typeof v.host === 'string')
  );
}

function isProposedItem(v: unknown): v is ProposedItem {
  if (!isRecord(v)) return false;
  return (
    typeof v.agent === 'string' &&
    typeof v.text === 'string' &&
    (v.cwd === undefined || typeof v.cwd === 'string') &&
    (v.title === undefined || typeof v.title === 'string') &&
    (v.model === undefined || typeof v.model === 'string') &&
    (v.options === undefined || isStringRecord(v.options)) &&
    (v.worktree === undefined || isWorktreePlan(v.worktree))
  );
}

function isPendingProposal(v: unknown): v is PendingProposal {
  if (!isRecord(v)) return false;
  if (typeof v.key !== 'string' || typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt)) return false;
  if (v.messageId !== undefined && typeof v.messageId !== 'string') return false;
  if (!isRecord(v.at) || typeof v.at.platform !== 'string' || !isRecord(v.at.address)) return false;
  if (typeof v.at.address.channel !== 'string') return false;
  if (v.at.address.thread !== undefined && typeof v.at.address.thread !== 'string') return false;
  if (!Array.isArray(v.items) || v.items.length === 0) return false;
  return v.items.every(isProposedItem);
}
