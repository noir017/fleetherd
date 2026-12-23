import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SecretTable } from '../config/redact.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { IpcServer, isNamedPipe } from './server.js';

const TOKEN = '123456:AAE-secret_token';
const makeTempDir = useTempDirs();

describe('isNamedPipe', () => {
  it('recognizes Windows named pipe paths case-insensitively', () => {
    expect(isNamedPipe('\\\\.\\pipe\\fleetherd-0123456789abcdef')).toBe(true);
    expect(isNamedPipe('\\\\?\\PIPE\\fleetherd-test')).toBe(true);
  });

  it('rejects POSIX socket paths and regular Windows file paths', () => {
    expect(isNamedPipe('/tmp/fleetherd/daemon.sock')).toBe(false);
    expect(isNamedPipe('C:\\Users\\alice\\.config\\fleetherd\\daemon.sock')).toBe(false);
    expect(isNamedPipe('daemon.sock')).toBe(false);
  });
});

/** What an agent's command reads back when the platform call behind it failed. */
describe('errors answered over the socket', () => {
  let server: IpcServer;
  let socketPath: string;
  let failure: Error;

  beforeEach(async () => {
    socketPath = path.join(makeTempDir('fleetherd-ipc-'), 'daemon.sock');
    server = new IpcServer(
      socketPath,
      {
        resolveAddress: () => ({}),
        handle: async () => {
          throw failure;
        },
      },
      new SecretTable().redact
    );
    await server.start();
  });
  afterEach(() => server.stop());

  function ask(request: unknown): Promise<{ ok: boolean; error: string }> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      let buf = '';
      sock.on('error', reject);
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        if (!buf.includes('\n')) return;
        sock.destroy();
        resolve(JSON.parse(buf) as { ok: boolean; error: string });
      });
      sock.write(`${JSON.stringify(request)}\n`);
    });
  }

  it.each(['sendMessage', 'editMessageText', 'deleteMessage', 'setMessageReaction', 'sendDocument'])(
    'does not hand the agent the bot token of a failed %s',
    async (method) => {
      failure = new Error(`fetch https://api.telegram.org/bot${TOKEN}/${method} failed`);
      const answer = await ask({ token: 't', action: { kind: 'send-message', text: 'hi' } });
      expect(answer).toEqual({ ok: false, error: `fetch https://api.telegram.org/bot<token>/${method} failed` });
    }
  );
});
