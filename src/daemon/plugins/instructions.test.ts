import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTRUCTIONS_MAX_BYTES } from '../instructions.js';
import { PluginInstructionsStore } from './instructions.js';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-plugin-instr-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PluginInstructionsStore', () => {
  it('reuses instruction validation rules (NUL, CRLF normalization, 32 KiB limit)', () => {
    const dir = makeTempDir();
    const store = new PluginInstructionsStore({ baseDir: dir });

    const nul = store.propose('super-agent', {
      content: 'hello\0world',
      reason: 'invalid nul',
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(nul.ok).toBe(false);
    if (!nul.ok) expect(nul.code).toBe('invalid_content');

    const oversize = store.propose('super-agent', {
      content: 'a'.repeat(INSTRUCTIONS_MAX_BYTES + 1),
      reason: 'too large',
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(oversize.ok).toBe(false);
    if (!oversize.ok) expect(oversize.code).toBe('invalid_content');

    const crlf = store.propose('super-agent', {
      content: 'line1\r\nline2\r\n',
      reason: 'normalize newlines',
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(crlf.ok).toBe(true);
    if (crlf.ok) {
      expect(crlf.proposal.proposedContent).toBe('line1\nline2\n');
      expect(crlf.proposal.diff).toContain('+line1');
      expect(crlf.proposal.diff).toContain('+line2');
    }
  });

  it('enforces confirmation, non-duty/work role, non-same-turn approval, and expiry', () => {
    const dir = makeTempDir();
    let now = 1_700_000_000_000;
    const store = new PluginInstructionsStore({ baseDir: dir, clock: { now: () => now } });

    const proposed = store.propose('super-agent', {
      content: 'Always summarize before acting.\n',
      reason: 'clearer summaries',
      proposer: 'chat:main:conv-1',
      proposerRole: 'main',
      proposerConversationId: 'conv-1',
      proposerTurn: 5,
      ttlMs: 60_000,
    });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    const proposalId = proposed.proposal.id;

    // Unconfirmed apply must fail and active instructions remain empty.
    const unconfirmed = store.applyProposal('super-agent', {
      proposalId,
      confirmed: false,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.code).toBe('confirmation_required');
    expect(store.getActive('super-agent').activeVersion).toBe(0);

    // Duty and work sessions cannot self-approve even with confirmed=true.
    for (const role of ['duty', 'work'] as const) {
      const blocked = store.applyProposal('super-agent', {
        proposalId,
        confirmed: true,
        actor: `chat:${role}`,
        callerRole: role,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe('duty_cannot_self_approve');
    }

    // Same conversation & same turn cannot self-approve.
    const sameTurn = store.applyProposal('super-agent', {
      proposalId,
      confirmed: true,
      actor: 'chat:main:conv-1',
      callerRole: 'main',
      callerConversationId: 'conv-1',
      callerTurn: 5,
    });
    expect(sameTurn.ok).toBe(false);
    if (!sameTurn.ok) expect(sameTurn.code).toBe('same_turn_self_approval');

    // Expire the proposal and verify it cannot be applied.
    now += 61_000;
    const expired = store.applyProposal('super-agent', {
      proposalId,
      confirmed: true,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
      callerConversationId: 'conv-1',
      callerTurn: 6,
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe('proposal_expired');
    expect(store.getActive('super-agent').activeVersion).toBe(0);
    expect(store.getActive('super-agent').content).toBe('');
  });

  it('rejects concurrent same-base proposal after first applies, supports rollback, and persists active only across restart', () => {
    const dir = makeTempDir();
    const store = new PluginInstructionsStore({ baseDir: dir });

    const p1 = store.propose('super-agent', {
      content: 'Rule A\n',
      reason: 'first change',
      baseVersion: 0,
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    const p2 = store.propose('super-agent', {
      content: 'Rule B\n',
      reason: 'competing change on same base',
      baseVersion: 0,
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(p1.ok && p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;

    const applied1 = store.applyProposal('super-agent', {
      proposalId: p1.proposal.id,
      confirmed: true,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
    });
    expect(applied1.ok).toBe(true);
    if (applied1.ok) {
      expect(applied1.active.activeVersion).toBe(1);
      expect(applied1.active.content).toBe('Rule A\n');
    }

    // Competing proposal on stale baseVersion=0 is superseded / rejected.
    const applied2 = store.applyProposal('super-agent', {
      proposalId: p2.proposal.id,
      confirmed: true,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
    });
    expect(applied2.ok).toBe(false);
    if (!applied2.ok) expect(applied2.code).toBe('proposal_not_pending');

    // Propose v2 and apply it, plus leave an unconfirmed v3 pending.
    const p3 = store.propose('super-agent', {
      content: 'Rule A\nRule C\n',
      reason: 'add rule C',
      baseVersion: 1,
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    const applied3 = store.applyProposal('super-agent', {
      proposalId: p3.proposal.id,
      confirmed: true,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
    });
    expect(applied3.ok).toBe(true);

    const pendingDraft = store.propose('super-agent', {
      content: 'Unconfirmed draft\n',
      reason: 'draft only',
      baseVersion: 2,
      proposer: 'chat:ordinary',
      proposerRole: 'ordinary',
    });
    expect(pendingDraft.ok).toBe(true);

    // Reload store (simulating gateway restart) — only active v2 is active, not pending draft.
    const reloaded = new PluginInstructionsStore({ baseDir: dir });
    const activeAfterRestart = reloaded.getActive('super-agent');
    expect(activeAfterRestart.activeVersion).toBe(2);
    expect(activeAfterRestart.content).toBe('Rule A\nRule C\n');
    expect(activeAfterRestart.pendingCount).toBe(1);

    // Rollback to v1 requires confirm=true and non-duty role.
    const badRb = reloaded.rollback('super-agent', {
      targetVersion: 1,
      confirmed: false,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
    });
    expect(badRb.ok).toBe(false);

    const rb = reloaded.rollback('super-agent', {
      targetVersion: 1,
      confirmed: true,
      actor: 'chat:ordinary',
      callerRole: 'ordinary',
      reason: 'revert rule C',
    });
    expect(rb.ok).toBe(true);
    if (rb.ok) {
      expect(rb.active.activeVersion).toBe(3);
      expect(rb.active.content).toBe('Rule A\n');
      expect(rb.version.rollbackFrom).toBe(1);
    }

    // Restart again -> loads v3 (content of v1) only.
    const reloaded2 = new PluginInstructionsStore({ baseDir: dir });
    expect(reloaded2.getActive('super-agent').activeVersion).toBe(3);
    expect(reloaded2.getActive('super-agent').content).toBe('Rule A\n');
  });
});
