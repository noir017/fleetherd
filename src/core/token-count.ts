import type { TokenCount } from '../types.js';

export function addTokens(a: TokenCount | undefined, b: TokenCount): TokenCount {
  if (!a) return b;
  return {
    total: a.total + b.total,
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  };
}
