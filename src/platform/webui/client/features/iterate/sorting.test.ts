import { describe, expect, it } from 'vitest';
import { dropBefore, moved, step } from './sorting.js';

const list = (...ns: number[]) => ns.map((n) => ({ n }));
const order = (of: ReadonlyArray<{ n: number }>): number[] => of.map((e) => e.n);

describe('a row put elsewhere', () => {
  it.each([
    [{ item: 3, before: 1 }, [3, 1, 2]],
    [{ item: 1, before: 3 }, [2, 1, 3]],
    [{ item: 1, before: null }, [2, 3, 1]],
    [{ item: 2, before: 3 }, [1, 2, 3]],
  ])('goes right before the one named: %j', (move, want) => {
    expect(order(moved(list(1, 2, 3), move))).toEqual(want);
  });

  it.each([
    { item: 9, before: 1 },
    { item: 1, before: 9 },
    { item: 1, before: 1 },
  ])('stays when one of the two is not there: %j', (move) => {
    expect(order(moved(list(1, 2, 3), move))).toEqual([1, 2, 3]);
  });

  it('goes one place up or down, and nowhere from the ends', () => {
    const at = list(1, 2, 3);
    expect([step(at, 2, -1), step(at, 1, 1), step(at, 2, 1)]).toEqual([{ item: 2, before: 1 }, { item: 1, before: 3 }, { item: 2, before: null }]);
    expect([step(at, 1, -1), step(at, 3, 1), step(at, 9, 1)]).toEqual([undefined, undefined, undefined]);
  });

  it('is let go before the first row whose middle is below the pointer, itself left out', () => {
    const rows = [1, 2, 3].map((n, i) => ({ n, top: i * 40, height: 40 }));
    expect([10, 30, 70, 110, 500].map((y) => dropBefore(rows, 2, y))).toEqual([1, 3, 3, null, null]);
  });
});
