import type { WebMessage } from './protocol.js';
import { countsAsNews } from './unread.js';

const HEX_RUN = /[0-9a-f]{32}/;
const HEX_TOKEN_RE = /[0-9a-f]{32}/g;
const SEQ_ID_RE = /^w(\d+)$/;

/** Minimal shape a summary reads from a message record (`Stored` or `Kept`). */
export interface SummarizableMessage {
  readonly msg: Pick<WebMessage, 'id' | 'own' | 'html' | 'kind' | 'quiet' | 'file'>;
  readonly text: string;
}

/**
 * Compact per-topic summary of a room's message ring, maintained on every mutation so global
 * queries never have to scan full transcripts.
 */
export interface TranscriptSummary {
  count: number;
  newsCount: number;
  ownCount: number;
  maxSeqId: number;
  fileTokens: Map<string, number>;
  quietFileTokens: Map<string, number>;
  ownTokens: Map<string, number>;
}

export function emptySummary(): TranscriptSummary {
  return {
    count: 0,
    newsCount: 0,
    ownCount: 0,
    maxSeqId: 0,
    fileTokens: new Map(),
    quietFileTokens: new Map(),
    ownTokens: new Map(),
  };
}

export function msgSeqId(id: string): number {
  const m = SEQ_ID_RE.exec(id);
  return m ? Number(m[1]) : 0;
}

function incToken(map: Map<string, number>, token: string): void {
  map.set(token, (map.get(token) ?? 0) + 1);
}

function decToken(map: Map<string, number>, token: string): void {
  const next = (map.get(token) ?? 0) - 1;
  if (next <= 0) map.delete(token);
  else map.set(token, next);
}

function extractOwnTokens(msg: SummarizableMessage['msg'], text: string): Set<string> {
  const out = new Set<string>();
  if (!msg.own) return out;
  for (const src of [msg.html, text]) {
    if (!HEX_RUN.test(src)) continue;
    for (const m of src.matchAll(HEX_TOKEN_RE)) out.add(m[0]);
  }
  return out;
}

export function addToSummary(summary: TranscriptSummary, rec: SummarizableMessage): void {
  summary.count += 1;
  if (countsAsNews(rec.msg)) summary.newsCount += 1;
  if (rec.msg.own) summary.ownCount += 1;
  const seq = msgSeqId(rec.msg.id);
  if (seq > summary.maxSeqId) summary.maxSeqId = seq;
  const fileUrl = rec.msg.file?.url;
  if (fileUrl?.startsWith('f/')) {
    const token = fileUrl.slice(2);
    incToken(summary.fileTokens, token);
    if (rec.msg.quiet) incToken(summary.quietFileTokens, token);
  }
  if (rec.msg.own) {
    for (const token of extractOwnTokens(rec.msg, rec.text)) incToken(summary.ownTokens, token);
  }
}

/**
 * Remove one message from `summary`. Returns `true` when the removed message held `maxSeqId` and
 * the caller should call `recomputeMaxSeqId` over the remaining ring.
 */
export function removeFromSummary(summary: TranscriptSummary, rec: SummarizableMessage): boolean {
  summary.count = Math.max(0, summary.count - 1);
  if (countsAsNews(rec.msg)) summary.newsCount = Math.max(0, summary.newsCount - 1);
  if (rec.msg.own) summary.ownCount = Math.max(0, summary.ownCount - 1);
  const fileUrl = rec.msg.file?.url;
  if (fileUrl?.startsWith('f/')) {
    const token = fileUrl.slice(2);
    decToken(summary.fileTokens, token);
    if (rec.msg.quiet) decToken(summary.quietFileTokens, token);
  }
  if (rec.msg.own) {
    for (const token of extractOwnTokens(rec.msg, rec.text)) decToken(summary.ownTokens, token);
  }
  return summary.maxSeqId > 0 && msgSeqId(rec.msg.id) === summary.maxSeqId;
}

export function recomputeMaxSeqId(summary: TranscriptSummary, records: Iterable<SummarizableMessage>): void {
  let top = 0;
  for (const r of records) {
    const n = msgSeqId(r.msg.id);
    if (n > top) top = n;
  }
  summary.maxSeqId = top;
}

export function summarizeMessages(records: Iterable<SummarizableMessage>): TranscriptSummary {
  const summary = emptySummary();
  for (const r of records) addToSummary(summary, r);
  return summary;
}

export function summaryShowsToken(summary: TranscriptSummary | undefined, token: string): boolean {
  return summary !== undefined && (summary.fileTokens.has(token) || summary.ownTokens.has(token));
}
