import { describe, expect, it } from 'vitest';
import { needsConfirm } from './confirm.js';

describe('needsConfirm', () => {
  it('returns false whenever delegation.confirm is false', () => {
    expect(needsConfirm(false, true)).toBe(false);
    expect(needsConfirm(false, false)).toBe(false);
  });

  it('preserves the 4.1.1 rule when delegation.confirm is true or first', () => {
    expect(needsConfirm(true, true)).toBe(true);
    expect(needsConfirm(true, false)).toBe(false);
    expect(needsConfirm('first', true)).toBe(true);
    expect(needsConfirm('first', false)).toBe(false);
  });
});
