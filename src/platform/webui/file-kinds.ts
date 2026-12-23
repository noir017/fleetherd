/**
 * What a file may be shown as, by its name: the closed lists the server serves by and the page draws
 * by, so the two cannot disagree about the same file. Pure; the page's script bundles it.
 */

/**
 * The image types a published file may be served as itself, instead of as an opaque download.
 *
 * Every other file leaves this daemon as `application/octet-stream; attachment` so that an
 * agent-sent `.html` cannot render on the origin holding this session's cookie — see
 * `server.ts` `download()`. An image has to break that rule to be visible at all, so the set
 * is a closed list of RASTER formats and the decision is made in exactly one place.
 *
 * Two things make the exception safe, and both are load-bearing:
 *
 * - **No SVG.** An `.svg` is XML with `<script>` in it and a browser runs it as a document.
 *   It is the one image format that is also code, and it stays a download.
 * - **The extension is trusted only because `nosniff` pins it.** A file *named* `.png` whose
 *   bytes are HTML is served as `image/png`, and `X-Content-Type-Options: nosniff` forbids the
 *   browser from sniffing a document back out of it. It renders as a broken image, which is
 *   the correct outcome; without `nosniff` the same file would be a stored XSS.
 *
 * Deliberately absent: PDF (a document format with its own scripting, which browsers render),
 * and TIFF (which no browser displays — an inline TIFF would be a broken image where a
 * download was useful).
 */
export function inlineImageType(name: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'avif':
      return 'image/avif';
    case 'bmp':
      return 'image/bmp';
    default:
      return undefined;
  }
}

/**
 * The recordings an iteration's check may leave, served as themselves for the page's `<video>` on the
 * terms above. Two containers every browser of today plays; a `.mov` stays a download.
 */
export function inlineVideoType(name: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext === 'mp4' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : undefined;
}

/** How a readable file is shown: through the markdown renderer, or as its text verbatim. */
export type ReadableKind = 'markdown' | 'text';

const MARKDOWN = new Set(['md', 'markdown']);

/**
 * Text an agent writes and sends, shown as it is. A closed list rather than "anything that decodes
 * as UTF-8", so the page can offer the button before anyone has read a byte — the decision rides on
 * the message (`WebMessage.file.view`), made here, the way `inlineImageType` makes the picture one.
 * Source formats a browser would execute (html, svg, js) are here on purpose: see reading.ts.
 */
const TEXT = new Set([
  // prose and data
  'txt', 'text', 'log', 'out', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini',
  'cfg', 'conf', 'properties', 'xml', 'rst', 'adoc', 'org', 'tex', 'diff', 'patch',
  // markup and styles, as source
  'html', 'htm', 'svg', 'css', 'scss', 'less', 'vue',
  // code
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'scala', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'swift', 'php', 'pl', 'lua', 'r', 'sql',
  'graphql', 'proto', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'tf', 'hcl', 'nix', 'gradle', 'cmake',
]);

/** Whether a file of this name can be read on the page, and how. By extension only, like the pictures. */
export function readableKind(name: string): ReadableKind | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (ext === undefined) return undefined;
  if (MARKDOWN.has(ext)) return 'markdown';
  if (TEXT.has(ext)) return 'text';
  return undefined;
}
