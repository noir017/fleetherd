import path from 'node:path';
import type { Config } from '../config/schema.js';

/**
 * Security invariant 12: directories a plugin (Web UI or gateway) may never live inside —
 * every Web UI instance's `files.roots`, plus each local agent's `cwd` and `~/.fleetherd/agents/<id>`.
 */
export function forbiddenPluginRoots(
  cfg: Pick<Config, 'agents' | 'platforms'>,
  homeDir: string,
  extraRoots: readonly string[] = []
): string[] {
  const webuiRoots = Object.values(cfg.platforms).flatMap((p) => (p.type === 'webui' ? p.files.roots : []));
  const agentRoots = cfg.agents
    .filter((a) => !a.host)
    .flatMap((a) => [a.cwd, path.join(homeDir, '.fleetherd', 'agents', a.id)].filter((p): p is string => Boolean(p)));
  return [...new Set([...webuiRoots, ...agentRoots, ...extraRoots])];
}
