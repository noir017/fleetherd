import path from 'node:path';
import type { Config } from '../config/schema.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { ITERATE, knownPage, shelfOf, type Iteration, type MainDesk } from '../core/iterate.js';
import { pageRefusal } from '../core/iterate-hand-in.js';
import { recordsText, recordText, staleText } from '../core/iterate-messages.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import { formatInZone } from '../core/schedule.js';
import type { IterateTextResult } from '../ipc/protocol.js';
import { scrub } from './iterate-git.js';
import type { StatusPage } from './iterate-site.js';
import type { IterateStore } from './iterate-store.js';
import { WorkspaceConflictError, type WorkspaceWriteExpect } from './workspace.js';

/** The page of what was found out and the records, as `fleetherd iterate page` and `records` show them, and the page as the main agent writes it. */

export interface PageSource {
  readonly deps: { readonly config: Config; readonly store: IterateStore; readonly tz: string };
  offline(it: Iteration): boolean;
  copiesOf(it: Iteration): { statusPage(): Promise<StatusPage>; writeStatusPage(text: string, expect: WorkspaceWriteExpect): Promise<void> };
  dispatch(id: string, ev: IterateEvent): Iteration | undefined;
}

/** Times the page is read again when it changed between the look and the write. */
const WRITE_TRIES = 3;

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

const sayer = (source: PageSource): Say => (key, params) => tIterate(localeOf(source.deps.config), key, params);
const messageOf = (e: unknown): string => scrub(e instanceof Error ? e.message : String(e));

/** `now`: what is on the page instead of what the agent took to be there. */
export type SavedPage = { ok: true; text: string } | { ok: false; why: string; now?: string };

/**
 * The main agent's page, over the one it last saw at that desk and no other. The person can save theirs at any
 * moment of this: the write expects the version that was compared here (security invariant 9), so it
 * then fails, and what they saved is found by the next comparison.
 */
export async function savePage(source: PageSource, id: string, body: string, by: MainDesk): Promise<SavedPage> {
  const say = sayer(source);
  const text = body.trim();
  const wrong = pageRefusal(text, localeOf(source.deps.config));
  if (wrong) return { ok: false, why: wrong };
  const it = source.deps.store.get(id);
  if (!it) return { ok: false, why: say('err.gone') };
  if (source.offline(it)) return { ok: false, why: say('refuse.page.failed', { why: say('err.machine', { host: it.project.host }) }) };
  const stale = (now: string): SavedPage => {
    source.dispatch(id, { type: 'page', text: now });
    return { ok: false, why: say('refuse.page.unseen'), now };
  };
  const copies = source.copiesOf(it);
  try {
    for (let tries = 1, saved = false; !saved; tries++) {
      const was = await copies.statusPage();
      // Compared once the file is read: what the person saves from here on has another version.
      if (was.text !== knownPage(source.deps.store.get(id) ?? it, by) && was.text.trim() !== text) return stale(was.text);
      saved = await copies.writeStatusPage(text, was.version).then(
        () => true,
        (e: unknown) => {
          if (e instanceof WorkspaceConflictError && tries < WRITE_TRIES) return false;
          throw e;
        }
      );
    }
  } catch (e) {
    return { ok: false, why: say('refuse.page.failed', { why: messageOf(e) }) };
  }
  console.log(`[iterate] ${id}: the page was written by the main agent`);
  source.dispatch(id, { type: 'wrote', text, by });
  return { ok: true, text: say('took.page', { length: text.length, max: ITERATE.pageChars }) };
}

/** `iterate page` with a text, from the main agent. */
export async function writePageResult(source: PageSource, id: string, body: string, by: MainDesk): Promise<IterateTextResult> {
  const saved = await savePage(source, id, body, by);
  if (saved.ok) return { text: saved.text };
  if (saved.now === undefined) throw new Error(saved.why);
  // It has it now: the next one is over this.
  source.dispatch(id, { type: 'saw', text: saved.now, by });
  return { text: staleText(saved.now, localeOf(source.deps.config)), refused: true };
}

/** `iterate page`: the file as it is, or what was last read of it. `by`: whoever looks is the one who writes it. */
export async function pageResult(source: PageSource, it: Iteration, by: MainDesk | undefined): Promise<IterateTextResult> {
  const say = sayer(source);
  const shown = (text: string, head: string): IterateTextResult => {
    if (by && knownPage(source.deps.store.get(it.id) ?? it, by) !== text) source.dispatch(it.id, { type: 'saw', text, by });
    return { text: `${head}\n\n${text.trim() || say('main.pageEmpty')}` };
  };
  let why: string;
  try {
    if (!source.offline(it)) {
      const { text, cut } = await source.copiesOf(it).statusPage();
      return shown(text, say('page.head', { name: it.name, length: `${text.length}${cut ? '+' : ''}`, max: ITERATE.pageChars }));
    }
    why = say('err.machine', { host: it.project.host });
  } catch (e) {
    why = messageOf(e);
  }
  if (!it.page) throw new Error(why);
  const { tz } = source.deps;
  return shown(it.page.text, say('page.last', { why, at: `${formatInZone(it.page.at, tz)} (${tz})` }));
}

/** `iterate records`: the list, or everything there is about `job`. `id`: the one that was asked for by it. */
export function recordsResult(source: PageSource, it: Iteration, o: { id?: string; job?: string; all?: boolean }): IterateTextResult {
  const locale = localeOf(source.deps.config);
  const { store } = source.deps;
  const { branch } = it.project;
  if (o.job === undefined) return { text: recordsText(store.records(it.id), { branch, locale, all: o.all, id: o.id }) };
  const record = store.record(it.id, o.job);
  if (!record) {
    const key = o.job.startsWith('r') ? o.job : `#${o.job}`;
    throw new Error(sayer(source)('records.missing', { key, id: o.id ? ` ${o.id}` : '' }));
  }
  // A record of an older version is without the checker's words, which the job has for as long as it waits.
  const reason = shelfOf(it).find((i) => String(i.n) === o.job)?.verdict?.reason;
  return { text: recordText(record, { branch, locale, tz: source.deps.tz, evidenceDir: path.join(store.dirOf(it.id), 'evidence'), reason }) };
}
