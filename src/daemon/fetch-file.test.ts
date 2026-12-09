import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { DaemonReverse, type ReverseDeps } from './daemon-reverse.js';
import { fileAnswer, localFileTarget, placeFetchedFile } from './fetch-file.js';

const makeTempDir = useTempDirs();
const TOKEN = '0123456789abcdef0123456789abcdef';

function config(cacheDir: string, maxDownloadBytes = 1024) {
  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 'a'.repeat(32) } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
  });
  // attachments is in the frozen EXPERIENCE block: parseConfig drops a written one.
  return { ...parsed, attachments: { ...parsed.attachments, cacheDir, maxDownloadBytes } };
}

describe('where a fetched file is written', () => {
  const file = { name: 'report.pdf', bytes: Buffer.from('%PDF-1.7') };

  it('goes where inbound attachments go when no --out is given', async () => {
    const cache = makeTempDir('fh-fetch-cache-');
    const where = await placeFetchedFile(localFileTarget(config(cache)), file);
    expect(path.dirname(where)).toBe(cache);
    expect(path.basename(where)).toMatch(/^[0-9a-f]{8}-report\.pdf$/);
    expect(fs.readFileSync(where, 'utf8')).toBe('%PDF-1.7');
  });

  it('writes a new file named by --out, or into a directory --out names, making the directories it needs', async () => {
    const dir = makeTempDir('fh-fetch-out-');
    const target = localFileTarget(config(dir));
    const named = path.join(dir, 'deep', 'x.pdf');
    expect(await placeFetchedFile(target, file, named)).toBe(named);
    expect(fs.readFileSync(named, 'utf8')).toBe('%PDF-1.7');
    expect((fs.statSync(named).mode & 0o777).toString(8)).toBe('600');
    expect(await placeFetchedFile(target, { ...file, name: '../escape.pdf' }, dir)).toBe(path.join(dir, 'escape.pdf'));
  });

  it('never writes over a file that is there', async () => {
    const dir = makeTempDir('fh-fetch-taken-');
    const target = localFileTarget(config(dir));
    fs.writeFileSync(path.join(dir, 'report.pdf'), 'mine');
    await expect(placeFetchedFile(target, file, path.join(dir, 'report.pdf'))).rejects.toThrow('already exists');
    await expect(placeFetchedFile(target, file, dir)).rejects.toThrow('already exists');
    expect(fs.readFileSync(path.join(dir, 'report.pdf'), 'utf8')).toBe('mine');
  });
});

describe('fetch-file through the reverse commands', () => {
  function reverse(cacheDir: string, platform: Partial<PlatformAdapter>): DaemonReverse {
    const ctx = {
      config: config(cacheDir),
      platforms: new Map([['web', platform as PlatformAdapter]]),
      registry: { touch: () => {}, boundAgentOf: () => 'cc', platformFor: () => 'web' },
    } as unknown as ReverseDeps;
    const r = new DaemonReverse(ctx);
    r.setResolved('web#main#t1', 'web');
    return r;
  }
  const address = { channel: 'main', thread: 't1' };

  it('asks the platform for the file as this conversation, with the attachment cap, and says where it went', async () => {
    const cache = makeTempDir('fh-fetch-rev-');
    const asked: unknown[] = [];
    const r = reverse(cache, {
      readPublishedFile: async (at, token, max) => {
        asked.push([at, token, max]);
        return { name: 'notes.txt', bytes: Buffer.from('hello') };
      },
    });
    const out = path.join(cache, 'got.txt');
    expect(await r.handleReverse({ kind: 'fetch-file', file: TOKEN, out }, address)).toEqual({ path: out, name: 'notes.txt', size: 5 });
    expect(asked).toEqual([[address, TOKEN, 1024]]);
    expect(fs.readFileSync(out, 'utf8')).toBe('hello');
  });

  it('refuses a file this conversation does not show, and a platform with no such files, in words an agent can act on', async () => {
    const cache = makeTempDir('fh-fetch-rev-');
    await expect(
      reverse(cache, { readPublishedFile: async () => undefined }).handleReverse({ kind: 'fetch-file', file: TOKEN }, address)
    ).rejects.toThrow(`no file f/${TOKEN} is shown in this conversation`);
    await expect(reverse(cache, {}).handleReverse({ kind: 'fetch-file', file: TOKEN }, address)).rejects.toThrow('not on the web UI');
  });
});

describe('a fetched file as an MCP answer', () => {
  const token = '0123456789abcdef0123456789abcdef';

  it('carries text up to the inline size as text, longer text as a text resource', () => {
    expect(fileAnswer({ name: 'a.csv', bytes: Buffer.from('a,b\n') }, token, 10).more).toEqual([{ type: 'text', text: 'a,b\n' }]);
    expect(fileAnswer({ name: 'a.csv', bytes: Buffer.from('a,b\n'.repeat(5)) }, token, 10).more).toEqual([
      { type: 'resource', resource: { uri: `fleetherd://f/${token}/a.csv`, mimeType: 'text/plain', text: 'a,b\n'.repeat(5) } },
    ]);
  });

  it('carries anything else as base64, including a text-named file whose bytes are not UTF-8', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x00]);
    const [pdf] = fileAnswer({ name: 'r e.pdf', bytes }, token, 1000).more ?? [];
    expect(pdf).toEqual({ type: 'resource', resource: { uri: `fleetherd://f/${token}/r%20e.pdf`, mimeType: 'application/pdf', blob: bytes.toString('base64') } });
    const [bad] = fileAnswer({ name: 'log.txt', bytes }, token, 1000).more ?? [];
    expect(bad).toMatchObject({ resource: { mimeType: 'application/octet-stream', blob: bytes.toString('base64') } });
  });
});
