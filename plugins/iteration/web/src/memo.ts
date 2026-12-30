import type { Board, Summary } from './api.js';

/**
 * What the page last showed, for the life of the page: a view opened again draws this at once and then reads
 * again. It is in memory only, so it never outlives the signed-in page that read it.
 */
export const memo = {
  list: undefined as Summary[] | undefined,
  boards: new Map<string, Board>(),
};
