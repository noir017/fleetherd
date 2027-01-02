import type { AskCard, InboundMessage, PluginCard } from '../../types.js';
import type { MessageKind } from '../adapter.js';
import type { HistoryPanelRead, HistoryPanelSession, SchedulePanelDetailResult, SchedulePanelTaskDetail } from '../workbench.js';
import {
  escapeHtml,
  renderWebAsk,
  renderWebMarkdown,
  renderWebPluginCard,
  renderWebSubagent,
  renderWebToolLines,
} from '../web-markdown.js';
import { toolGlyph } from './icons.js';
import { withoutLinks } from './linked-files.js';
import type { WebMessage } from './protocol.js';

/**
 * One message body's html, from its kind and its text.
 *
 * A line-based kind is one row per line: a tool's progress, a subagent's card (under its header),
 * and a sub-agent report, whose whole
 * point is that a burst of `🔔` lines folds to one row each. Markdown would merge them into one
 * paragraph. Shared by the send path (`index.ts`) and every later edit (`revise`) because a
 * bubble's kind is given once and both ends must render the same way.
 */
export function webMessageHtml(kind: MessageKind | undefined, text: string, ask?: AskCard, pluginCard?: PluginCard): string {
  if (ask) return renderWebAsk(ask);
  if (pluginCard) return renderWebPluginCard(pluginCard);
  // Only a tool bubble's glyphs become icons: a report's lines are sub-agent updates, not tools.
  if (kind === 'tools') return renderWebToolLines(text, toolGlyph);
  if (kind === 'subagent') return renderWebSubagent(text, toolGlyph);
  // A `schedule` card is drawn from its data when sent (index.ts) and never edited; its text alone
  // can only be shown as the markdown it is.
  return kind === 'report' ? renderWebToolLines(text) : renderWebMarkdown(text);
}

/**
 * A task's page with its prompt rendered the way the transcript renders a message, so the page shows
 * a long Markdown prompt as text rather than as source. A command is shown as typed, so it gets none.
 */
export function withPromptHtml(detail: SchedulePanelTaskDetail): SchedulePanelTaskDetail {
  const prompt = detail.fields.prompt;
  return prompt === undefined || detail.task.kind === 'bash' ? detail : { ...detail, promptHtml: renderWebMarkdown(prompt) };
}

export function withPromptHtmlResult(result: SchedulePanelDetailResult): SchedulePanelDetailResult {
  return result.ok ? { ...result, detail: withPromptHtml(result.detail) } : result;
}

/** One conversation from the library, as the page opens it in the transcript's place. */
export interface WebHistoryRead {
  session: HistoryPanelSession;
  messages: WebMessage[];
  /** What the store's bound left out — see `HistoryPanelRead.note`. */
  note?: string;
}

/** The card delegation.ts sends the agent that opened sub-agent topics; the library records it as a prompt. */
const UPDATES_CARD = '[sub-agent updates]';

export function drawnRead(read: HistoryPanelRead): WebHistoryRead {
  return { session: read.session, messages: historyMessages(read.messages), ...(read.note ? { note: read.note } : {}) };
}

/**
 * A library read as the messages a topic would have shown, so the page draws a recorded
 * conversation with the same bubbles, markdown and tool folding as a live one.
 *
 * Rendered here rather than in the page because this side is where markdown becomes markup: the
 * escaping lives in `web-markdown.ts`, and a second renderer in the page would be a second XSS
 * boundary. What the library keeps is less than a topic held, and the mapping says so in shape:
 * - the operator's prompt is their own bubble, escaped and not rendered, as `record` posts it;
 * - an agent reply is markdown;
 * - consecutive tool rows are one tool bubble, a line each. The store has already folded a run
 *   into one line (`[37 tool calls: Bash ×20, …]`) or cut a call to its first line, so a line is
 *   all there is — there is no ✓ and no duration, because the library never kept them;
 * - a prompt the gateway wrote rather than the person (`subagent`) is drawn as the bubble it was
 *   in the topic: the updates card as a report, a task handed to a sub-agent as a dispatch. The
 *   library tells the two apart only by its turn's trigger, which a read does not carry, so the
 *   card is known by the words delegation.ts starts it with.
 * Ids are `h<row id>`, which no live message can be (`nextId` writes `w<n>`).
 */
export function historyMessages(rows: HistoryPanelRead['messages']): WebMessage[] {
  const out: WebMessage[] = [];
  let run: { id: number; at: number; endedAt: number; lines: string[] } | null = null;
  const bubble = (id: number, at: number, own: boolean, html: string, kind?: MessageKind, endedAt?: number): WebMessage => ({
    id: `h${id}`,
    own,
    html,
    at,
    ...(endedAt !== undefined ? { endedAt } : {}),
    buttons: [],
    reactions: [],
    ...(kind ? { kind } : {}),
  });
  const flush = (): void => {
    if (!run) return;
    out.push(
      bubble(
        run.id,
        run.at,
        false,
        webMessageHtml('tools', run.lines.join('\n')),
        'tools',
        run.endedAt > run.at ? run.endedAt : undefined,
      ),
    );
    run = null;
  };
  for (const row of rows) {
    if (row.role === 'tool') {
      const line = row.text.split('\n', 1)[0] ?? '';
      if (run) {
        run.lines.push(line);
        if (row.at > run.endedAt) run.endedAt = row.at;
      } else {
        run = { id: row.id, at: row.at, endedAt: row.at, lines: [line] };
      }
      continue;
    }
    flush();
    if (row.role === 'user' && row.kind === 'subagent') {
      const kind: MessageKind = row.text.startsWith(UPDATES_CARD) ? 'report' : 'dispatch';
      out.push(bubble(row.id, row.at, false, webMessageHtml(kind, row.text), kind));
    } else if (row.role === 'user') {
      out.push(bubble(row.id, row.at, true, renderBody(row.text, [])));
    } else {
      out.push(bubble(row.id, row.at, false, webMessageHtml(undefined, row.text)));
    }
  }
  flush();
  return out;
}

const UNESCAPES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

/** `escapeHtml` undone, for a name read back out of html this file wrote. */
function unescapeHtml(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => UNESCAPES[e] ?? e);
}

type FilesOf = NonNullable<InboundMessage['attachments']>;

/** A text without its links to those of `files` it brought by link (`WebRoom.linkedFiles`). */
export function unlinked(text: string, files: FilesOf): string {
  return withoutLinks(text, (token) => files.find((f) => f.url === `f/${token}`)?.name);
}

/** What the page shows of a message. A command is shown as typed: `/btw` hands its links on as words. */
export const shownText = (text: string, files: FilesOf): string => (text.trimStart().startsWith('/') ? text : unlinked(text, files));

/** What a topic is named by: nobody knows a file by its link. */
export const titleText = (text: string, files: FilesOf): string => shownText(text, files) || (text.trim() ? files.map((f) => f.name ?? '').join(' ') : '');

export function filesNote(all: number, linked: number): string {
  if (all === 0) return '';
  return ` (+${all} file${all === 1 ? '' : 's'}${linked > 0 ? `, ${linked} by link` : ''})`;
}

/**
 * The files a message shows, as `fetch-messages` lists attachments: the one an agent sent, and the
 * pictures the person sent (`keepPictures`, drawn by `renderBody` as `img.shot`). Their URLs are the
 * page-relative `f/<token>` the page itself uses — reachable only through the page's login, which is
 * why `fetch-file` exists.
 */
export function publishedFiles(msg: WebMessage): NonNullable<InboundMessage['attachments']> {
  const out: NonNullable<InboundMessage['attachments']> = [];
  if (msg.file) out.push({ type: msg.file.image ? 'image' : 'file', url: msg.file.url, name: msg.file.name });
  for (const m of msg.html.matchAll(/<img class="shot" src="(f\/[0-9a-f]{32})" alt="([^"]*)"/g)) {
    out.push({ type: 'image', url: m[1]!, name: unescapeHtml(m[2]!) });
  }
  return out;
}

/** A browser upload, as the attachment pipeline wants it. */
export function toAttachment(file: { name: string; mime: string; data: string }): NonNullable<InboundMessage['attachments']>[number] {
  return {
    // `audio` for the page's own voice recordings (and any uploaded audio file): it is what makes a
    // recording sent on its own a voice message the daemon transcribes (see core/voice.ts).
    type: file.mime.startsWith('image/') ? 'image' : file.mime.startsWith('audio/') ? 'audio' : 'file',
    // A `data:` URL, the shape `adapter-telegram` already hands over for every inbound photo —
    // so `daemon/attachment-io.ts` has a branch for it, and the SSRF guard it would otherwise
    // apply has nothing to act on (no host to resolve, no request to make). Writing the bytes
    // to a temp file and passing `file://` was the obvious alternative and is refused outright
    // by that same guard, which admits http(s) only.
    url: `data:${file.mime || 'application/octet-stream'};base64,${file.data}`,
    name: file.name,
    ...(file.mime ? { mime: file.mime } : {}),
  };
}

/**
 * The operator's own message: their text verbatim, the pictures they sent, and a line naming
 * whatever they attached.
 *
 * Verbatim, NOT through `renderWebMarkdown` the way the agent's side is. What the operator
 * typed is a prompt, and a prompt is the one text on this page whose exact characters matter:
 * it is what the agent received, and this echo is where you check that. Rendering it swallowed
 * the difference — a list written "1. … 2. …" and interrupted by a line the parser did not read
 * as an item came back "1. … 1. …", so the transcript disagreed with the compose box about what
 * had been sent. Every other platform in this directory shows the user's own message as their
 * client typed it; this is that same behaviour, arrived at from a bug report.
 *
 * `escapeHtml` still runs, and must: verbatim means the characters, not the markup.
 *
 * A picture is an `img.shot` — the class the page already opens full-screen on a tap and hides
 * when it 404s — and its name chip stays below it either way. That chip is what is left once the
 * download table forgets the file or a restart empties it, exactly as with a picture the agent sent.
 */
export function renderBody(
  text: string,
  attachments: ReadonlyArray<{ name?: string }>,
  shots: ReadonlyArray<{ name: string; url: string }> = []
): string {
  const body = `<div class="raw">${escapeHtml(text)}</div>`;
  if (attachments.length === 0) return body;
  const pictures = shots.length
    ? `<div class="shots">${shots
        .map((s) => `<img class="shot" src="${escapeHtml(s.url)}" alt="${escapeHtml(s.name)}" loading="lazy">`)
        .join('')}</div>`
    : '';
  const names = attachments.map((a) => `<span class="chip">${escapeHtml(a.name ?? 'file')}</span>`).join('');
  return `${body}${pictures}<div class="files">${names}</div>`;
}
