import fs from 'node:fs';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import { deliveredTo } from './managed-skills.js';
import { activeSkillFiles, isSkillName, SKILL_FILE } from './skills-store.js';

export interface ProjectFileReader {
  host: { readFile: (remotePath: string, maxBytes: number) => Promise<Buffer> };
}

export const DEFAULT_PROJECT_INSTRUCTIONS: readonly string[] = ['.agents/AGENTS.md'];
const PROJECT_FILE_MAX_BYTES = 32 * 1024;
const PROJECT_CONTEXT_MAX_BYTES = 64 * 1024;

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

async function readProjectFile(cwd: string, rel: string, place: ProjectFileReader | undefined): Promise<string | undefined> {
  if (!isSafeRelativePath(rel)) return undefined;
  try {
    if (place) {
      const remotePath = path.posix.join(cwd, rel.replace(/\\/g, '/'));
      const raw = await place.host.readFile(remotePath, PROJECT_FILE_MAX_BYTES);
      return raw.toString('utf8');
    }
    const localPath = path.join(cwd, rel);
    const raw = fs.readFileSync(localPath);
    const capped = raw.byteLength > PROJECT_FILE_MAX_BYTES ? raw.subarray(0, PROJECT_FILE_MAX_BYTES) : raw;
    return capped.toString('utf8');
  } catch {
    return undefined;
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

export async function loadProjectContext(opts: {
  def: AgentDef;
  cwd: string;
  place: ProjectFileReader | undefined;
  files?: readonly string[];
  skillsDir?: string;
}): Promise<string | undefined> {
  const relPaths = opts.files ?? DEFAULT_PROJECT_INSTRUCTIONS;
  if (!opts.cwd || relPaths.length === 0) return undefined;

  const bodies: string[] = [];
  const skillNames: string[] = [];
  const seenSkills = new Set<string>();

  for (const rel of relPaths) {
    const text = await readProjectFile(opts.cwd, rel, opts.place);
    if (text === undefined) continue;
    const parsed = parseProjectInstructionFile(text);
    if (parsed.body) bodies.push(`## ${rel}\n\n${parsed.body}`);
    for (const name of parsed.skills) {
      if (!seenSkills.has(name)) {
        seenSkills.add(name);
        skillNames.push(name);
      }
    }
  }

  const parts: string[] = [];
  if (bodies.length > 0) parts.push(`# Project Local Instructions\n\n${bodies.join('\n\n')}`);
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
