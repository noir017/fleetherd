import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { CompactionPoints } from './compaction-points.js';

const makeTempDir = useTempDirs();
const fileIn = (dir: string): string => path.join(dir, 'state', 'compaction-points.json');

describe('CompactionPoints', () => {
  it('keeps the last point per agent and model, across a restart', () => {
    const file = fileIn(makeTempDir());
    const points = new CompactionPoints(file);
    expect(points.at('cc', 'opus')).toBeUndefined();
    points.record('cc', 'opus', 363_833);
    points.record('cc', 'opus', 369_089);
    points.record('cc', undefined, 100_000);
    const again = new CompactionPoints(file);
    expect(again.at('cc', 'opus')).toBe(369_089);
    expect(again.at('cc', undefined)).toBe(100_000);
    expect(again.at('cc', 'haiku')).toBeUndefined();
    expect(again.at('other', 'opus')).toBeUndefined();
  });

  it('forgets a point a context has clearly passed, not one it is a little over', () => {
    const file = fileIn(makeTempDir());
    const points = new CompactionPoints(file);
    points.record('cc', 'opus', 360_000);
    points.seen('cc', 'opus', 372_489);
    expect(points.at('cc', 'opus')).toBe(360_000);
    points.seen('cc', 'opus', 400_000);
    expect(points.at('cc', 'opus')).toBeUndefined();
    expect(new CompactionPoints(file).at('cc', 'opus')).toBeUndefined();
  });

  it('starts empty on a file it cannot use, and takes only numbers from one it can', () => {
    const file = fileIn(makeTempDir());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    expect(new CompactionPoints(file).at('cc', 'opus')).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ cc: { opus: '5', haiku: 7000, x: -1 }, bad: 3, none: null }));
    const points = new CompactionPoints(file);
    expect([points.at('cc', 'opus'), points.at('cc', 'haiku'), points.at('cc', 'x')]).toEqual([undefined, 7000, undefined]);
  });
});
