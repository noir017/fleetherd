import { describe, expect, it } from 'vitest';
import {
  formatPluginCliActionParams,
  formatPluginCliActionUsage,
  formatPluginCliHelp,
  formatPluginCliSubcommandHelp,
  parseJsonObjectPayload,
  parsePluginCliArgs,
  validateRequiredFields,
  type PluginCliSpec,
} from './plugin-cli.js';

const DEMO_SPEC: PluginCliSpec = {
  name: 'demo',
  description: 'Manage demo iterations',
  subcommands: [
    {
      name: 'pause',
      action: 'manage.pause',
      description: 'Pause an iteration',
      args: [
        { name: 'iteration', description: 'Iteration id' },
        { name: 'reason', required: false, description: 'Optional reason' },
      ],
      options: [
        { name: 'now', short: 'n', type: 'boolean', description: 'Pause immediately' },
        { name: 'delay', short: 'd', type: 'integer', description: 'Delay in seconds' },
        { name: 'weight', type: 'number', description: 'Priority weight' },
        { name: 'tag', short: 't', type: 'string[]', description: 'Repeatable tags' },
        { name: 'score', type: 'number[]', description: 'Numeric scores' },
        { name: 'slot', type: 'integer[]', description: 'Slot indices' },
        { name: 'meta', type: 'json', description: 'Extra JSON metadata' },
        { name: 'mode', enum: ['soft', 'hard'], description: 'Pause mode' },
        { name: 'max-retries', param: 'maxRetries', type: 'integer', description: 'Retry cap' },
      ],
    },
    {
      name: 'status',
      action: 'manage.status',
      description: 'Show status',
      options: [{ name: 'env', required: true, enum: ['dev', 'prod'] }],
    },
  ],
};

describe('parsePluginCliArgs', () => {
  it('returns top-level help when invoked with no args, --help, or -h', () => {
    for (const argv of [[], ['--help'], ['-h'], ['help']]) {
      const res = parsePluginCliArgs(DEMO_SPEC, argv);
      expect(res.kind).toBe('help');
      if (res.kind === 'help') {
        expect(res.text).toContain('Usage: demo <subcommand>');
        expect(res.text).toContain('pause');
        expect(res.text).toContain('status');
      }
    }
  });

  it('returns subcommand help for `<subcommand> --help`, `-h`, and `help <subcommand>`', () => {
    for (const argv of [
      ['pause', '--help'],
      ['pause', '-h'],
      ['help', 'pause'],
    ]) {
      const res = parsePluginCliArgs(DEMO_SPEC, argv);
      expect(res.kind).toBe('help');
      if (res.kind === 'help') {
        expect(res.text).toContain('Usage: demo pause <iteration> [reason] [options]');
        expect(res.text).toContain('--now');
        expect(res.text).toContain('--json <json|->');
        expect(res.text).toContain('soft|hard');
      }
    }
  });

  it('parses positionals, booleans, short flags, typed scalars, arrays, json, and param mapping', () => {
    const res = parsePluginCliArgs(DEMO_SPEC, [
      'pause',
      'abc',
      'maintenance',
      '--now',
      '-d',
      '30',
      '--weight=1.5',
      '-t',
      'alpha',
      '--tag',
      'beta',
      '--score',
      '0.5',
      '--score=2.25',
      '--slot',
      '1',
      '--slot',
      '2',
      '--meta',
      '{"by":"ops"}',
      '--mode',
      'hard',
      '--max-retries',
      '4',
    ]);
    expect(res).toEqual({
      kind: 'call',
      subcommand: 'pause',
      action: 'manage.pause',
      readJsonFromStdin: false,
      params: {
        iteration: 'abc',
        reason: 'maintenance',
        now: true,
        delay: 30,
        weight: 1.5,
        tag: ['alpha', 'beta'],
        score: [0.5, 2.25],
        slot: [1, 2],
        meta: { by: 'ops' },
        mode: 'hard',
        maxRetries: 4,
      },
    });
  });

  it('supports --no-<flag>, --flag=false, separate short flags, and `--` positional separator', () => {
    const negated = parsePluginCliArgs(DEMO_SPEC, ['pause', 'abc', '--no-now']);
    expect(negated.kind).toBe('call');
    if (negated.kind === 'call') expect(negated.params.now).toBe(false);

    const eqFalse = parsePluginCliArgs(DEMO_SPEC, ['pause', 'abc', '--now=false']);
    expect(eqFalse.kind).toBe('call');
    if (eqFalse.kind === 'call') expect(eqFalse.params.now).toBe(false);

    const separated = parsePluginCliArgs(DEMO_SPEC, [
      'pause',
      '-n',
      '-d',
      '10',
      '--',
      '--literal-id',
      '-x',
    ]);
    expect(separated).toEqual({
      kind: 'call',
      subcommand: 'pause',
      action: 'manage.pause',
      readJsonFromStdin: false,
      params: {
        now: true,
        delay: 10,
        iteration: '--literal-id',
        reason: '-x',
      },
    });
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', '-nd', '10']).kind).toBe('error');
  });

  it('merges inline --json payload with explicit flags (explicit flags win)', () => {
    const res = parsePluginCliArgs(DEMO_SPEC, [
      'pause',
      '--json',
      '{"iteration":"from-json","now":false,"extra":42}',
      '--now',
    ]);
    expect(res.kind).toBe('call');
    if (res.kind === 'call') {
      expect(res.readJsonFromStdin).toBe(false);
      expect(res.params).toEqual({
        iteration: 'from-json',
        now: true,
        extra: 42,
      });
    }
  });

  it('defers required-field check when `--json -` requests stdin', () => {
    const res = parsePluginCliArgs(DEMO_SPEC, ['pause', '--json', '-', '--now']);
    expect(res.kind).toBe('call');
    if (res.kind === 'call') {
      expect(res.readJsonFromStdin).toBe(true);
      expect(res.params).toEqual({ now: true });
    }
    expect(validateRequiredFields('demo', DEMO_SPEC.subcommands[0]!, { now: true })).toContain(
      'missing required argument <iteration>'
    );
    expect(
      validateRequiredFields('demo', DEMO_SPEC.subcommands[0]!, { iteration: 'x', now: true })
    ).toBeUndefined();
  });

  it('rejects unknown subcommands, unknown flags, missing required args/options, extra args, and type/enum mismatches', () => {
    expect(parsePluginCliArgs(DEMO_SPEC, ['unknown']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', 'b', 'c']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--bogus']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '-z']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--delay', '3.5']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--weight', 'NaN']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--mode', 'gentle']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--meta', '{bad']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['pause', 'a', '--json', '[1,2]']).kind).toBe('error');
    expect(parsePluginCliArgs(DEMO_SPEC, ['status']).kind).toBe('error');
  });
});

describe('formatPluginCli helpers', () => {
  it('generates concise param docs and usage strings from subcommand specs', () => {
    const pauseSub = DEMO_SPEC.subcommands[0]!;
    const paramsDoc = formatPluginCliActionParams(pauseSub);
    expect(paramsDoc).toContain('iteration: string');
    expect(paramsDoc).toContain('reason?');
    expect(paramsDoc).toContain('now?: boolean');
    expect(paramsDoc).toContain('delay?: integer');
    expect(paramsDoc).toContain('mode?: "soft" | "hard"');
    expect(paramsDoc).toContain('maxRetries?: integer');

    expect(formatPluginCliActionUsage('demo', pauseSub)).toContain(
      'demo pause <iteration> [reason] [--now]'
    );
    expect(formatPluginCliHelp(DEMO_SPEC)).toContain('Manage demo iterations');
    expect(formatPluginCliSubcommandHelp(DEMO_SPEC, pauseSub)).toContain('Pause an iteration');
  });

  it('validates JSON object payloads and size limits', () => {
    expect(parseJsonObjectPayload('{"a":1}', 'test', 64)).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObjectPayload('[]', 'test', 64).ok).toBe(false);
    expect(parseJsonObjectPayload('{"a":"' + 'x'.repeat(100) + '"}', 'test', 32).ok).toBe(false);
  });
});
