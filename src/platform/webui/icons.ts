/**
 * The web UI's icons, drawn by hand as inline SVG in place of the emoji and symbol glyphs the page
 * used to show.
 *
 * Why not the glyphs: an emoji is drawn by whichever font the reader's system has, so the same
 * page looked different on every machine, colour emoji ignored the palette, and a symbol a font
 * lacks renders as an empty box (the reason the power button was already an SVG — see page.ts).
 * An SVG here is the same on every screen, takes `currentColor` like the text around it, and
 * sits on the text's baseline.
 *
 * Only the web UI. Every other platform gets the same text it always did — a chat message has no
 * way to carry an SVG — so the emoji stay in what the gateway writes, and the page or the web
 * renderer swaps the ones it knows at display time. One it does not know (a `tools.emojiMap` or
 * `inbound.reactions` an operator set to something else) is shown as the emoji it is.
 *
 * Every icon is 24×24, unfilled, stroked in `currentColor` at 2 with round ends, like the four
 * that were in the page before; `.ic` (page.ts) sizes it to 1em, so it takes the font size of
 * whatever it replaces. Paths are written out by hand — no icon set is vendored.
 */

const PATHS = {
  // Page chrome.
  menu: '<path d="M4 6.5h16M4 12h16M4 17.5h16"/>',
  // Shows or hides the right activity bar: a window with its right-hand strip marked off.
  sideBarRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16M17.5 8.5h1M17.5 12h1"/>',
  // The phone's topic header button that opens the project's tools menu: a 2x2 grid.
  tools:
    '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/>' +
    '<rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  gear:
    '<circle cx="12" cy="12" r="6.6"/><circle cx="12" cy="12" r="2.4"/>' +
    '<path stroke-width="2.6" stroke-linecap="butt" d="M18.6 12h3M16.67 16.67l2.12 2.12M12 18.6v3M7.33 16.67l-2.12 2.12M5.4 12h-3M7.33 7.33 5.21 5.21M12 5.4v-3M16.67 7.33l2.12-2.12"/>',
  star: '<path d="M12 3l2.53 6.12 6.6.51-5.04 4.3 1.55 6.44L12 16.9l-5.64 3.47 1.55-6.44-5.04-4.3 6.6-.51z"/>',
  chevronRight: '<path d="m9 5.5 6.5 6.5L9 18.5"/>',
  chevronLeft: '<path d="M15 5.5 8.5 12l6.5 6.5"/>',
  chevronDown: '<path d="m5.5 9 6.5 6.5L18.5 9"/>',
  check: '<path d="m4.5 12.5 5 5L19.5 7"/>',
  // A plan step not started, and the one in progress (the status area's plan card).
  circle: '<circle cx="12" cy="12" r="7.5"/>',
  circleDot: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
  cross: '<path d="M6 6l12 12M18 6 6 18"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/>',
  // The chat header's way into the repository a topic works in: a branch with two ends.
  git: '<circle cx="6.5" cy="6" r="2.5"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="8" r="2.5"/><path d="M6.5 8.5v7M17.5 10.5c0 3.5-3.5 4.5-8 4.5"/>',
  // Marks in a menu's buttons (core: ● the current choice, ☑ / ☐ a toggle, ⌂ a workdir root).
  dot: '<circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/>',
  boxOn: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12.3 2.8 2.8L16.2 9"/>',
  boxOff: '<rect x="4" y="4" width="16" height="16" rx="3"/>',
  home: '<path d="M3.5 11.5 12 4l8.5 7.5"/><path d="M6.5 9.5V20h11V9.5"/>',
  // Lifecycle reactions (inbound.reactions: received, done, error).
  eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  done: '<circle cx="12" cy="12" r="9.5"/><path d="m7.5 12.3 3 3 6-6.3"/>',
  failed: '<circle cx="12" cy="12" r="9.5"/><path d="m8.5 8.5 7 7M15.5 8.5l-7 7"/>',
  // Tool bubbles (tools.emojiMap and defaultEmoji), and the sub-agent's ↳.
  book: '<path d="M12 6.5C10 5 7 4.6 3 5v13c4-.4 7 0 9 1.5 2-1.5 5-1.9 9-1.5V5c-4-.4-7 0-9 1.5zM12 6.5v13"/>',
  pencil: '<path d="M15.5 4.5l4 4L8.5 19.5 4 20l.5-4.5zM13.5 6.5l4 4"/>',
  note:
    '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/>' +
    '<path d="M14 3v5h5M8.5 12.5h7M8.5 16.5h5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  // The sidebar's two tabs, where a narrow sidebar has no room for their words: the topics this
  // page has (a speech bubble), and the conversation library (a clock with an arrow running back
  // round it).
  chat: '<path d="M5 4.5h14A1.5 1.5 0 0 1 20.5 6v9a1.5 1.5 0 0 1-1.5 1.5h-8.5L6 20v-3.5H5A1.5 1.5 0 0 1 3.5 15V6A1.5 1.5 0 0 1 5 4.5z"/>',
  // The sessions scheduled runs opened: one speech bubble in front of another.
  chats:
    '<path d="M4.5 3.5H14A1.5 1.5 0 0 1 15.5 5v6a1.5 1.5 0 0 1-1.5 1.5H8.5L5 15.5v-3h-.5A1.5 1.5 0 0 1 3 11V5a1.5 1.5 0 0 1 1.5-1.5z"/>' +
    '<path d="M15.5 8h4A1.5 1.5 0 0 1 21 9.5V16a1.5 1.5 0 0 1-1.5 1.5H19V21l-4-3.5h-4.5A1.5 1.5 0 0 1 9 16v-3.5"/>',
  history:
    '<path d="M3.5 12a8.5 8.5 0 1 0 8.5-8.5 9.2 9.2 0 0 0-6.36 2.59L3.5 8"/>' +
    '<path d="M3.5 3.5V8h4.5"/><path d="M12 7.5V12l3 1.8"/>',
  // The filter bar's own row, and the row actions the lists put beside it.
  filter: '<path d="M3.5 5h17l-6.5 7.5V19l-4 1.5v-8z"/>',
  // The pinned state rows in the two filter bars: a question waiting for an answer, work in
  // flight, a quiet agent, and a task's schedule. Paused and ended borrow pause and stop.
  bell: '<path d="M6 9a6 6 0 0 1 12 0c0 3.6 1.2 5.2 2.2 6.3H3.8C4.8 14.2 6 12.6 6 9z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  play: '<path d="M8 5.5v13l10-6.5z"/>',
  pause: '<path d="M9 5.5v13M15 5.5v13"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.2 2"/>',
  sort: '<path d="M8 20V4M4.5 7.5 8 4l3.5 3.5M16 4v16M12.5 16.5 16 20l3.5-3.5"/>',
  arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  // Old value → new value on a scheduled task's card (web-markdown.ts renderWebScheduleCard).
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  more: '<circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  power: '<path d="M12 3v8M6.3 6.8a8 8 0 1 0 11.4 0"/>',
  copy:
    '<rect x="9" y="9" width="11" height="11" rx="2"/>' +
    '<path d="M5 15h-.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/>',
  refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.49-6.01"/><path d="M20.5 3.5V9H15"/>',
  // A code block's line-wrap switch: a line running on, turning back under itself.
  wrap: '<path d="M4 6h16M4 12h13a3 3 0 0 1 0 6h-4M4 18h5"/><path d="m15 15.5-2.5 2.5 2.5 2.5"/>',
  trash: '<path d="M4 6.5h16M9.5 6.5v-2a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M6 6.5l.9 12.6a1.5 1.5 0 0 0 1.5 1.4h7.2a1.5 1.5 0 0 0 1.5-1.4L18 6.5M10 10.5v6M14 10.5v6"/>',
  undo: '<path d="M9 6 4 11l5 5"/><path d="M4 11h10.5a5 5 0 0 1 0 10H11"/>',
  // Rewind a conversation to before a message: a counter-clockwise circular arrow.
  rewind: '<path d="M3.5 12a8.5 8.5 0 1 0 2.49-6.01"/><path d="M3.5 3.5V9H9"/>',
  bolt: '<path d="M13 2 4.5 13H12l-1 9 8.5-11H12l1-9z"/>',
  tag: '<path d="M3.5 4.5v7.3l9 9a1.5 1.5 0 0 0 2.1 0l6.2-6.2a1.5 1.5 0 0 0 0-2.1l-9-9H4.5a1 1 0 0 0-1 1z"/><circle cx="8" cy="8" r="1.6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  searchWeb:
    '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5M4 10.5h13"/>' +
    '<path d="M10.5 4c1.7 1.8 2.5 4 2.5 6.5S12.2 15.2 10.5 17c-1.7-1.8-2.5-4-2.5-6.5S8.8 5.8 10.5 4z"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  folderPlus:
    '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>' +
    '<path d="M12 11v5M9.5 13.5h5"/>',
  // To this device, and from it.
  download: '<path d="M12 4v11M7 10.5l5 5 5-5M4.5 19.5h15"/>',
  upload: '<path d="M12 15.5v-11M7 9l5-5 5 5M4.5 19.5h15"/>',
  // The file window's `..` row: a folder with an arrow out of its top.
  folderUp:
    '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>' +
    '<path d="M12 17v-5.5M9.5 14l2.5-2.5 2.5 2.5"/>',
  // The file window keeps its place instead of following the topic: a push pin.
  pin: '<path d="M9 3.5h6M10 3.5V9l-3.5 4h11L14 9V3.5M12 13v7.5"/>',
  // A machine the file window can show: two rack units.
  server:
    '<rect x="3.5" y="4" width="17" height="7" rx="1.5"/><rect x="3.5" y="13" width="17" height="7" rx="1.5"/>' +
    '<path d="M7 7.5h.01M7 16.5h.01"/>',
  // The file window's places: a map marker.
  mapPin: '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  // An agent's question card (transcript markup.ts askCard).
  question:
    '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.6"/><circle cx="12" cy="16.9" r="1" fill="currentColor" stroke="none"/>',
  // The status line's permission switch, in place of the word "Permissions".
  shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6z"/>',
  // The status line's reasoning-effort switch, in place of the word "Effort": a dial and its needle.
  gauge: '<path d="M4.6 17.3a8.5 8.5 0 1 1 14.8 0"/><path d="m12 13 3.5-4"/><circle cx="12" cy="13" r="1.3" fill="currentColor" stroke="none"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/>' +
    '<path d="M12 3c2.4 2.5 3.6 5.5 3.6 9s-1.2 6.5-3.6 9c-2.4-2.5-3.6-5.5-3.6-9S9.6 5.5 12 3z"/>',
  subagent: '<path d="M6 4v8a3 3 0 0 0 3 3h10.5"/><path d="m15.5 11 4 4-4 4"/>',
  // The new topic's agent card: a robot's head.
  bot: '<rect x="4.5" y="8" width="15" height="11.5" rx="3"/><path d="M12 8V4.5M9.5 13.5v1M14.5 13.5v1M2.5 12.5v3M21.5 12.5v3"/>',
  // Background work still going with no turn (a monitor, a topic's `monitoring` dot): a pulse.
  activity: '<path d="M2.5 12h4l2.5-7 5 14 2.5-7h5"/>',
  // A background workflow: two steps and the line between them.
  workflow:
    '<rect x="3" y="3.5" width="7.5" height="6" rx="1.5"/><rect x="13.5" y="14.5" width="7.5" height="6" rx="1.5"/>' +
    '<path d="M6.75 9.5v2.5a3 3 0 0 0 3 3h3.75"/>',
  // A topic forked from another (`/fork`): one line from the source, splitting in two.
  fork:
    '<circle cx="6" cy="5" r="2.2"/><circle cx="18" cy="5" r="2.2"/><circle cx="12" cy="19" r="2.2"/>' +
    '<path d="M6 7.2V9a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.2M12 12v4.8"/>',
  // A turn's changes (the entry under a reply): two panes, one gaining lines and one losing them.
  diff:
    '<rect x="3" y="4" width="8" height="16" rx="1.5"/><rect x="13" y="4" width="8" height="16" rx="1.5"/>' +
    '<path d="M7 10v4M5 12h4M15 12h4"/>',
  // A machine the gateway cannot reach: a signal's arcs, struck through.
  offline:
    '<path d="M2.5 8.8a14 14 0 0 1 19 0M5.6 12.3a9.5 9.5 0 0 1 12.8 0M8.8 15.7a5 5 0 0 1 6.4 0"/>' +
    '<circle cx="12" cy="19.2" r="1.3" fill="currentColor" stroke="none"/><path d="M4 3.5 20 20.5"/>',
  // The goal the agent is pursuing (the banner over the status strip): a target.
  goal: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  // An iteration (jobs picked, done and checked over and over): a loop without an end.
  iterate:
    '<path d="M12 12c-2-2.7-3.4-4-5.3-4a4 4 0 0 0 0 8c1.9 0 3.3-1.3 5.3-4s3.4-4 5.3-4a4 4 0 0 1 0 8c-1.9 0-3.3-1.3-5.3-4z"/>',
  // A recording a check left as proof.
  video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z" fill="currentColor"/>',
  bulb:
    '<path d="M9 17.5h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.4 1.1 2.2v1.5h5V16c0-.8.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>',
  expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
  // A topic opened in a window of its own: a window with an arrow leaving its corner.
  popOut: '<path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  send: '<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>',
  // Gateway plugins: an electrical plug.
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
  // Browser window (R01-1): a frame with its top bar and window dots.
  browser:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>' +
    '<circle cx="6.5" cy="6.5" r=".75" fill="currentColor" stroke="none"/>' +
    '<circle cx="9.5" cy="6.5" r=".75" fill="currentColor" stroke="none"/>',
  // Human takeover of a plugin-managed topic: an open raised hand.
  hand:
    '<path d="M18 11V6a1.5 1.5 0 0 0-3 0v4M15 10V4.5a1.5 1.5 0 0 0-3 0V10M12 10V5.5a1.5 1.5 0 0 0-3 0V12"/>' +
    '<path d="M9 12v-1.5a1.5 1.5 0 0 0-3 0V15a6 6 0 0 0 6 6h1.5a5.5 5.5 0 0 0 5.5-5.5V11a1.5 1.5 0 0 0-3 0"/>',
  // Plugin-wide pause/resume on a managed primary topic: pause/play inside a ring.
  pauseAll: '<circle cx="12" cy="12" r="9"/><path d="M9.5 8.5v7M14.5 8.5v7"/>',
  resumeAll: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5z"/>',
} as const;

export type IconName = keyof typeof PATHS;
export const ICON_NAMES: readonly IconName[] = Object.keys(PATHS) as readonly IconName[];

const KNOWN_ICON_NAMES: ReadonlySet<string> = new Set(Object.keys(PATHS));

export function isKnownIconName(name: string): name is IconName {
  return KNOWN_ICON_NAMES.has(name);
}

/** One icon's markup. `ic-<name>` names it for CSS and for tests; `extra` adds classes. */
export function icon(name: IconName, extra?: string): string {
  return (
    `<svg class="ic ic-${name}${extra ? ` ${extra}` : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`
  );
}

/** U+FE0F asks for the emoji presentation; it names the same symbol, so it is not part of the key. */
const bare = (glyph: string): string => glyph.replace(/️/g, '');

/**
 * The tool-bubble glyphs that have an icon: config/schema.ts's default `tools.emojiMap` and
 * `defaultEmoji` (a test fails if they drift apart), `↳` before a sub-agent's tool, and the ✓ / ✗
 * a finished tool ends with (core/tool-renderer.ts).
 */
const TOOL_GLYPHS: Readonly<Record<string, IconName>> = {
  '📖': 'book',
  '✏': 'pencil',
  '📝': 'note',
  '💻': 'terminal',
  '🔍': 'search',
  '🔎': 'searchWeb',
  '🗂': 'folder',
  '🌐': 'globe',
  '⚙': 'gear',
  '↳': 'subagent',
  // The agent's thinking, folded into the bubble (web-markdown.ts takeThought).
  '💭': 'bulb',
  '✓': 'check',
  '✗': 'cross',
};

/** A tool line's glyph as an icon, or undefined to leave it as the text it is. */
export function toolGlyph(glyph: string): string | undefined {
  const name = TOOL_GLYPHS[bare(glyph)];
  return name ? icon(name) : undefined;
}

/**
 * What the page's client script uses, as a JavaScript object literal: every icon by name, the menu
 * marks and lifecycle reactions it swaps, keyed by the glyph core and config write.
 *
 * Filled into the script's `__FH_ICONS__` marker by the asset build (`scripts/webui-client.mjs`).
 * A `<` is written as the escape `\u003c`, from when the script was inline and JSON alone would have
 * let a `</script>` in a string end the element; harmless in a file, and it keeps the literal safe
 * to inline again (the test harness does). None of the paths has one either.
 */
export function clientIcons(): string {
  const all = Object.fromEntries((Object.keys(PATHS) as IconName[]).map((n) => [n, icon(n)]));
  const marks: Record<string, string> = { '●': icon('dot'), '☑': icon('boxOn'), '☐': icon('boxOff'), '⌂': icon('home') };
  // Done and failed keep the green and red the emoji had; "seen" is not news, so it stays dim.
  const reactions: Record<string, string> = {
    '👀': icon('eye'),
    '✅': icon('done', 'tone-ok'),
    '❌': icon('failed', 'tone-err'),
  };
  return JSON.stringify({ icon: all, mark: marks, reaction: reactions }).replace(/</g, '\\u003c');
}
