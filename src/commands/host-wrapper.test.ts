import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '../config/schema.js';
import { tCli } from '../core/i18n/cli.js';

/**
 * docker/fleetherd-host — the `fleetherd update` / `restart` on the gateway host — knows the gateway
 * is up by the line `start` prints when it is, and that line is in the gateway's locale. A wrapper
 * matching only the English one reported every update of a zh-CN gateway as "has not reported
 * running after 60s" (2026-12-11).
 */
describe('docker/fleetherd-host', () => {
  const script = fs.readFileSync(new URL('../../docker/fleetherd-host', import.meta.url), 'utf8');
  const pattern = /grep -qE '([^']+)' <<<"\$\{log\}"; then up=1; fi/.exec(script)?.[1];

  it.each(LOCALES)('sees the gateway start in %s', (locale) => {
    expect(pattern).toBeDefined();
    expect(new RegExp(pattern!).test(tCli(locale, 'start.daemonRunning', { socket: '/x/daemon.sock' }))).toBe(true);
  });
});
