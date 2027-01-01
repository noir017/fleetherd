/**
 * The page: one HTML shell, linking the script and stylesheet the asset build made.
 *
 * ── Why this is a TypeScript string and not an .html file ────────────────────
 * `npm run build` compiles this with tsc, and `package.json`'s `files` ships only `dist` and the
 * skills. A `.html` under `src/` is silently ignored by tsc: it would not reach `dist/`, would not
 * reach the npm tarball, and the daemon would 500 in production while working perfectly from
 * `tsx src/cli.ts` in development. Shipping it as a module makes dev and prod the same code
 * path. The markup is `page-body.ts`, for the same reason.
 *
 * ── Where the script and the stylesheet went ─────────────────────────────────
 * Until Phase 1 Step 1A (docs/refactor-plan.md) both were inline here. They now live in
 * `client/` — `main.ts` (wiring typed modules) and `styles/main.css` — and are bundled by
 * `scripts/build-webui-assets.mjs` into `dist/webui-assets/` with content-hashed names, which this
 * page links by the names `assets.ts` read from the build's manifest. With no inline script left,
 * the CSP's `script-src` is `'self'` alone (server.ts PAGE_HEADERS).
 *
 * What the server decides per deployment — terminal, files, instructions, which gate, the code
 * view's bundle, the page's build — used to be spliced into the script's text. It is now a JSON
 * document in `<script type="application/json" id="boot-config">`, which no browser executes and
 * so no CSP has to allow, read once by the script.
 *
 * Business decisions still live on the server side of the wire where possible. Every decision
 * that belongs on the daemon stays in TypeScript there:
 * does: markdown becomes HTML in `web-markdown.ts`, the message shape is fixed in `protocol.ts`,
 * button ids are formed in `core/button-id.ts`. If a change there needs a new *decision*, that
 * decision belongs on this side of the wire.
 *
 * `title` comes from config and is interpolated into `<title>`. It is escaped, because otherwise
 * a `title:` in config.yaml is stored XSS on the operator's own page.
 *
 * ── The look ─────────────────────────────────────────────────────────────────
 * Dark, and only dark — no toggle, no light palette, no `prefers-color-scheme`. One palette
 * is the smallest thing that satisfies "dark by default", and a theme switch is exactly the
 * kind of feature that makes a page memorable. Nothing is loaded from anywhere else: no fonts,
 * no CDN, no favicon request. Every byte the page uses is one this daemon serves.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

import { escapeHtml } from '../web-markdown.js';
import { PAGE_BODY } from './page-body.js';
import type { BootPluginEntry } from './plugins/manifest.js';

export type { BootPluginEntry } from './plugins/manifest.js';

function readPackageVersion(): string | undefined {
  try {
    const pkg = createRequire(import.meta.url)('../../../package.json') as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

export const PACKAGE_VERSION = readPackageVersion();

/**
 * What the page links, each relative to the page (`assets/<file>`) or null when this daemon has no
 * built assets. One value because they are one decision, made by the same build: the names carry
 * content hashes, and a page that guessed a fixed name would cache a stale bundle under the new
 * page's ETag. Relative, like every other URL on the page, so a sub-path mount resolves them under
 * its prefix.
 */
export interface PageAssets {
  /** The page's own script. Without it the page says it was not built, instead of the gate. */
  app: string | null;
  /** The synchronous theme boot script linked in <head> before first paint. */
  boot?: string | null;
  /** The page's stylesheet. */
  style: string | null;
  /** The code view's entry module, imported on demand by the script's `codeView()`. */
  codeview: string | null;
  /** On-demand workbench extras ESM chunk (secondary plugins + command palette). */
  extras?: string | null;
}

/** A daemon whose assets were never built (a source checkout without `npm run build:assets`). */
export const NO_ASSETS: PageAssets = { app: null, boot: null, style: null, codeview: null };

/**
 * Fill in the configured title, whether the terminal pane exists, and whether a session can be
 * ended from it.
 *
 * All three are baked into the document rather than announced over the event stream because
 * they are properties of the daemon, not of a conversation: none can change while the page is
 * open, and a control that appears one sync later is a control that flickers into existence.
 */
export function renderPage(
  title: string,
  terminal: boolean,
  password = true,
  terminalEnd = false,
  assets: PageAssets = NO_ASSETS,
  files = false,
  instructions = false,
  instance = 'web',
  plugins: readonly BootPluginEntry[] = [],
  version: string | undefined = PACKAGE_VERSION
): string {
  return servePage(title, terminal, password, terminalEnd, assets, files, instructions, instance, plugins, version).html;
}

/**
 * The page, and the build it carries: a hash of everything it was rendered from.
 *
 * The same hash is the page's ETag (`server.ts` servedPage) and `BUILD` inside its script, which
 * is how a page left open through a restart can tell whether the daemon it reconnected to would
 * serve it a different page (`checkBuild`): the server's answer to a HEAD names its ETag, and the
 * page compares it with its own. Hashed with the placeholder in place, so the stamp is not part of
 * what it stamps. The script and stylesheet are in it by name, and their names are content hashes,
 * so a change to either is still a new build.
 */
export function servePage(
  title: string,
  terminal: boolean,
  password = true,
  terminalEnd = false,
  assets: PageAssets = NO_ASSETS,
  files = false,
  /** Whether the settings page offers the instruction editor (`platforms.<id>.instructions`). */
  instructions = false,
  /** This web UI's platform instance id (`platforms.<id>`), used to format `<id>:main/<topic>` refs. */
  instance = 'web',
  /** Loaded frontend plugins exposed to the client loader (empty by default). */
  plugins: readonly BootPluginEntry[] = [],
  /** Package version from package.json, shown in the workbench status bar. */
  version: string | undefined = PACKAGE_VERSION,
  /** Whether the daemon has a conversation library: what a deleted topic's link opens instead. */
  history = false,
  /** Whether the page records how it is used (`platforms.<id>.usage`). */
  usage?: boolean
): { html: string; build: string } {
  const boot = bootConfig({
    terminal,
    terminalEnd,
    files,
    instructions,
    history,
    usage: usage === true,
    password,
    codeview: assets.codeview,
    ...(assets.extras !== undefined ? { extras: assets.extras } : {}),
    instance,
    build: '__BUILD__',
    ...(version ? { version } : {}),
    plugins,
  });
  const html = page({
    title: escapeHtml(title),
    bootScript: assets.boot == null ? '' : `<script src="${escapeHtml(assets.boot)}"></script>`,
    style: assets.style === null ? '' : `<link rel="stylesheet" href="${escapeHtml(assets.style)}">`,
    gate:
      (assets.app === null ? UNBUILT : '') +
      (password ? passwordGate(escapeHtml(title)) : ssoGate(escapeHtml(title))) +
      (assets.app === null ? '' : BOOT_STATUS),
    boot,
    app: assets.app === null ? '' : `<script src="${escapeHtml(assets.app)}"></script>`,
  });
  const build = createHash('sha256').update(html).digest('base64url').slice(0, 27);
  // Global, as it always was: a title that happens to contain the placeholder is stamped too,
  // rather than taking the stamp the boot config needs.
  return { html: html.replace(/__BUILD__/g, build), build };
}

/**
 * The boot config as the text of a `<script type="application/json">`. The HTML parser ends that
 * element at the first `</script` whatever the JSON quoting says, so `<` is written as its JSON
 * escape `\u003c`, as `clientIcons()` does — `JSON.parse` reads it back as the same character.
 * Nothing in it is free text today (flags, the build, an `ASSET_FILE`-checked name); this keeps
 * that from mattering.
 */
function bootConfig(config: Record<string, unknown>): string {
  return JSON.stringify(config).replace(/</g, '\\u003c');
}

/**
 * The two doors, and only ever one of them in the delivered page.
 *
 * Both are `#gate` wrapping `#login`, so every style rule and every reference in the script
 * is blind to which one it got — the only code that has to know is the submit handler.
 * Rendering both and hiding one in script was the other option, and it flashes a password box
 * at someone who has no password on every load.
 *
 * The SSO one has no field on purpose. When the proxy in front is the only way in there is no
 * secret that works, so a box asking for one turns "your session with the identity provider
 * expired" into "wrong token" — the two states a locked-out operator most needs to tell apart.
 * Reloading is what re-triggers the provider's sign-in, so that is the button.
 */
function passwordGate(escapedTitle: string): string {
  return `<form id="gate" class="fh-login-gate" autocomplete="off" hidden><div id="login" class="fh-login-card" hidden>
<div class="fh-login-logo" aria-hidden="true">f</div>
<h1 class="fh-login-title">${escapedTitle}</h1>
<p class="fh-login-sub" data-i18n="gate.subtitle">Enter login secret</p>
<input id="secret" class="fh-login-input" type="password" placeholder="Token" data-i18n-placeholder="gate.tokenPlaceholder" autocomplete="current-password">
<p id="err" class="fh-login-err" role="alert"></p>
<button type="submit" class="fh-login-submit" data-i18n="gate.enter">Enter</button>
<p class="fh-login-note" data-i18n="gate.note">The secret is configured in the gateway config</p>
</div></form>`;
}

function ssoGate(escapedTitle: string): string {
  return `<form id="gate" class="fh-login-gate" autocomplete="off" hidden><div id="login" class="fh-login-card" hidden>
<div class="fh-login-logo" aria-hidden="true">f</div>
<h1 class="fh-login-title">${escapedTitle}</h1>
<p id="err" class="fh-login-err" role="alert" data-i18n="gate.ssoExpired">Not signed in. Your access session may have expired.</p>
<button type="submit" class="fh-login-submit" data-i18n="gate.reload">Reload</button>
</div></form>`;
}

const BOOT_STATUS = `\n<div id="boot-status" class="fh-boot-status" role="status" aria-live="polite" hidden></div>`;

/**
 * What a daemon with no built script serves above the gate. Without the script nothing on the page
 * works, and a login form that silently does nothing is the worst way to find that out; this is
 * the explicit degradation. Only a source checkout gets here — `npm run build` always builds the
 * assets, and release.yml checks the manifest names them.
 */
const UNBUILT = `<p id="unbuilt">This page's script was not built. Run <code>npm run build:assets</code> and restart fleetherd.</p>
`;

/** The document. A function rather than placeholders, so no part's text can be read as another's slot. */
function page(p: { title: string; bootScript: string; style: string; gate: string; boot: string; app: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${p.title}</title>
<!-- Installable as an app. Every href is relative for the same reason the fetches are: a
     reverse proxy may mount the daemon under a sub-path, and an absolute "/" walks out of it.
     No viewport-fit=cover, deliberately — it would extend the page under the status bar and
     the gesture bar, which is work the browser is already doing correctly, and the composer's
     env(safe-area-inset-bottom) padding is there for the browsers that inset nothing. -->
<link rel="manifest" href="manifest.webmanifest">
<!-- Android paints the status bar this colour in standalone, so the app starts at its own
     background instead of being framed in white. -->
<meta name="theme-color" content="#141414">
${p.bootScript}
<!-- iOS ignores the manifest for both of these. "black" is the closest opaque bar to #141414;
     "black-translucent" would put the clock on top of the chat header. -->
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<link rel="apple-touch-icon" href="icon.png">
<link rel="icon" href="icon.svg" type="image/svg+xml">
<link rel="icon" href="icon.png" sizes="192x192" type="image/png">
${p.style}
</head>
<body>
${p.gate}
${PAGE_BODY}<script type="application/json" id="boot-config">${p.boot}</script>
${p.app}
</body>
</html>
`;
}
