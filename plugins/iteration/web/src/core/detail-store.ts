import type { BoardResponse } from './board-state.js';
import type { PendingDecisionItem } from './d2c-state.js';
import { errorText } from './todo.js';
import type { DetailData, DetailStore, IterationSDK } from './types.js';

interface DecisionsResponse {
  readonly items: readonly PendingDecisionItem[];
}

/**
 * The board and the to-dos of one iteration, read together: the header and the task list draw from the
 * same answer. News is folded into one read; a read that fails keeps what was there and says so.
 */
export function createDetailStore(
  sdk: IterationSDK,
  iterationId: string,
  onCursor: (revision: number, latestSeq: number) => void,
): DetailStore & { dispose(): void; scheduleReload(): void } {
  let data: DetailData = { board: null, todos: [], loading: true, error: null };
  const listeners = new Set<() => void>();
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const emit = (): void => {
    for (const fn of listeners) fn();
  };

  const reload = async (): Promise<void> => {
    const mine = ++seq;
    try {
      const [board, todos] = await Promise.all([
        sdk.call('ui.iteration.board', { iterationId }) as Promise<BoardResponse>,
        sdk.call('ui.decisions.list', { iterationId }) as Promise<DecisionsResponse>,
      ]);
      if (disposed || mine !== seq) return;
      data = { board, todos: todos.items ?? [], loading: false, error: null };
      onCursor(board.revision, board.latestSeq);
    } catch (err) {
      if (disposed || mine !== seq) return;
      data = { ...data, loading: false, error: errorText(err) };
    }
    emit();
  };

  return {
    get: () => data,
    reload,
    scheduleReload() {
      if (disposed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void reload();
      }, 150);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      listeners.clear();
    },
  };
}
