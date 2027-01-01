import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatPluginCliActionParams,
  formatPluginCliActionUsage,
  formatPluginCliHelp,
  parsePluginCliArgs,
} from '../../ipc/plugin-cli.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME, parseGatewayPluginManifest } from './manifest.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

function loadIterationManifest() {
  const manifestPath = path.join(REPO_ROOT, 'plugins', 'iteration', GATEWAY_PLUGIN_MANIFEST_FILENAME);
  const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const parsed = parseGatewayPluginManifest(raw);
  if (!parsed.ok) throw new Error(`invalid iteration manifest: ${parsed.error}`);
  return parsed.manifest;
}

describe('iteration plugin standalone CLI (`iterations`)', () => {
  it('declares `iterations` covering every manage.* action with single-source-of-truth param docs', () => {
    const manifest = loadIterationManifest();
    const cli = manifest.contributes?.cli;
    expect(cli).toBeDefined();
    expect(cli!.name).toBe('iterations');

    const manageActions = (manifest.contributes?.sessionActions ?? []).filter((a) => a.id.startsWith('manage.'));
    expect(manageActions.length).toBe(19);

    const coveredActions = new Set(cli!.subcommands.map((s) => s.action));
    for (const action of manageActions) {
      expect(coveredActions.has(action.id), `missing CLI subcommand for ${action.id}`).toBe(true);
    }

    // Single source of truth: only JSON-stdin actions (manage.create, manage.settings) keep explicit params.
    for (const action of manageActions) {
      if (action.id === 'manage.create' || action.id === 'manage.settings') {
        expect(action.params, `${action.id} should document JSON stdin fields`).toBeTruthy();
      } else {
        expect(action.params, `${action.id} must not duplicate params in sessionActions`).toBeUndefined();
      }
    }

    // `view` is declared before `list` so `plugin-actions` derives manage.view params from `view`.
    const firstView = cli!.subcommands.find((s) => s.action === 'manage.view');
    expect(firstView?.name).toBe('view');
    expect(formatPluginCliActionParams(firstView!)).toBe('{ iteration: string, task?: string, all?: boolean, body?: boolean }');
    expect(formatPluginCliActionUsage('iterations', firstView!)).toBe('iterations view <iteration> [task] [--all] [--body]');
    const manageViewAction = manageActions.find((a) => a.id === 'manage.view');
    expect(manageViewAction?.title).toContain('unfinished');
    expect(manageViewAction?.title).toContain('all');
    expect(firstView?.description).toContain('unfinished');
    expect(firstView?.description).toContain('--all');

    // Top-level help renders cleanly.
    const help = formatPluginCliHelp(cli!);
    expect(help).toContain('Usage: iterations <subcommand>');
    expect(help).toContain('list');
    expect(help).toContain('view <iteration> [task] [options]');
    expect(help).toContain('complete <iteration> [options]');
  });

  const cases: Array<{
    name: string;
    argv: string[];
    action: string;
    params: Record<string, unknown>;
    readJsonFromStdin?: boolean;
  }> = [
    { name: 'list', argv: ['list'], action: 'manage.view', params: {} },
    {
      name: 'view iteration',
      argv: ['view', 'i1'],
      action: 'manage.view',
      params: { iteration: 'i1' },
    },
    {
      name: 'view iteration all',
      argv: ['view', 'i1', '--all'],
      action: 'manage.view',
      params: { iteration: 'i1', all: true },
    },
    {
      name: 'view task with body',
      argv: ['view', 'i1', 't2', '--body'],
      action: 'manage.view',
      params: { iteration: 'i1', task: 't2', body: true },
    },
    {
      name: 'create via stdin json',
      argv: ['create', '--json', '-'],
      action: 'manage.create',
      params: {},
      readJsonFromStdin: true,
    },
    {
      name: 'settings show',
      argv: ['settings', 'i1'],
      action: 'manage.settings',
      params: { iteration: 'i1' },
    },
    {
      name: 'settings update via stdin json',
      argv: ['settings', 'i1', '--json', '-'],
      action: 'manage.settings',
      params: { iteration: 'i1' },
      readJsonFromStdin: true,
    },
    {
      name: 'add text',
      argv: ['add', 'i1', '--text', 'First task', '--request-id', 'r1'],
      action: 'manage.tasks.add',
      params: { iteration: 'i1', text: 'First task', requestId: 'r1' },
    },
    {
      name: 'add tasks json',
      argv: ['add', 'i1', '--tasks', '[{"title":"T1"}]'],
      action: 'manage.tasks.add',
      params: { iteration: 'i1', tasks: [{ title: 'T1' }] },
    },
    {
      name: 'add via stdin json',
      argv: ['add', 'i1', '--json', '-'],
      action: 'manage.tasks.add',
      params: { iteration: 'i1' },
      readJsonFromStdin: true,
    },
    {
      name: 'edit',
      argv: [
        'edit', 'i1', 't1',
        '--body', 'new body',
        '--criteria', 'done',
        '--agent', 'cc',
        '--model', 'opus',
        '--method', 'tdd',
        '--needs', '["t0"]',
        '--priority', '10',
        '--expected-revision', '2',
        '--request-id', 'r2',
      ],
      action: 'manage.task.edit',
      params: {
        iteration: 'i1',
        task: 't1',
        body: 'new body',
        criteria: 'done',
        agent: 'cc',
        model: 'opus',
        method: 'tdd',
        needs: ['t0'],
        priority: 10,
        expectedRevision: 2,
        requestId: 'r2',
      },
    },
    {
      name: 'move',
      argv: ['move', 'i1', 't2', '--before', 't1', '--expected-revision', '3', '--request-id', 'r3'],
      action: 'manage.task.move',
      params: { iteration: 'i1', task: 't2', before: 't1', expectedRevision: 3, requestId: 'r3' },
    },
    {
      name: 'cancel',
      argv: ['cancel', 'i1', 't2', '--reason', 'obsolete', '--expected-revision', '4', '--request-id', 'r4'],
      action: 'manage.task.cancel',
      params: { iteration: 'i1', task: 't2', reason: 'obsolete', expectedRevision: 4, requestId: 'r4' },
    },
    {
      name: 'verify',
      argv: ['verify', 'i1', 't1', 'pass', '--rev', '1', '--basis', 'all tests pass', '--ask-person'],
      action: 'manage.verify',
      params: { iteration: 'i1', task: 't1', decision: 'pass', rev: 1, basis: 'all tests pass', askPerson: true },
    },
    {
      name: 'inspect',
      argv: ['inspect', 'i1', 't1'],
      action: 'manage.inspect',
      params: { iteration: 'i1', task: 't1' },
    },
    {
      name: 'accept',
      argv: ['accept', 'i1', 't1', '2', '--anyway', '--expected-revision', '5', '--request-id', 'r5'],
      action: 'manage.accept',
      params: { iteration: 'i1', task: 't1', outputRev: 2, anyway: true, expectedRevision: 5, requestId: 'r5' },
    },
    {
      name: 'reject',
      argv: ['reject', 'i1', 't1', '2', '--reason', 'fix bug', '--request-id', 'r6'],
      action: 'manage.reject',
      params: { iteration: 'i1', task: 't1', outputRev: 2, reason: 'fix bug', requestId: 'r6' },
    },
    {
      name: 'approve single',
      argv: ['approve', 'i1', 't3', '--request-id', 'r7'],
      action: 'manage.approve',
      params: { iteration: 'i1', task: 't3', requestId: 'r7' },
    },
    {
      name: 'approve multiple',
      argv: ['approve', 'i1', '--tasks', 't3', '--tasks', 't4'],
      action: 'manage.approve',
      params: { iteration: 'i1', tasks: ['t3', 't4'] },
    },
    {
      name: 'verification',
      argv: ['verification', 'i1', 't1', 'waive', '--request-id', 'r8'],
      action: 'manage.verification',
      params: { iteration: 'i1', task: 't1', verify: 'waive', requestId: 'r8' },
    },
    {
      name: 'retry',
      argv: ['retry', 'i1', 't1', '--request-id', 'r9'],
      action: 'manage.retry',
      params: { iteration: 'i1', task: 't1', requestId: 'r9' },
    },
    {
      name: 'landing-retry',
      argv: ['landing-retry', 'i1'],
      action: 'manage.landing.retry',
      params: { iteration: 'i1' },
    },
    {
      name: 'pause with --now',
      argv: ['pause', 'i1', '--now', '--request-id', 'r10'],
      action: 'manage.pause',
      params: { iteration: 'i1', now: true, requestId: 'r10' },
    },
    {
      name: 'resume',
      argv: ['resume', 'i1', '--request-id', 'r11'],
      action: 'manage.resume',
      params: { iteration: 'i1', requestId: 'r11' },
    },
    {
      name: 'complete',
      argv: ['complete', 'i1', '--basis', 'goal met', '--evidence', 't1', '--evidence', 't2@v1', '--request-id', 'r12'],
      action: 'manage.complete',
      params: { iteration: 'i1', basis: 'goal met', evidence: ['t1', 't2@v1'], requestId: 'r12' },
    },
    {
      name: 'terminate',
      argv: ['terminate', 'i1', '--request-id', 'r13'],
      action: 'manage.terminate',
      params: { iteration: 'i1', requestId: 'r13' },
    },
  ];

  it('parses every manage.* subcommand into the exact action and params expected by the plugin', () => {
    const manifest = loadIterationManifest();
    const cli = manifest.contributes!.cli!;

    const testedActions = new Set<string>();
    for (const tc of cases) {
      const res = parsePluginCliArgs(cli, tc.argv);
      expect(res.kind, `${tc.name}: ${res.kind === 'error' ? res.message : ''}`).toBe('call');
      if (res.kind !== 'call') continue;
      expect(res.action, tc.name).toBe(tc.action);
      expect(res.params, tc.name).toEqual(tc.params);
      expect(res.readJsonFromStdin, tc.name).toBe(tc.readJsonFromStdin ?? false);
      testedActions.add(res.action);
    }

    // Ensure the test matrix covers every manage.* action declared in the manifest.
    const allManage = (manifest.contributes?.sessionActions ?? [])
      .map((a) => a.id)
      .filter((id) => id.startsWith('manage.'));
    expect([...testedActions].sort()).toEqual([...allManage].sort());
  });
});
