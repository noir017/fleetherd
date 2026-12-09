/**
 * The prefixes of what a gateway hands the agents it starts: the turn token, the socket, a host's
 * remote socket and CLI. 3.0.0 reads either spelling, so both go.
 */
export const AGENT_ENV_PREFIXES = ['FLEETHERD_', 'TALKCODE_'] as const;

/**
 * Remove every FLEETHERD_* and TALKCODE_* from `env`, in place, and return the names removed.
 *
 * A test run started from inside an agent inherits that agent's turn token and socket, and code
 * under test then reaches the live gateway (a `TALKCODE_REMOTE_SOCK` even makes the CLI act as a
 * host's agent). vitest.global-setup.ts calls this before any worker is started, so no test sees
 * them; a test that needs one sets it itself.
 */
export function stripAgentEnv(env: NodeJS.ProcessEnv): string[] {
  const removed = Object.keys(env).filter((key) => AGENT_ENV_PREFIXES.some((p) => key.startsWith(p)));
  for (const key of removed) delete env[key];
  return removed;
}
