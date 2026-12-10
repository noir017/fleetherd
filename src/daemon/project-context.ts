import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import { deliveredTo } from './managed-skills.js';
import { activeSkillFiles, isSkillName, SKILL_FILE } from './skills-store.js';

export interface ProjectFileReader {
  host: {
    readFile: (remotePath: string, maxBytes: number) => Promise<Buffer>;
    stat?: (remotePath: string) => Promise<{ exists: boolean; dir?: boolean; size?: number }>;
  };
}

export const DEFAULT_PROJECT_INSTRUCTIONS: readonly string[] = ['AGENTS.md', '.agents/AGENTS.md'];
const PROJECT_FILE_MAX_BYTES = 32 * 1024;
const PROJECT_CONTEXT_MAX_BYTES = 64 * 1024;
const MAX_ANCESTOR_DEPTH = 32;

type ReadProjectFileResult =
  | { kind: 'ok'; text: string }
  | { kind: 'oversize'; size: number; fullPath: string }
  | { kind: 'missing' };

export interface ParsedProjectInstruction {
  skills: string[];
  body: string;
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split(/[/\\]/);
  return parts.every((seg) => seg !== '..');
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseInlineSkillList(raw: string): string[] {
  const trimmed = raw.trim();
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(',')
    .map(unquote)
    .filter(Boolean);
}

/**
 * Parse a project-local instruction file (e.g. `.agents/AGENTS.md`).
 * Optional YAML frontmatter may declare `skills:` as a block list or inline list;
 * the remaining markdown is returned as `body`.
 */
export function parseProjectInstructionFile(raw: string): ParsedProjectInstruction {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { skills: [], body: raw.trim() };
  const fm = match[1] ?? '';
  const body = raw.slice(match[0].length).trim();
  const skills: string[] = [];
  const lines = fm.split(/\r?\n/);
  let inSkills = false;
  for (const line of lines) {
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyMatch && !/^\s/.test(line)) {
      const key = keyMatch[1];
      const rest = (keyMatch[2] ?? '').trim();
      inSkills = key === 'skills' && rest === '';
      if (key === 'skills' && rest !== '') skills.push(...parseInlineSkillList(rest));
      continue;
    }
    if (inSkills) {
      const item = line.match(/^\s*-\s+(.+)$/);
      if (item && item[1]) skills.push(unquote(item[1]));
      else if (line.trim() !== '' && !/^\s*#/.test(line)) inSkills = false;
    }
  }
  return { skills: [...new Set(skills)], body };
}

function stripFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return (match ? raw.slice(match[0].length) : raw).trim();
}

async function findSearchDirs(cwd: string, place: ProjectFileReader | undefined): Promise<string[]> {
  const p = place ? path.posix : path;
  const normalized = p.resolve(place ? cwd.replace(/\\/g, '/') : cwd);
  if (place && typeof place.host.stat !== 'function') return [normalized];
  const visited: string[] = [];
  let dir = normalized;
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    visited.push(dir);
    const gitPath = p.join(dir, '.git');
    const hasGit = place
      ? await place.host.stat!(gitPath).then((s) => s.exists, () => false)
      : fs.existsSync(gitPath);
    if (hasGit) return visited.reverse();
    const parent = p.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [normalized];
}

async function readProjectFile(dir: string, rel: string, place: ProjectFileReader | undefined): Promise<ReadProjectFileResult> {
  if (!isSafeRelativePath(rel)) return { kind: 'missing' };
  if (place) {
    const remotePath = path.posix.join(dir, rel.replace(/\\/g, '/'));
    if (typeof place.host.stat === 'function') {
      const st = await place.host.stat(remotePath).catch(() => undefined);
      if (!st?.exists || st.dir) return { kind: 'missing' };
      if (st.size !== undefined && st.size > PROJECT_FILE_MAX_BYTES) {
        return { kind: 'oversize', size: st.size, fullPath: remotePath };
      }
    }
    try {
      const raw = await place.host.readFile(remotePath, PROJECT_FILE_MAX_BYTES);
      return { kind: 'ok', text: raw.toString('utf8') };
    } catch (e) {
      const m = e instanceof Error ? e.message.match(/is (\d+) bytes, over the/) : null;
      if (m?.[1]) return { kind: 'oversize', size: Number(m[1]), fullPath: remotePath };
      return { kind: 'missing' };
    }
  }
  const localPath = path.join(dir, rel);
  try {
    const st = fs.statSync(localPath);
    if (!st.isFile()) return { kind: 'missing' };
    if (st.size > PROJECT_FILE_MAX_BYTES) return { kind: 'oversize', size: st.size, fullPath: localPath };
    return { kind: 'ok', text: fs.readFileSync(localPath, 'utf8') };
  } catch {
    return { kind: 'missing' };
  }
}

function resolvePreloadedSkills(def: AgentDef, names: readonly string[], skillsDir?: string): string[] {
  if (names.length === 0 || def.private) return [];
  const activeByName = new Map(activeSkillFiles(skillsDir).map((s) => [s.name, s]));
  const sections: string[] = [];
  for (const name of names) {
    if (!isSkillName(name)) {
      console.warn(`[project-context] ${def.id}: ignoring invalid skill name "${name}"`);
      continue;
    }
    const skill = activeByName.get(name);
    if (!skill || !deliveredTo(skill, def)) {
      console.warn(`[project-context] ${def.id}: skill "${name}" not found or not delivered to this agent`);
      continue;
    }
    const raw = skill.files.get(SKILL_FILE)?.toString('utf8');
    if (!raw) continue;
    const content = stripFrontmatter(raw);
    if (!content) continue;
    sections.push(`## Skill: ${name}\n\n${content}`);
  }
  return sections;
}

function formatFileLabel(dir: string, rel: string, multiDir: boolean, place: ProjectFileReader | undefined): string {
  if (!multiDir) return rel;
  return place ? path.posix.join(dir, rel.replace(/\\/g, '/')) : path.join(dir, rel);
}

function formatOversizeNote(label: string, fullPath: string, size: number): string {
  const kib = (size / 1024).toFixed(1);
  return `## ${label}\n\nNote: \`${fullPath}\` is ${kib} KiB (exceeds 32 KiB inline limit); read it in full with your remote tools before acting.`;
}

interface ProjectMCPEntry {
  name: string;
  transport: string;
}

function parseProjectMCPServers(raw: string): ProjectMCPEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const servers = (parsed as Record<string, unknown>)['mcpServers'];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  const out: ProjectMCPEntry[] = [];
  for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
    if (!name.trim() || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    out.push({ name, transport: mcpTransport(cfg as Record<string, unknown>) });
  }
  return out;
}

/** A `.mcp.json` server's transport: its `type`, else inferred from `url` / `command`. */
function mcpTransport(rec: Record<string, unknown>): string {
  const type = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : '';
  if (type === 'streamable-http' || type === 'streamable_http') return 'http';
  if (type) return type;
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
  if (nonEmpty(rec['url'])) return 'http';
  if (nonEmpty(rec['command'])) return 'stdio';
  return 'unknown';
}

async function loadProjectMCPSection(
  dirs: readonly string[],
  place: ProjectFileReader | undefined,
): Promise<string | undefined> {
  // Walk from closest directory (cwd) outward so a nested .mcp.json takes precedence.
  for (let i = dirs.length - 1; i >= 0; i--) {
    const dir = dirs[i]!;
    const res = await readProjectFile(dir, '.mcp.json', place);
    if (res.kind !== 'ok') continue;
    const entries = parseProjectMCPServers(res.text);
    if (entries.length === 0) return undefined;
    const list = entries.map((e) => `\`${e.name}\` (${e.transport})`).join(', ');
    const file = place ? path.posix.join(dir, '.mcp.json') : path.join(dir, '.mcp.json');
    // Only the facts: how (and whether) such an agent can reach these servers depends on the MCP
    // tools its operator gave it, so that belongs in the agent's instructions, not here.
    return (
      `# Project MCP Servers\n\n` +
      `\`${file}\` defines these MCP servers: ${list}. ` +
      `They are not among your own tools; if your instructions name a way to reach them, use that.`
    );
  }
  return undefined;
}

export async function loadProjectContext(opts: {
  def: AgentDef;
  cwd: string;
  place: ProjectFileReader | undefined;
  files?: readonly string[];
  skillsDir?: string;
}): Promise<string | undefined> {
  const relPaths = opts.files ?? DEFAULT_PROJECT_INSTRUCTIONS;
  if (!opts.cwd || relPaths.length === 0) return undefined;

  const dirs = await findSearchDirs(opts.cwd, opts.place);
  const bodies: string[] = [];
  const skillNames: string[] = [];
  const seenSkills = new Set<string>();
  const seenHashes = new Set<string>();
  const seenOversize = new Set<string>();

  for (const dir of dirs) {
    for (const rel of relPaths) {
      const res = await readProjectFile(dir, rel, opts.place);
      if (res.kind === 'missing') continue;
      const label = formatFileLabel(dir, rel, dirs.length > 1, opts.place);
      if (res.kind === 'oversize') {
        if (seenOversize.has(res.fullPath)) continue;
        seenOversize.add(res.fullPath);
        bodies.push(formatOversizeNote(label, res.fullPath, res.size));
        continue;
      }
      const hash = createHash('sha256').update(res.text).digest('hex');
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      const parsed = parseProjectInstructionFile(res.text);
      if (parsed.body) bodies.push(`## ${label}\n\n${parsed.body}`);
      for (const name of parsed.skills) {
        if (!seenSkills.has(name)) {
          seenSkills.add(name);
          skillNames.push(name);
        }
      }
    }
  }

  const parts: string[] = [];
  if (bodies.length > 0) parts.push(`# Project Local Instructions\n\n${bodies.join('\n\n')}`);
  const mcpSection = await loadProjectMCPSection(dirs, opts.place);
  if (mcpSection) parts.push(mcpSection);
  const skillSections = resolvePreloadedSkills(opts.def, skillNames, opts.skillsDir);
  if (skillSections.length > 0) parts.push(`# Preloaded Skills\n\n${skillSections.join('\n\n')}`);
  if (parts.length === 0) return undefined;

  const combined = parts.join('\n\n');
  const bytes = Buffer.byteLength(combined);
  if (bytes > PROJECT_CONTEXT_MAX_BYTES) {
    console.warn(`[project-context] ${opts.def.id}: truncated projectContext from ${bytes} to ${PROJECT_CONTEXT_MAX_BYTES} bytes`);
    return Buffer.from(combined).subarray(0, PROJECT_CONTEXT_MAX_BYTES).toString('utf8');
  }
  return combined;
}
