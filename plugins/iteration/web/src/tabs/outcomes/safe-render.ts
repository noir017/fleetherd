export interface SafeInlineSpan {
  readonly kind: 'text' | 'code' | 'strong' | 'link';
  readonly text: string;
  readonly href?: string;
}

export type SafeMarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly spans: readonly SafeInlineSpan[] }
  | { readonly kind: 'paragraph'; readonly spans: readonly SafeInlineSpan[] }
  | { readonly kind: 'code'; readonly lang: string; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly (readonly SafeInlineSpan[])[] }
  | { readonly kind: 'quote'; readonly spans: readonly SafeInlineSpan[] }
  | {
      readonly kind: 'table';
      readonly headers: readonly (readonly SafeInlineSpan[])[];
      readonly rows: readonly (readonly (readonly SafeInlineSpan[])[])[];
    };

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx';
  readonly text: string;
}

/** Strict allowlist for external links: only http:// and https:// are permitted. */
export function isSafeHttpUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number | undefined | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function shortHash(sha: string | undefined | null): string {
  if (!sha) return '';
  const clean = sha.trim();
  return clean.length > 10 ? clean.slice(0, 10) : clean;
}

/**
 * Parses untrusted Markdown into pure data spans/blocks.
 * Raw HTML tags (including <script>, <img>, <iframe>) remain literal text and are never interpreted.
 */
export function parseInlineMarkdown(line: string): SafeInlineSpan[] {
  const spans: SafeInlineSpan[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ kind: 'text', text: line.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      spans.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      spans.push({ kind: 'strong', text: token.slice(2, -2) });
    } else if (token.startsWith('[')) {
      const mid = token.indexOf('](');
      const label = token.slice(1, mid);
      const href = token.slice(mid + 2, -1).trim();
      if (isSafeHttpUrl(href)) {
        spans.push({ kind: 'link', text: label, href });
      } else {
        spans.push({ kind: 'text', text: `${label} (${href})` });
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < line.length) {
    spans.push({ kind: 'text', text: line.slice(lastIndex) });
  }
  if (spans.length === 0) {
    spans.push({ kind: 'text', text: '' });
  }
  return spans;
}

function splitTableRow(raw: string): string[] {
  let line = raw.trim();
  if (line.startsWith('|')) line = line.slice(1);
  if (line.endsWith('|')) line = line.slice(0, -1);
  return line.split('|').map((c) => c.trim());
}

function isTableSeparator(raw: string): boolean {
  const cells = splitTableRow(raw);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function startsTableAt(lines: readonly string[], idx: number): boolean {
  const header = (lines[idx] ?? '').trim();
  const sep = (lines[idx + 1] ?? '').trim();
  if (!header.includes('|') || !sep.includes('-')) return false;
  const headerCells = splitTableRow(header);
  return headerCells.length >= 2 && isTableSeparator(sep);
}

export function parseMarkdownBlocks(source: string): SafeMarkdownBlock[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: SafeMarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, (headingMatch[1] ?? '#').length)) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level, spans: parseInlineMarkdown(headingMatch[2] ?? '') });
      i++;
      continue;
    }

    if (trimmed.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('> ')) {
        quoteLines.push((lines[i] ?? '').trim().slice(2));
        i++;
      }
      blocks.push({ kind: 'quote', spans: parseInlineMarkdown(quoteLines.join(' ')) });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const items: SafeInlineSpan[][] = [];
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        const m = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(cur);
        if (!m) break;
        items.push(parseInlineMarkdown(m[1] ?? ''));
        i++;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    if (startsTableAt(lines, i)) {
      const headerCells = splitTableRow(lines[i] ?? '');
      const colCount = headerCells.length;
      const headers = headerCells.map((c) => parseInlineMarkdown(c));
      i += 2;
      const rows: SafeInlineSpan[][][] = [];
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        if (!cur || !cur.includes('|')) break;
        const rawCells = splitTableRow(cur);
        const normalized: SafeInlineSpan[][] = [];
        for (let c = 0; c < colCount; c++) {
          normalized.push(parseInlineMarkdown(rawCells[c] ?? ''));
        }
        rows.push(normalized);
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? '').trim();
      if (
        !cur ||
        cur.startsWith('```') ||
        /^#{1,4}\s+/.test(cur) ||
        cur.startsWith('> ') ||
        /^(?:[-*+]|\d+\.)\s+/.test(cur) ||
        startsTableAt(lines, i)
      ) {
        break;
      }
      paraLines.push(lines[i] ?? '');
      i++;
    }
    blocks.push({ kind: 'paragraph', spans: parseInlineMarkdown(paraLines.join('\n')) });
  }

  return blocks;
}

export function parseDiffLines(diff: string): DiffLine[] {
  if (!diff) return [];
  return diff.replace(/\r\n/g, '\n').split('\n').map((line) => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('@@')) return { kind: 'hunk', text: line };
    if (line.startsWith('+')) return { kind: 'add', text: line };
    if (line.startsWith('-')) return { kind: 'del', text: line };
    return { kind: 'ctx', text: line };
  });
}

export function base64ToBlobUrl(b64: string, mimeType: string): string | null {
  try {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      arr[i] = bin.charCodeAt(i);
    }
    const safeMime = /^image\/(png|jpeg|gif|webp|bmp)$/.test(mimeType) ? mimeType : 'application/octet-stream';
    const blob = new Blob([arr], { type: safeMime });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}
