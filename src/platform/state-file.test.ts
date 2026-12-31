import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DAMAGED_COPIES, StateFile } from './state-file.js';

describe('StateFile', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-file-'));
    file = path.join(dir, 'state.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.chmodSync(dir, 0o700);
    for (const name of fs.readdirSync(dir)) {
      fs.chmodSync(path.join(dir, name), 0o600);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const copies = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('state.json.damaged-')).sort();

  const make = (log?: (line: string) => void): StateFile =>
    new StateFile(file, {
      tag: 'test',
      unsaved: 'changes are not saved',
      lost: 'Started empty.',
      ...(log ? { log } : {}),
    });

  it('caps the number of .damaged-* copies so they never grow without bound', () => {
    const logs: string[] = [];
    for (let i = 0; i < MAX_DAMAGED_COPIES + 4; i++) {
      fs.writeFileSync(file, `{bad-${i}`, { mode: 0o600 });
      const sf = make((line) => logs.push(line));
      const res = sf.read();
      expect('damage' in res).toBe(true);
      if ('damage' in res) sf.recover(res.damage, () => sf.write('{}'));
    }
    const kept = copies();
    expect(kept.length).toBe(MAX_DAMAGED_COPIES);
    const contents = kept.map((n) => fs.readFileSync(path.join(dir, n), 'utf8'));
    expect(contents).toContain(`{bad-${MAX_DAMAGED_COPIES + 3}`);
    expect(contents).not.toContain('{bad-0');
    expect(logs.length).toBe(MAX_DAMAGED_COPIES + 4);
  });

  it('supports JSON array state files via readArray()', () => {
    fs.writeFileSync(file, JSON.stringify([{ a: 1 }]), { mode: 0o600 });
    const sf = make();
    expect(sf.readArray()).toEqual({ data: [{ a: 1 }] });

    fs.writeFileSync(file, 'null', { mode: 0o600 });
    const rNull = sf.readArray();
    expect('damage' in rNull).toBe(true);

    fs.writeFileSync(file, '{}', { mode: 0o600 });
    const rObj = sf.readArray();
    expect('damage' in rObj).toBe(true);
  });

  it('never widens permissions on the damaged copy and tightens overly open ones', () => {
    const logs: string[] = [];

    // Overly open 0644 -> tightened to 0600
    fs.writeFileSync(file, '{bad-open', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const sf1 = make((line) => logs.push(line));
    const r1 = sf1.read();
    expect('damage' in r1).toBe(true);
    if ('damage' in r1) sf1.recover(r1.damage, () => sf1.write('{}'));
    const [first] = copies();
    expect(first).toBeDefined();
    expect(fs.statSync(path.join(dir, first!)).mode & 0o777).toBe(0o600);

    // Unreadable 0000 -> kept at 0000, not widened
    fs.writeFileSync(file, '{"secret":"tok"}', { mode: 0o600 });
    fs.chmodSync(file, 0o000);
    if (process.getuid?.() === 0) {
      const read = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
        if (args[0] === file) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
        return read(...args);
      }) as typeof read);
    }
    const sf2 = make((line) => logs.push(line));
    const r2 = sf2.read();
    expect('damage' in r2).toBe(true);
    if ('damage' in r2) sf2.recover(r2.damage, () => sf2.write('{}'));
    const second = copies().find((n) => n !== first);
    expect(second).toBeDefined();
    expect(fs.statSync(path.join(dir, second!)).mode & 0o777).toBe(0o000);
    expect(logs.join('\n')).not.toContain('tok');
  });
});
