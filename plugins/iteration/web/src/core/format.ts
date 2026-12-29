import type { UiBadgeTone, UiStatusTone } from 'fleetherd-webview-sdk';
import type { IterationStatus, IterationUsageSummary } from './types.js';

export function statusDotTone(status: IterationStatus): { status: UiStatusTone; pulsing: boolean } {
  switch (status) {
    case 'running':
      return { status: 'live', pulsing: true };
    case 'paused_scheduling':
    case 'paused_immediate':
      return { status: 'warn', pulsing: false };
    case 'completed':
      return { status: 'ok', pulsing: false };
    case 'terminated':
      return { status: 'err', pulsing: false };
    case 'draft':
    default:
      return { status: 'idle', pulsing: false };
  }
}

export function statusTagTone(status: IterationStatus): UiBadgeTone {
  switch (status) {
    case 'running':
      return 'accent';
    case 'paused_scheduling':
    case 'paused_immediate':
      return 'warn';
    case 'completed':
      return 'ok';
    case 'terminated':
      return 'err';
    case 'draft':
    default:
      return 'neutral';
  }
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 1 : 2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(count));
}

export function formatUsageBreakdown(
  usage: IterationUsageSummary,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const parts: string[] = [];
  if (usage.managerTokens > 0 || usage.managerDailyLimit > 0) {
    const val = usage.managerDailyLimit > 0
      ? `${formatTokens(usage.managerTokens)}/${formatTokens(usage.managerDailyLimit)}`
      : formatTokens(usage.managerTokens);
    parts.push(t('shell.usageManager', { value: val }));
  }
  if (usage.workerTokens > 0 || usage.workerDailyLimit > 0) {
    const val = usage.workerDailyLimit > 0
      ? `${formatTokens(usage.workerTokens)}/${formatTokens(usage.workerDailyLimit)}`
      : formatTokens(usage.workerTokens);
    parts.push(t('shell.usageWorker', { value: val }));
  }
  const reviewerTokens = usage.reviewerTokens ?? 0;
  if (reviewerTokens > 0) {
    parts.push(t('shell.usageReviewer', { value: formatTokens(reviewerTokens) }));
  }
  return parts.join(' · ');
}
