import { addDisposableListener } from './dom.js';
import { type Disposable, toDisposable } from './lifecycle.js';

const MARK = 'fhOver';

/**
 * Going back puts away what lies over the page instead of leaving the page. `leave` does it, and says
 * `false` where it stays: the next time asks again. Put away in any other way, the entry goes with it.
 */
export function onBack(win: Window, leave: () => boolean): Disposable {
  const { history } = win;
  const state = (): Record<string, unknown> => (history.state && typeof history.state === 'object' ? (history.state as Record<string, unknown>) : {});
  const push = (): void => history.pushState({ ...state(), [MARK]: true }, '');
  push();
  const heard = addDisposableListener(win, 'popstate', () => {
    // Still marked: what was gone back from was on top of this one, or the entry of one that has just been put away.
    if (state()[MARK] !== true && !leave()) push();
  });
  return toDisposable(() => {
    heard.dispose();
    if (state()[MARK] === true) history.back();
  });
}
