/**
 * A topic opened in a browser window of its own: the same page at `?t=<id>&solo=1`, whose shell shows
 * the editor area and nothing else (`WorkbenchShellOptions.solo`).
 */
export const SOLO_PARAM = 'solo';

const WINDOW_WIDTH = 760;
const WINDOW_HEIGHT = 960;

export function isSoloWindow(search: string): boolean {
  return new URLSearchParams(search).get(SOLO_PARAM) === '1';
}

export function soloWindowUrl(href: string, topicId: string): string {
  const url = new URL(href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('t', topicId);
  url.searchParams.set(SOLO_PARAM, '1');
  return url.toString();
}

export function soloWindowName(topicId: string): string {
  return `fh-topic-${topicId}`;
}

/** The window's own title: the topic first, so a task bar or a tiling window manager names it. */
export function soloWindowTitle(topicTitle: string, pageTitle: string): string {
  const topic = topicTitle.trim();
  return topic ? `${topic} · ${pageTitle}` : pageTitle;
}

function showsTopic(href: string, topicId: string): boolean {
  try {
    const url = new URL(href);
    return isSoloWindow(url.search) && url.searchParams.get('t') === topicId;
  } catch {
    return false;
  }
}

/**
 * Opens the topic's window, or brings forward the one already open. Opening the name with no URL
 * finds an existing window without reloading it, even one a previous page opened; only a fresh
 * window (still at about:blank) or one since moved off the topic is sent to it. False when the
 * browser blocked the pop-up.
 */
export function openSoloWindow(win: Window, topicId: string): boolean {
  const avail = win.screen?.availHeight || WINDOW_HEIGHT;
  const features = `popup,width=${WINDOW_WIDTH},height=${Math.min(WINDOW_HEIGHT, Math.round(avail * 0.9))}`;
  const opened = win.open('', soloWindowName(topicId), features);
  if (!opened) return false;
  let current = '';
  try {
    current = opened.location.href;
  } catch {
    // Somewhere this origin cannot read: send it back to the topic.
  }
  if (!showsTopic(current, topicId)) opened.location.replace(soloWindowUrl(win.location.href, topicId));
  opened.focus();
  return true;
}
