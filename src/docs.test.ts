import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SRC_ROOT } from './test-utils/import-graph.test-helpers.js';

/**
 * Holds together what coding agents read: AGENTS.md short enough to reach all of them whole, and each
 * security invariant's number in AGENTS.md, its section in docs/security-invariants.md, and the
 * comment beside each guard, which is what sends someone changing that code to the section.
 */

const REPO_ROOT = path.dirname(SRC_ROOT);

/** Codex cuts project instructions at 32 KiB; a `connect` agent gets only a note above that (daemon/project-context.ts). */
const AGENTS_MAX_BYTES = 20 * 1024;

/** Invariant number → the files whose guard must cite it. Put the comment beside the guard, not in the file header. */
const GUARDS: Readonly<Record<number, readonly string[]>> = {
  1: ['src/daemon/agent-acp.ts', 'src/core/permission-levels.ts', 'src/core/settings.ts'],
  2: ['src/ipc/protocol.ts', 'src/ipc/server.ts', 'src/daemon/handover.ts', 'src/daemon/conversation-token-registry.ts'],
  3: ['src/daemon/attachment-io.ts'],
  4: ['src/config/load.ts', 'src/daemon/settings-store.ts', 'src/daemon/iterate-repo.ts'],
  5: [
    'src/remote/binaries.ts',
    'src/daemon/remote-hosts.ts',
    'src/daemon/pod-admin.ts',
    'src/daemon/pod-peers.ts',
    'src/daemon/relay.ts',
    'src/daemon/skills-repo.ts',
    'src/daemon/schedule-service.ts',
    'src/daemon/shell-run.ts',
    'src/daemon/iterate-git.ts',
    'src/daemon/iterate-service.ts',
  ],
  6: [
    'src/daemon/delegation.ts',
    'src/daemon/cross-session.ts',
    'src/daemon/schedule-service.ts',
    'src/daemon/iterate-service.ts',
    'src/daemon/iterate-panel.ts',
    'src/platform/webui/plugins/host.ts',
  ],
  7: ['src/platform/webui/webpush.ts'],
  8: [
    'src/daemon/skills-store.ts',
    'src/daemon/review.ts',
    'src/daemon/review-run.ts',
    'src/daemon/harness/claude.ts',
    'src/daemon/harness/codex.ts',
    'src/daemon/harness/opencode.ts',
  ],
  9: ['src/daemon/file-reach.ts', 'src/daemon/file-panel.ts', 'src/platform/webui/server.ts', 'src/daemon/iterate-panel.ts', 'src/daemon/iterate-page.ts', 'src/daemon/iterate-git.ts'],
  10: ['src/daemon/instructions-panel.ts', 'src/daemon/harness/index.ts', 'src/platform/webui/server.ts'],
  11: [
    'src/daemon/external-mcp.ts',
    'src/daemon/external-calls.ts',
    'src/daemon/delegation.ts',
    'src/daemon/daemon-reverse.ts',
    'src/daemon/schedule-service.ts',
    'src/daemon/schedule-outbox.ts',
    'src/ipc/external-tools.ts',
  ],
  12: [
    'src/platform/webui/plugins/loader.ts',
    'src/platform/webui/plugins/host.ts',
    'src/platform/webui/server.ts',
    'src/core/plugin-roots.ts',
    'src/core/settings.ts',
    'src/daemon/plugins/trusted.ts',
  ],
};

/**
 * Go guards without a citation yet, to be added the next time the helper changes anyway: touching a
 * file under remote/ can replace the helper on every host, which stops the agents there.
 */
const WITH_NEXT_HELPER_CHANGE: Readonly<Record<string, number>> = {
  'remote/relay.go': 5,
  'remote/proc.go': 5,
};

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** The invariant numbers a source file's comments cite: "invariant 5", "Security invariant #5", "invariants 9 & 10". */
function citedInvariants(src: string): Set<number> {
  const text = src.replace(/\n\s*(?:\*|\/\/)?\s*/g, ' ');
  const cited = new Set<number>();
  for (const [, list] of text.matchAll(/\binvariants? (#?\d+(?:(?:, | & | and )#?\d+)*)/gi)) {
    for (const n of list!.match(/\d+/g)!) cited.add(Number(n));
  }
  return cited;
}

function numbersOf(text: string, line: RegExp): number[] {
  return [...text.matchAll(line)].map((m) => Number(m[1]));
}

describe('citedInvariants', () => {
  it('reads one number, a list, and a citation wrapped over two comment lines', () => {
    expect([...citedInvariants('// (AGENTS.md, security invariant 5)')]).toEqual([5]);
    expect([...citedInvariants('/** Security invariants 9 & 10. */')]).toEqual([9, 10]);
    expect([...citedInvariants('/**\n * AGENTS.md security\n   * invariant #11).\n */')]).toEqual([11]);
    expect([...citedInvariants('// keeps the invariant: 3 of them')]).toEqual([]);
  });
});

describe('AGENTS.md', () => {
  it('is short enough to reach every agent whole', () => {
    const bytes = Buffer.byteLength(read('AGENTS.md'));
    expect(bytes, `AGENTS.md is ${bytes} bytes; move detail into docs/ or a module README`).toBeLessThanOrEqual(AGENTS_MAX_BYTES);
  });
});

describe('security invariants', () => {
  const numbers = Object.keys(GUARDS).map(Number);

  it('have the same numbers in AGENTS.md and docs/security-invariants.md', () => {
    const section = read('AGENTS.md').split(/^## /m).find((s) => s.startsWith('Security invariants\n')) ?? '';
    expect(numbersOf(section, /^(\d+)\. \*\*/gm), 'the numbered list in AGENTS.md').toEqual(numbers);
    expect(numbersOf(read('docs/security-invariants.md'), /^## (\d+)\. /gm), 'the sections of docs/security-invariants.md').toEqual(numbers);
  });

  it('are cited beside every guard', () => {
    const missing: string[] = [];
    for (const [n, files] of Object.entries(GUARDS)) {
      for (const file of files) {
        if (!citedInvariants(read(file)).has(Number(n))) missing.push(`${file}: no comment citing security invariant ${n}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('list a Go guard as pending only until it cites its number', () => {
    const cited = Object.entries(WITH_NEXT_HELPER_CHANGE).filter(([file, n]) => citedInvariants(read(file)).has(n));
    expect(cited.map(([file]) => file), 'cited now: move these to GUARDS').toEqual([]);
  });
});
