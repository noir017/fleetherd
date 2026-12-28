import { outOfPlace, ownPaths, type IterateItem, type Iteration, type LandHold } from './iterate.js';
import { namedIn } from './named-docs.js';
import { inPlaces } from './project-path.js';

/** What of a checked job may go in, and whether the person has to be asked. */

/**
 * What is documentation is told by where it stands, and in doubt it is not: Markdown elsewhere may be
 * a prompt, a template or test data that a program reads. mdx is code.
 */
const DOC_NAMES = /(?:^|\/)(?:(?:README|CHANGELOG|CHANGES|HISTORY)(?:[._-][\w.-]+)?\.(?:md|markdown|rst|adoc)|README|CHANGELOG|LICEN[SC]E|NOTICE|AUTHORS)$/i;
const DOC_PLACES = /^(?:[^/]+|(?:.*\/)?(?:docs?|documentation|website|site|blog|wiki)\/.+)\.(?:md|markdown|rst|adoc)$/i;
const DOCUMENT = /\.(?:md|markdown|rst|adoc)$/i;
/** Named for what a program or an agent is given to go by. */
const GIVEN = /(?:^|[/_.-])(?:prompts?|instructions|rules|conventions|templates?|fixtures?|testdata)(?:[/_.-]|$)/i;

/** What agents are run by, known by name. CONTRIBUTING is one: the gateway names it to the three (IterateCopies.rules). */
const AGENT_FILES = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|QWEN|CODEBUDDY|CONTRIBUTING|SKILL)(?:\.[\w-]+)?\.md$|(?:^|\/)\.[^/]+\/.*\.mdc?$/;

export const agentFile = (file: string): boolean => AGENT_FILES.test(file) || (!file.includes('/') && AGENT_FILES.test(file.toUpperCase().replace(/MD$/, 'md')));

/** What the agents of one project go by: its files of that kind, and what those say, in so far as it names documents. */
export interface AgentRules {
  files: readonly string[];
  text: string;
}
const NO_RULES: AgentRules = { files: [], text: '' };

/** Whether a change is documentation alone. Without the project's `rules` only what can be told by a name is. */
export function docsOnly(files: readonly string[], rules?: AgentRules): boolean {
  return files.length > 0 && files.every(documents(rules ?? NO_RULES));
}

function documents(rules: AgentRules): (file: string) => boolean {
  const kept = keptFrom(rules);
  return (f) => (DOC_NAMES.test(f) || DOC_PLACES.test(f)) && !GIVEN.test(f) && !kept(f);
}

/** What never lands by itself, wherever it stands: what agents are run by, and whatever a name with a dot hides. */
function keptFrom(rules: AgentRules): (file: string) => boolean {
  const skills = rules.files.filter((f) => /(?:^|\/)SKILL\.md$/.test(f)).map((f) => f.slice(0, -'SKILL.md'.length));
  const named = namedIn(rules.text);
  // Asked of documents alone: rule files speak of most directories that have code in them.
  const told = (f: string): boolean => (DOCUMENT.test(f) || DOC_NAMES.test(f)) && named(f);
  return (f) => /(?:^|\/)\./.test(f) || agentFile(f) || skills.some((dir) => f.startsWith(dir)) || told(f);
}

/** What is known of a merged result when it is asked whether that goes in. */
export interface Merged {
  /** What the project's agents go by; only looked for where the answer hangs on it. */
  rules?: AgentRules;
  /** A check of the project's failed, though it does without this change too. */
  failing?: boolean;
  /** Pre-existing failing check commands on the merged result. */
  old?: readonly string[];
}

/**
 * Whether a checked job goes in without the person: they took it already, or they said beforehand that such
 * a change may. Code does so only from the paths they named, and only when every check of the project passes.
 */
export function landHold(it: Iteration, item: IterateItem, merged: Merged = {}): LandHold | undefined {
  const files = item.files ?? [];
  if (item.accepted || it.settings.merge === 'all') return undefined;
  const out = outOfPlace(it.settings, files);
  if (out.length) return { why: 'only', files: out };
  if (it.settings.merge === 'ask') return { why: 'ask' };
  if (!files.length) return { why: 'empty' };
  const rules = merged.rules ?? NO_RULES;
  if (docsOnly(files, rules)) return undefined;
  const isDoc = documents(rules);
  const kept = keptFrom(rules);
  const protectedFiles = files.filter(kept);
  if (protectedFiles.length) return { why: 'protected', files: protectedFiles };
  const paths = ownPaths(it);
  const outside = files.filter((f) => !isDoc(f) && !inPlaces(f, paths));
  if (outside.length) return { why: it.settings.merge === 'paths' ? 'paths' : 'docs', files: outside };
  const failing = merged.failing || Boolean(merged.old?.length);
  if (failing) return { why: 'checks', checks: [...(merged.old ?? [])] };
  return undefined;
}

export function landsItself(it: Iteration, item: IterateItem, merged: Merged = {}): boolean {
  return landHold(it, item, merged) === undefined;
}

export interface CheckRun {
  command: string;
  ok: boolean;
  /** The end of what it printed. */
  output: string;
}

/**
 * The project's checks on the merged result, against the same checks on the commit it was merged
 * onto. `before` need only hold the ones that failed after: what failed there too is not this job's.
 */
export function judgeChecks(after: readonly CheckRun[], before: readonly CheckRun[]): { broken: CheckRun[]; old: string[] } {
  const failed = after.filter((c) => !c.ok);
  const old = new Set(before.filter((c) => !c.ok).map((c) => c.command));
  return { broken: failed.filter((c) => !old.has(c.command)), old: failed.map((c) => c.command).filter((c) => old.has(c)) };
}

/**
 * Commits on the project's branch that came from the iteration's copies and not through it: made in
 * a copy (`own`, by id) or the same change as one that was (`ownPatches`), and not one it landed.
 */
export function foreignCommits(
  added: readonly { sha: string; patch?: string }[],
  known: { landed: ReadonlySet<string>; own: ReadonlySet<string>; ownPatches: ReadonlySet<string> }
): string[] {
  return added
    .filter((c) => !known.landed.has(c.sha) && (known.own.has(c.sha) || (c.patch !== undefined && known.ownPatches.has(c.patch))))
    .map((c) => c.sha);
}
