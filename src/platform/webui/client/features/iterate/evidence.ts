import type { EvidenceFile } from '../../../../../core/iterate.js';
import { inlineImageType, inlineVideoType, readableKind } from '../../../file-kinds.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { READER_OPEN_COMMAND, READER_OPEN_IMAGE_COMMAND } from '../reader/plugin.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';

export function evidenceUrl(id: string, file: EvidenceFile): string {
  return `api/iterate/evidence?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file.file)}`;
}

/** Recordings that are playing where they are listed, by `EvidenceFile.file`. */
export interface EvidenceState {
  readonly playing: ReadonlySet<string>;
  toggle(file: string): void;
}

const FOLDED_FILES = 4;

/** What says it at a glance first: recordings, then pictures, then text and the rest. */
function inOrder(files: readonly EvidenceFile[]): { seen: EvidenceFile[]; read: EvidenceFile[] } {
  const videos = files.filter((f) => inlineVideoType(f.name));
  const pictures = files.filter((f) => inlineImageType(f.name));
  return { seen: [...videos, ...pictures], read: files.filter((f) => !videos.includes(f) && !pictures.includes(f)) };
}

/**
 * What a check left as proof: pictures as thumbnails, recordings played below (`renderPlaying`), text in
 * the reader, the rest to download. With `more`, only what is seen at a glance, and a way to the rest.
 */
export function renderEvidence(
  ctx: PluginContext,
  id: string,
  files: readonly EvidenceFile[],
  state: EvidenceState,
  more?: () => void
): TemplateResult | typeof nothing {
  if (files.length === 0) return nothing;
  const { seen, read } = inOrder(files);
  const shown = !more || files.length <= FOLDED_FILES ? [...seen, ...read] : seen.length ? seen : read.slice(0, FOLDED_FILES);
  const left = files.length - shown.length;
  return html`<div class="it-proof">
    ${shown.map((f) => evidenceItem(ctx, evidenceUrl(id, f), f, state))}
    ${left > 0 && more ? html`<button type="button" class="it-file is-more" data-it-act="more-files" @click=${more}>${tr('iterate.moreFiles', { count: left })}</button>` : nothing}
  </div>`;
}

export function renderPlaying(id: string, files: readonly EvidenceFile[], state: EvidenceState): TemplateResult {
  const playing = files.filter((f) => state.playing.has(f.file) && inlineVideoType(f.name));
  return html`${playing.map(
    (f) => html`<video class="it-video" src=${evidenceUrl(id, f)} controls autoplay playsinline preload="metadata" aria-label=${f.name} @loadedmetadata=${intoView}></video>`,
  )}`;
}

/** It opens below the buttons, which on a phone is off the screen, and has its height only now. */
function intoView(ev: Event): void {
  (ev.currentTarget as HTMLElement).scrollIntoView({ block: 'nearest' });
}

/** The proof of a job that was dropped is kept for a while only. */
function goneShot(ev: Event): void {
  const shot = (ev.currentTarget as HTMLElement).closest<HTMLButtonElement>('.it-shot');
  if (!shot) return;
  shot.classList.add('is-gone');
  shot.disabled = true;
}

function evidenceItem(ctx: PluginContext, url: string, f: EvidenceFile, state: EvidenceState): TemplateResult {
  if (inlineImageType(f.name)) {
    return html`<button
      type="button"
      class="it-shot"
      title=${f.name}
      @click=${(ev: MouseEvent) =>
        void ctx.commands.execute(READER_OPEN_IMAGE_COMMAND, { src: url, alt: f.name, restoreFocus: ev.currentTarget as HTMLElement })}
    ><img src=${url} alt=${f.name} loading="lazy" @error=${goneShot} /></button>`;
  }
  if (inlineVideoType(f.name)) {
    const on = state.playing.has(f.file);
    return html`<button type="button" class=${`it-file is-video${on ? ' is-on' : ''}`} aria-expanded=${on ? 'true' : 'false'} @click=${() => state.toggle(f.file)}>
      ${unsafeHTML(icon('video'))}<span>${f.name}</span>
    </button>`;
  }
  if (readableKind(f.name)) {
    return html`<button
      type="button"
      class="it-file"
      @click=${() => void ctx.commands.execute(READER_OPEN_COMMAND, { viewUrl: `${url}&view=1`, title: f.name, downloadUrl: url })}
    >${unsafeHTML(icon('note'))}<span>${f.name}</span></button>`;
  }
  return html`<a class="it-file" href=${url} download=${f.name} title=${tr('common.download')}>${unsafeHTML(icon('download'))}<span>${f.name}</span></a>`;
}
