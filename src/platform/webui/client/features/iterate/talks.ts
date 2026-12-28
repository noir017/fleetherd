import type { JobTopics, PastTopic } from '../../../../../core/iterate.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';

/** The conversations jobs were picked, done and checked in, wherever each can be read now. */
export interface JobTalks {
  /** Undefined where there is nothing to open: the topic was deleted and the gateway keeps no history. */
  where(topic: string): 'topic' | 'history' | undefined;
  open(topic: string, title: string): void;
}

/** A job's conversations, as small links; nothing for a job from before each had topics of its own. */
export function renderTalks(
  talks: JobTalks,
  topics: JobTopics | undefined,
  job: { readonly n: number | string; readonly title: string },
  prior?: readonly PastTopic[],
): TemplateResult | typeof nothing {
  const links = (['pick', 'worker', 'reviewer'] as const).flatMap((role) => {
    const roleLabel = tr(`iterate.talk.${role}`);
    const current = topics?.[role];
    const past = (prior ?? []).filter((p) => p.role === role && p.id !== current);
    const entries: Array<{ id: string; attr: string; label: string }> = [
      ...past.map((p, i) => ({
        id: p.id,
        attr: `prior-${role}`,
        label: past.length > 1 ? `${tr('iterate.talk.prior', { role: roleLabel })} ${i + 1}` : tr('iterate.talk.prior', { role: roleLabel }),
      })),
      ...(current ? [{ id: current, attr: role, label: roleLabel }] : []),
    ];
    return entries.flatMap(({ id, attr, label }) => {
      const where = talks.where(id);
      if (!where) return [];
      const title = `${tr('iter.job', { n: job.n })} ${job.title} · ${label}`;
      return html`<button
        type="button"
        class="it-talk"
        data-it-talk=${attr}
        title=${where === 'topic' ? label : tr('iterate.talk.kept')}
        @click=${() => talks.open(id, title)}
      >${unsafeHTML(icon(where === 'topic' ? 'chat' : 'history'))}<span>${label}</span></button>`;
    });
  });
  return links.length ? html`<div class="it-talks">${links}</div>` : nothing;
}
