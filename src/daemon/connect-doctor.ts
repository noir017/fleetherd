import path from 'node:path';
import { instructionsLayer } from '../config/instructions.js';
import { matchesCallerAgent, matchesCallerAgentEntry } from '../config/mcp-callers.js';
import type { AgentDef, Config } from '../config/schema.js';
import type { Locale } from '../core/i18n/index.js';
import { tCli } from '../core/i18n/cli.js';

/**
 * `fleetherd doctor`'s look at the agents reached over `connect` — a web agent behind its driver, a
 * custom service. Wiring one up takes three places that nothing ties together: `connect.tokenFile`
 * in its definition (often a host's pod.yaml), its name in `mcp.callers[].agents` when it reaches
 * the gateway's tools through a caller's proxy, and `instructions/<layer>.md` for text of its own.
 * Miss one and nothing fails loudly: its server refuses the connection, it is told of no tools, or
 * it runs on common.md alone. So this lists all three for each such agent, warns where they
 * contradict what the rest of the config says, and names the line that fixes each.
 *
 * Read-only on purpose: the token path is a secret's place on the agent's machine and the caller list
 * is a grant of tools (security invariant 11), both the operator's to write, and a host's pod.yaml is
 * the host's own (invariant 5).
 */

export interface ConnectDoctorDeps {
  /** The gateway's instructions directory (daemon/instructions.ts instructionsDir). */
  instructionsDir: string;
  exists(p: string): boolean;
  /** A file on this machine, or undefined when it cannot be read. */
  read(p: string): string | undefined;
  home: string;
}

export interface ConnectDoctorResult {
  ok: true;
  level?: 'warn';
  detail: string;
}

type Connected = AgentDef & { connect: NonNullable<AgentDef['connect']> };

export function checkConnectAgents(cfg: Config, deps: ConnectDoctorDeps, locale: Locale): ConnectDoctorResult {
  const connected = cfg.agents.filter((a): a is Connected => a.connect !== undefined);
  const lines: string[] = [];
  let warn = false;
  for (const def of connected) {
    const token = tokenPart(def, connected, deps, locale);
    warn ||= token.warn;
    const line = tCli(locale, 'doctor.detail.connectLine', {
      id: def.id,
      url: def.connect.url,
      token: token.text,
      tools: toolsPart(def, cfg, locale),
      instructions: instructionsPart(def, deps, locale),
    });
    lines.push(line);
  }
  for (const stale of staleCallerNames(cfg)) {
    warn = true;
    lines.push(tCli(locale, 'doctor.detail.connectCallerStale', stale));
  }
  if (lines.length === 0) return { ok: true, detail: tCli(locale, 'doctor.detail.connectNone') };
  return { ok: true, ...(warn ? { level: 'warn' as const } : {}), detail: lines.join('; ') };
}

/** Its id without a pod's `@host`: what a caller's `agents` and a pod.yaml call it. */
function baseId(def: AgentDef): string {
  return def.host && def.id.endsWith(`@${def.host}`) ? def.id.slice(0, -def.host.length - 1) : def.id;
}

/** Where its definition is written. A pod's agent is named `<id>@<host>` by the merge (config/pods.ts). */
function whereDefined(def: AgentDef, locale: Locale): string {
  return def.host && def.id.endsWith(`@${def.host}`)
    ? tCli(locale, 'doctor.detail.connectWherePod', { host: def.host })
    : tCli(locale, 'doctor.detail.connectWhereConfig');
}

/**
 * The token. A missing `tokenFile` is only an error when another agent dialling the same server
 * from the same machine sends one — that server checks tokens, so this one is refused every time.
 */
function tokenPart(def: Connected, all: readonly Connected[], deps: ConnectDoctorDeps, locale: Locale): { text: string; warn: boolean } {
  const file = def.connect.tokenFile;
  if (file === undefined) {
    const sibling = all.find((o) => o !== def && o.host === def.host && o.connect.url === def.connect.url && o.connect.tokenFile);
    if (!sibling) return { text: tCli(locale, 'doctor.detail.connectTokenNone'), warn: false };
    return {
      text: tCli(locale, 'doctor.detail.connectTokenSibling', {
        sibling: sibling.id,
        file: sibling.connect.tokenFile!,
        where: whereDefined(def, locale),
      }),
      warn: true,
    };
  }
  if (def.host) return { text: tCli(locale, 'doctor.detail.connectTokenRemote', { file, host: def.host }), warn: false };
  const local = file.startsWith('~/') ? path.join(deps.home, file.slice(2)) : file;
  if (!deps.read(local)?.trim()) return { text: tCli(locale, 'doctor.detail.connectTokenUnreadable', { file }), warn: true };
  return { text: tCli(locale, 'doctor.detail.connectToken', { file }), warn: false };
}

/** The external MCP tools it is told of: whatever the callers that list it may call (config/mcp-callers.ts). */
function toolsPart(def: AgentDef, cfg: Config, locale: Locale): string {
  const callers = cfg.mcp?.callers ?? [];
  if (callers.length === 0) return tCli(locale, 'doctor.detail.connectToolsNoMcp');
  const listing = callers.filter((c) => c.agents?.length && matchesCallerAgent(def.id, c.agents));
  if (listing.length === 0) {
    const caller = callers.length === 1 ? callers[0]!.name : '<caller>';
    return tCli(locale, 'doctor.detail.connectToolsNone', { name: baseId(def), caller });
  }
  const tools = [...new Set(listing.flatMap((c) => c.tools))].join(', ');
  return tCli(locale, 'doctor.detail.connectTools', { tools, callers: listing.map((c) => c.name).join(', ') });
}

/** What its `initialize` carries: common.md (not for a private agent) and its layer (daemon/instructions.ts). */
function instructionsPart(def: AgentDef, deps: ConnectDoctorDeps, locale: Locale): string {
  if (!deps.exists(deps.instructionsDir)) return tCli(locale, 'doctor.detail.connectInstructionsOff', { dir: deps.instructionsDir });
  const layer = instructionsLayer(def);
  const own = layer !== undefined && deps.exists(path.join(deps.instructionsDir, `${layer}.md`));
  if (own) return tCli(locale, 'doctor.detail.connectInstructions', { files: def.private ? `${layer}.md` : `common.md + ${layer}.md` });
  const file = path.join(deps.instructionsDir, `${layer ?? baseId(def)}.md`);
  return def.private
    ? tCli(locale, 'doctor.detail.connectInstructionsNone', { file })
    : tCli(locale, 'doctor.detail.connectInstructionsCommon', { file });
}

/** Names in a caller's `agents` that match no agent: a typo, or an agent since renamed or removed. */
function staleCallerNames(cfg: Config): Array<{ caller: string; name: string }> {
  const ids = cfg.agents.map((a) => a.id);
  return (cfg.mcp?.callers ?? []).flatMap((c) =>
    (c.agents ?? [])
      .filter((name) => {
        const target = name.startsWith('!') ? name.slice(1) : name;
        return !ids.some((id) => matchesCallerAgentEntry(id, target));
      })
      .map((name) => ({ caller: c.name, name }))
  );
}
