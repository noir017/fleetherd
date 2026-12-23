import { describe, expect, it } from 'vitest';
import { installsOnly } from './iterate-tree.js';

/** The scripts of iterate-tree.ts are run by iterate-git.test.ts, on real copies. */

describe('a setup command', () => {
  it.each([
    'npm ci',
    'npm install --no-audit --no-fund',
    'npm ci --ignore-scripts && npm --prefix web ci',
    'cd web && npm ci',
    'corepack enable; pnpm install --frozen-lockfile',
    'CI=1 yarn install --immutable',
    'yarn',
    'bun install',
    'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt',
    'python3 -m venv .venv\n. .venv/bin/activate\npip install -U pip pytest==8.1.0 -r requirements/dev.txt',
    '.venv/bin/python -m pip install --requirement=requirements-dev.txt',
  ])('that only installs is run once for the same files: %s', (setup) => expect(installsOnly(setup)).toBe(true));

  it.each([
    '',
    'npm',
    'bun',
    'npm run setup',
    'npm ci && npm run build',
    'npm ci && npx prisma generate',
    'npm install ./packages/one',
    'npm ci > log',
    'npm ci || true',
    'npm ci & wait',
    'npm ci $(cat flags)',
    'make deps',
    'pip install .',
    'pip install .[dev]',
    'pip install -e .',
    'pip install -r dev.txt',
    'python setup.py install',
    'cargo build',
    'uv sync',
    'cp ~/app.env .env',
  ])('that may do more is run for every commit: %s', (setup) => expect(installsOnly(setup)).toBe(false));
});
