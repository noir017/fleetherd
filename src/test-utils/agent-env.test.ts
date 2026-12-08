import { describe, expect, it } from 'vitest';
import { stripAgentEnv } from './agent-env.test-helpers.js';

describe('stripAgentEnv', () => {
  it('removes both spellings of the agent variables and keeps everything else', () => {
    const env: NodeJS.ProcessEnv = {
      FLEETHERD_TURN_TOKEN: 't',
      FLEETHERD_SOCKET: '/s',
      TALKCODE_REMOTE_SOCK: '/r',
      PATH: '/bin',
      MY_FLEETHERD_NOTE: 'kept',
    };
    expect(stripAgentEnv(env).sort()).toEqual(['FLEETHERD_SOCKET', 'FLEETHERD_TURN_TOKEN', 'TALKCODE_REMOTE_SOCK']);
    expect(env).toEqual({ PATH: '/bin', MY_FLEETHERD_NOTE: 'kept' });
  });

  it('has already run for this worker: no agent turn token or socket reaches a test', () => {
    for (const prefix of ['FLEETHERD_', 'TALKCODE_']) {
      for (const name of ['TURN_TOKEN', 'SOCKET', 'REMOTE_SOCK', 'REMOTE_CLI']) {
        expect(process.env[`${prefix}${name}`]).toBeUndefined();
      }
    }
  });
});
