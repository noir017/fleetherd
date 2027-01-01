import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSecretEnvNames } from '../config/env-expand.js';
import { loadConfig, readConfig } from '../config/load.js';
import { runBashCommand } from './shell-run.js';

/**
 * A scheduled command that runs on the gateway's own machine gets the gateway's environment, minus
 * what the config takes its secrets from (security invariant 5).
 */
describe('the environment of a command on the gateway', () => {
  const touched = ['BOT_TOKEN', 'WEB_TOKEN', 'OLD_TOKEN', 'NEXT_TOKEN', 'RELAY_KEY', 'FROM_PROCESS_TOO', 'MY_PROJECT_DIR', 'LANG', 'HTTPS_PROXY', 'TZ', 'FLEETHERD_CONFIG_FILE'];
  const before = new Map<string, string | undefined>();
  let dir: string;

  beforeEach(() => {
    for (const k of touched) {
      before.set(k, process.env[k]);
      delete process.env[k];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-shell-env-'));
    process.env.FLEETHERD_CONFIG_FILE = path.join(dir, 'config.yaml');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setSecretEnvNames([]);
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(opts: { env: string[]; webToken: string }): void {
    fs.writeFileSync(path.join(dir, '.env'), opts.env.join('\n'));
    fs.writeFileSync(
      path.join(dir, 'config.yaml'),
      [
        'platforms:',
        '  tg: { type: telegram, token: "${BOT_TOKEN}" }',
        `  web: { type: webui, token: "${opts.webToken}" }`,
        'agents:',
        '  - { id: cc, harness: claude, env: { PATH: "/opt/tools:${PATH}", LANG: "${LANG}", HTTPS_PROXY: "${HTTPS_PROXY}" } }',
        'routing: { default: cc }',
      ].join('\n')
    );
  }

  async function envOfCommand(env?: Record<string, string | undefined>): Promise<Record<string, string>> {
    const r = await runBashCommand({
      command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify(process.env))'`,
      timeoutMs: 20_000,
      logDir: path.join(dir, 'runs'),
      stamp: 's',
      signal: new AbortController().signal,
      ...(env ? { env } : {}),
    });
    expect(r.exitCode, r.tail).toBe(0);
    // A login shell may print a greeting first.
    const log = fs.readFileSync(r.logFile!, 'utf8');
    return JSON.parse(log.slice(log.indexOf('{"'))) as Record<string, string>;
  }

  it('leaves out what .env supplies and what config.yaml refers to, and keeps the rest', async () => {
    // BOT_TOKEN is set for the process and referred to; FROM_PROCESS_TOO is in both places, as with
    // a container given the same .env; RELAY_KEY is in .env alone.
    Object.assign(process.env, { BOT_TOKEN: 'bot-secret', FROM_PROCESS_TOO: 'both-secret', MY_PROJECT_DIR: '/srv/app', LANG: 'C.UTF-8', HTTPS_PROXY: 'http://127.0.0.1:9' });
    write({ env: ['WEB_TOKEN=web-secret', 'RELAY_KEY=relay-secret', 'FROM_PROCESS_TOO=both-secret', 'TZ=Asia/Shanghai'], webToken: '${WEB_TOKEN}' });
    loadConfig();
    expect(process.env.WEB_TOKEN).toBe('web-secret');

    const env = await envOfCommand();
    expect(Object.keys(env).filter((k) => /TOKEN|KEY|FROM_PROCESS/.test(k) && touched.includes(k))).toEqual([]);
    expect(JSON.stringify(env)).not.toMatch(/(bot|web|relay|both)-secret/);
    // Referred to or in .env, and still a shell's to have.
    expect(env).toMatchObject({ MY_PROJECT_DIR: '/srv/app', LANG: 'C.UTF-8', HTTPS_PROXY: 'http://127.0.0.1:9', TZ: 'Asia/Shanghai', HOME: process.env.HOME });
    expect(env.PATH).toBeTruthy();
    // The gateway's own environment is untouched.
    expect(process.env.BOT_TOKEN).toBe('bot-secret');
  });

  it('follows a reload: a variable the new config names is left out, one it dropped is not', async () => {
    Object.assign(process.env, { BOT_TOKEN: 'bot-secret', OLD_TOKEN: 'old-secret', NEXT_TOKEN: 'next-secret', LANG: 'C.UTF-8', HTTPS_PROXY: 'x' });
    write({ env: [], webToken: '${OLD_TOKEN}' });
    loadConfig();
    expect(await envOfCommand()).toMatchObject({ NEXT_TOKEN: 'next-secret' });

    write({ env: [], webToken: '${NEXT_TOKEN}' });
    const read = readConfig();
    // Read and not in force yet: a reload that fails validation must change nothing.
    expect(await envOfCommand()).toMatchObject({ NEXT_TOKEN: 'next-secret' });
    read.commitEnv();
    const env = await envOfCommand();
    expect(env.NEXT_TOKEN).toBeUndefined();
    expect(env.OLD_TOKEN).toBe('old-secret');
  });

  it('hands a hook the environment it was given as it is', async () => {
    Object.assign(process.env, { BOT_TOKEN: 'bot-secret', LANG: 'C.UTF-8', HTTPS_PROXY: 'x' });
    write({ env: [], webToken: 'plain' });
    loadConfig();
    expect(await envOfCommand({ PATH: process.env.PATH, HOME: process.env.HOME, BOT_TOKEN: 'given' })).toMatchObject({ BOT_TOKEN: 'given' });
  });
});

describe('the log of a command', () => {
  let dir: string;
  const run = (command: string) =>
    runBashCommand({ command, cwd: dir, timeoutMs: 20_000, logDir: path.join(dir, 'runs'), stamp: 'one', signal: new AbortController().signal });
  beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-shell-log-'))));
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is whole on disk by the time the run is over, however slow the disk', async () => {
    const open = fs.createWriteStream;
    const slow = { ...fs, write: (...a: Parameters<typeof fs.write>) => void setTimeout(() => fs.write(...a), 150) };
    vi.spyOn(fs, 'createWriteStream').mockImplementation(((p: string, o: object) => open(p, { ...o, fs: slow } as never)) as never);
    const r = await run('echo why it failed >&2; exit 1');
    expect(r).toMatchObject({ exitCode: 1, tail: 'why it failed\n' });
    expect(fs.readFileSync(r.logFile!, 'utf8')).toBe('why it failed\n');
  });

  it('that cannot be written does not hold the run up', async () => {
    const open = fs.createWriteStream;
    vi.spyOn(fs, 'createWriteStream').mockImplementation(((_p: string, o: object) => open(path.join(dir, 'none', 'x.log'), o)) as never);
    expect(await run('echo hi')).toEqual({ exitCode: 0, tail: 'hi\n', bytes: 3, timedOut: false, aborted: false });
  });
});
