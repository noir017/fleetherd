import path from 'node:path';
import { instructionsHome } from '../../config/instructions.js';
import { tCli } from '../../core/i18n/cli.js';
import { agentHome, type HarnessProfile, type SkillHome } from './profile.js';

function codexSkillHomes(home: string): SkillHome[] {
  return [{ dir: path.join(home, '.agents', 'skills'), requires: path.join(home, '.codex') }];
}

export const codexProfile: HarnessProfile = {
  id: 'codex',
  gatewayEnvVar: 'OPENAI_BASE_URL',
  // PATH command (@agentclientprotocol/codex-acp), not bundled (~284 MB native binary).
  launch: (def) => ({ command: 'codex-acp', args: [...def.args] }),
  supportsTruncatedFork: true,
  compactionUpdates: true,
  quota: {
    // Push-only over ACP (`quota/status_update` / `quota/status`), keyed by the Codex home (its auth.json).
    key: (def) => {
      const codexHome = def.env['CODEX_HOME']?.trim();
      if (codexHome) return def.host ? `${def.host}:${codexHome}` : codexHome;
      const home = def.host ? `${def.host}:${def.env['HOME'] ?? '~'}` : agentHome(def);
      return `${home}\0codex`;
    },
  },
  doctor: {
    command: () => 'codex-acp',
    missingNote: (locale) => tCli(locale, 'doctor.detail.codexMissing'),
  },
  skillHomes: (home) => codexSkillHomes(home),
  skillReaders: [{ name: 'codex', homes: codexSkillHomes }],
  skillScanDirs: (opts) => [
    path.join(opts.home, '.codex', 'skills'),
    path.join(opts.home, '.agents', 'skills'),
    path.join(opts.cwd, '.codex', 'skills'),
    path.join(opts.cwd, '.agents', 'skills'),
  ],
  instructionsHome,
  instructionSources: (_def, home, _delivered, file) => ({
    delivered: file,
    summary: '`~/.codex/AGENTS.override.md`, when there is one',
    files: [
      {
        path: path.posix.join(home, '.codex', 'AGENTS.override.md'),
        note: 'codex reads this instead of AGENTS.md: while it exists, the gateway’s instructions do not reach codex',
      },
    ],
    ruleDirs: [],
  }),
};
