import { configDir } from '../config/load.js';
import { libraryLine } from '../ipc/tools.js';
import { skillOrder } from './skill-order.js';
import { SkillIndex, skillBody, type SearchableSkill } from './skill-index.js';
import { missesOf, readQueryEvents, recordQueryEvent } from './skill-queries.js';
import {
  SKILL_FILE,
  activeSkillFiles,
  activeSkillStamp,
  frontmatterFields,
  isResidentFor,
  listSkillFiles,
  recordSkillUse,
  showSkill,
  skillReaches,
  type SkillFileSet,
} from './skills-store.js';

/**
 * The `skills` tool's two actions — search and show — as an agent in a conversation sees them.
 *
 * What it adds over the store: only skills that reach the asking agent (`fleetherd-hosts`,
 * `fleetherd-harnesses`) are searched; a resident hit says it is already in the agent's list, so the
 * agent uses it from there instead of reading it again through the tool; and `show` of a version
 * this conversation already read answers "unchanged" instead of the whole text again — Hermes
 * Agent's skill_view does the same, for the same reason (a skill re-read every few turns is context
 * spent twice). `again` is the way past that, for an agent whose context was compacted since.
 *
 * A caller outside the gateway (`external-calls.ts`) is asked for too, and gets neither: it has no
 * skill list and no files of the gateway's on a machine it can read, so `search` answers without a
 * path or a resident note and says to read a hit with `show` instead.
 *
 * Every search and every read goes into the query log (skill-queries.ts), which is where a search
 * that found nothing, or hits nobody opened, are read from.
 */

/** Who is asking: the agent answering the conversation, and where it runs. */
export interface LibraryAsker {
  conversation?: string;
  /** Incremented by `/new`: a read before it is not in the agent's context any more. */
  generation?: number;
  agent?: string;
  /** The agent's `host:`, or `local`. */
  host: string;
  /** As `fleetherd-harnesses` names it (managed-skills.ts skillHarnessOf). */
  harness: string;
  /**
   * A caller outside the gateway rather than an agent it started: no conversation, no skill list,
   * and no files of ours to open — so no `path` and no resident note in what it reads.
   */
  external?: boolean;
}

export interface SearchResult {
  name: string;
  description: string;
  category?: string;
  resident: boolean;
  /** Where the skill's files are on the asking agent's machine, from its last start. Not for an
   * external caller, which cannot read that path. */
  path?: string;
  /** Said for a resident hit: it is in the agent's own skill list already. */
  note?: string;
}

export interface SearchAnswer {
  query: string;
  results: SearchResult[];
  /** When nothing matched: what the library has, so the agent can rephrase or stop looking. */
  note?: string;
  /** For an external caller, whose hits carry no path: how to read one whole. */
  help?: string;
}

/** How `show` answers: `again` past the "unchanged" stub, `raw` for a read that is not the agent's context. */
export interface ShowMode {
  again?: boolean;
  raw?: boolean;
}

/** The maximum a search returns. Each result is a description the agent reads, so a few. */
export const SEARCH_LIMIT = 5;

const SKILLS_HOME = '~/.fleetherd/skills';

export class SkillLibrary {
  private cached: { stamp: string; index: SkillIndex; skills: Map<string, SkillFileSet> } | undefined;
  /** Per conversation and generation: `name/file` → the version last shown in full. */
  private readonly shown = new Map<string, Map<string, string>>();

  constructor(private readonly dir: () => string = configDir) {}

  /**
   * The skills that can be searched, and an index over them, rebuilt only when one changed.
   *
   * "Changed" is judged by `activeSkillStamp` (stat only), not by the content versions it used to
   * compare: those meant reading and hashing every file of every skill on every search, which was
   * the whole cost of a search. The stamp is taken BEFORE the files are read, so a write landing in
   * between moves the next stamp — the worst a race costs is one extra rebuild, never an index
   * older than the stamp it is filed under.
   */
  private library(): { index: SkillIndex; skills: Map<string, SkillFileSet> } {
    const dir = this.dir();
    const stamp = `${dir}\n${activeSkillStamp(dir)}`;
    if (this.cached?.stamp !== stamp) {
      const sets = activeSkillFiles(dir);
      const docs: SearchableSkill[] = sets.map((s) => {
        const md = s.files.get(SKILL_FILE)?.toString('utf8') ?? '';
        return { name: s.name, description: descriptionOf(md), ...(s.meta.category ? { category: s.meta.category } : {}), body: skillBody(md) };
      });
      this.cached = { stamp, index: new SkillIndex(docs), skills: new Map(sets.map((s) => [s.name, s])) };
    }
    return this.cached;
  }

  search(query: string, asker: LibraryAsker, now = Date.now()): SearchAnswer {
    const { index, skills } = this.library();
    const reaching = (name: string): boolean => {
      const s = skills.get(name);
      return s !== undefined && skillReaches(s.meta, asker.host, asker.harness);
    };
    // Ask for more than the limit: hits that do not reach this agent are dropped after ranking.
    const hits = index.search(query, SEARCH_LIMIT * 4).filter((h) => reaching(h.name)).slice(0, SEARCH_LIMIT);
    const results = hits.map((h): SearchResult => {
      const s = skills.get(h.name)!;
      const md = s.files.get(SKILL_FILE)?.toString('utf8') ?? '';
      const resident = isResidentFor(s.meta, asker.agent);
      const row: SearchResult = {
        name: h.name,
        description: descriptionOf(md),
        ...(s.meta.category ? { category: s.meta.category } : {}),
        resident,
      };
      // An external caller can open neither the path nor the agent's own skill list: both lines
      // would be dead ends for it, and `help` below names the way it actually reads a hit.
      if (asker.external) return row;
      return {
        ...row,
        path: `${SKILLS_HOME}/${h.name}/${SKILL_FILE}`,
        ...(resident ? { note: 'already in your skill list: use it from there' } : {}),
      };
    });
    recordQueryEvent(this.dir(), {
      kind: 'search',
      at: new Date(now).toISOString(),
      query,
      hits: results.map((r) => r.name),
      ...(asker.conversation ? { conversation: asker.conversation } : {}),
      ...(asker.agent ? { agent: asker.agent } : {}),
    });
    if (results.length > 0) {
      return asker.external ? { query, results, help: 'read one whole with skills show <name>' } : { query, results };
    }
    const library = libraryLine(this.categories(asker));
    return { query, results, note: library ? `no skill matched. ${library}` : 'no skill matched' };
  }

  /**
   * How many skills, and per category (resident and library both), for the tool's description.
   * Each category also names its library skills — the ones not already in the agent's own skill
   * list — that reach every one of `askers` (all of them, when none is given): a name is what makes
   * an agent look a skill up. More than one asker is a skill directory several harnesses read.
   * `names` is those same skills across the categories, the most used first (skill-order.ts).
   */
  categories(...askers: LibraryAsker[]): {
    total: number;
    library: number;
    names: string[];
    categories: Array<{ name: string; count: number; library: string[] }>;
  } {
    const { skills } = this.library();
    const counts = new Map<string, { count: number; library: string[] }>();
    let library = 0;
    for (const s of skills.values()) {
      if (!s.meta.resident) library++;
      const c = s.meta.category ?? 'other';
      const entry = counts.get(c) ?? { count: 0, library: [] };
      entry.count++;
      const inLibrary =
        askers.length > 0
          ? askers.every((a) => !isResidentFor(s.meta, a.agent) && skillReaches(s.meta, a.host, a.harness))
          : !s.meta.resident;
      if (inLibrary) entry.library.push(s.name);
      counts.set(c, entry);
    }
    const categories = [...counts]
      .map(([name, e]) => ({ name, count: e.count, library: e.library.sort() }))
      // The uncategorized last whatever their number: "other 12" first would say nothing about the library.
      .sort((a, b) => Number(a.name === 'other') - Number(b.name === 'other') || b.count - a.count || a.name.localeCompare(b.name));
    const rank = new Map(skillOrder(this.dir()).map((name, i) => [name, i]));
    const rankOf = (name: string): number => rank.get(name) ?? rank.size;
    const names = categories.flatMap((c) => c.library).sort().sort((a, b) => rankOf(a) - rankOf(b));
    return { total: skills.size, library, names, categories };
  }

  /**
   * One file of a skill, for the agent to follow. SKILL.md comes with the skill's other files and
   * where they are on the agent's machine; a version this conversation already read comes back as
   * a stub unless `again`. Counts as using the skill.
   *
   * `raw` is a read for a file or a pipe (`show --raw`), not for the agent's context: always whole,
   * and not remembered as read, so a later plain `show` still prints it.
   */
  show(name: string, file: string | undefined, asker: LibraryAsker, mode: ShowMode = {}, now = Date.now()): unknown {
    const again = mode.again === true || mode.raw === true;
    const dir = this.dir();
    const shown = showSkill(name, file, dir);
    const seenKey = asker.conversation ? `${asker.conversation}#${asker.generation ?? 0}` : undefined;
    const fileKey = `${shown.name}/${shown.file}`;
    const seen = seenKey ? this.shown.get(seenKey) : undefined;
    recordQueryEvent(dir, {
      kind: 'show',
      at: new Date(now).toISOString(),
      name: shown.name,
      ...(asker.conversation ? { conversation: asker.conversation } : {}),
      ...(asker.agent ? { agent: asker.agent } : {}),
    });
    if (shown.status !== 'archived') recordSkillUse(shown.name, asker.agent, 'read', dir, now);
    if (!again && seen?.get(fileKey) === shown.version) {
      return {
        name: shown.name,
        file: shown.file,
        version: shown.version,
        unchanged: true,
        note: 'unchanged since this conversation read it; show it again with --again if it is no longer in your context',
      };
    }
    if (seenKey && mode.raw !== true) this.remember(seenKey, fileKey, shown.version);
    if (shown.file !== SKILL_FILE) return shown;
    const files = listSkillFiles(shown.name, dir)
      .map((f) => f.path)
      .filter((p) => p !== SKILL_FILE);
    return {
      ...shown,
      // The directory on the agent's machine; an external caller reads every file through `show`.
      ...(asker.external ? {} : { path: `${SKILLS_HOME}/${shown.name}` }),
      ...(files.length > 0 ? { files } : {}),
    };
  }

  private remember(seenKey: string, fileKey: string, version: string): void {
    const map = this.shown.get(seenKey) ?? new Map<string, string>();
    map.set(fileKey, version);
    this.shown.set(seenKey, map);
  }

  /** The misses of one conversation since a time — what the review is shown as a hint. */
  missesOf(conversation: string, sinceMs: number): string[] {
    return missesOf(readQueryEvents(this.dir()), conversation, sinceMs);
  }
}

function descriptionOf(md: string): string {
  return frontmatterFields(md).get('description')?.trim() ?? '';
}
