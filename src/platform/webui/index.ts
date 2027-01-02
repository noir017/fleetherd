/**
 * The built-in web UI: a `PlatformAdapter` that is a browser page instead of a chat app.
 *
 * ── Why this does not go through the profile seam ─────────────────────────────
 * Every other platform here is assembled by `satori-core.ts` from a `PlatformProfile`, and
 * that assembly is built around a Satori `Bot`: it resolves one, calls `bot.sendMessage`,
 * normalises a `Session` into an `InboundMessage`, and delegates the platform's differences
 * to the profile. There is no bot here, no gateway and no upstream service — the daemon owns
 * both ends of this conversation. Forced through the seam, every profile method would be a
 * stub around state `room.ts` holds anyway, and `satori-core` would be carrying a `Context`
 * that installs nothing.
 *
 * So it implements `PlatformAdapter` directly, which is all the daemon ever sees — a sibling
 * implementation rather than a pretend member of a protocol it does not speak.
 *
 * ── What that costs, and where it is paid back ───────────────────────────────
 * Bypassing `satori-core` means bypassing what it does for EVERY platform, and the failure
 * mode of forgetting one is silence. Each is re-implemented with a comment naming it: the
 * listen allowlist (`chat.channels`) and the `[in]` log line in `room.ts`, connection logging
 * in `room.ts` and `server.ts`, `measureRendered` and the typed `MessageNotEditableError`
 * below.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { configDir } from '../../config/load.js';
import { secrets } from '../../config/redact.js';
import type { ConversationAddress } from '../../core/conversation.js';
import { isLocalizedText, type LocalizedText } from '../../core/localized-text.js';
import { WORKDIR_PAGE_SIZE_MAX } from '../../core/paging.js';
import {
  PLUGIN_CARD_ICONS,
  type AgentHandoffAction,
  type AskCard,
  type AskCardOption,
  type ElicitField,
  type ElicitOption,
  type MessageRef,
  type PluginCard,
  type PluginCardAction,
  type PluginCardForm,
  type PluginCardOpenView,
  type PluginCardRow,
  type SettingsScreen,
  type SlashCommandSpec,
  type SubagentEnd,
} from '../../types.js';
import { MESSAGE_KINDS, type MessageKind, type PlatformAdapter, type SendOptions } from '../adapter.js';
import type { TopicPresence, TopicTree, WorkbenchHost } from '../workbench.js';
import { StateFile, setAsideDamagedFile } from '../state-file.js';
import { renderWebMarkdown, renderWebScheduleCard } from '../web-markdown.js';
import { WebAuth, fileSessionStore } from './auth.js';
import { loadAssets } from './assets.js';
import { BookmarkStore } from './bookmarks.js';
import { loadPlugins } from './plugins/loader.js';
import { PluginHostManager } from './plugins/host.js';
import type { WebMessage } from './protocol.js';
import { readableKind } from './file-kinds.js';
import type { Download, DownloadStore, KeptDownload, UploadStore } from './downloads.js';
import { webMessageHtml } from './message-html.js';
import {
  CHANNEL,
  inlineImageType,
  TopicStore,
  WebRoom,
  type Kept,
  type TranscriptReadResult,
  type TranscriptStore,
  type WebuiInstance,
} from './room.js';
import { createWebServer, type WebServer } from './server.js';
import { WebSso } from './sso.js';
import { TerminalSessions } from './terminal-sessions.js';
import { UsageStore } from './usage.js';
import { WebPush, WebPushStorageError } from './webpush.js';

export { WebRoom, TopicStore, type Topic, type WebuiInstance } from './room.js';

/**
 * What this platform can do, declared honestly.
 *
 * Almost everything is true, which is unusual in this directory and is simply what a browser
 * is: it can redraw a message, show a button, strike one out, and stop a typing indicator on
 * command instead of waiting for it to expire.
 */
const CAPABILITIES: PlatformAdapter['capabilities'] = {
  /** One Send is one request, with its files in it (room.ts submit). */
  wholeMessages: true,
  editMessage: true,
  /**
   * Declared for the record; nothing in the daemon reads either. `addReaction` / `startTyping`
   * are called unconditionally and swallowed on failure, so the obligation these two flags
   * describe is really "these methods must be safe to call", which they are.
   */
  reaction: true,
  typing: true,
  reply: true,
  /**
   * Topics. Each is a lane on the one channel, so each is its own conversation with its own
   * agent session — the Telegram-forum shape, in a browser. `createThread` opens one, which
   * also means the agent can open one for itself.
   */
  thread: true,
  /** A topic is made from nothing here, so a scheduled run with no message can open one. */
  standaloneThread: true,
  /** `main` is the list of topics, not a place to write: makeTopicOf refuses an address without one. */
  topicOnly: true,
  /**
   * And they can be named, which is the other half of that shape: the harness summarises what
   * a topic turned out to be about and the switcher shows it. This works only because a topic
   * IS a lane — `retitleLane` refuses any address without one, so the channel-per-topic
   * alternative would have left this permanently inert.
   */
  renameThread: true,
  buttons: true,
  editButtons: true,
  /**
   * `/setting` is a screen here, not a grid: the page has the width to put a setting's label and
   * its whole value on separate lines, group the rows, and mark the current value. The daemon
   * attaches the structured form to the menu message when this is declared (adapter.ts
   * `settingsScreen`); every chat platform keeps the button grid it has always had.
   */
  settingsScreen: true,
  workdirScreen: true,
  handoffAction: true,
  quietTopics: true,
  /** A scheduled task's card is drawn as a card (web-markdown.ts renderWebScheduleCard), not as its text. */
  scheduleCard: true,
  /** Drawn as one card and sent back whole (client/features/topic/transcript/ask-form.ts). */
  forms: true,
  /**
   * The most core allows, and twice what the chat platforms declare. It was their 12, so that
   * which client someone read from did not change how many models `/model` offered — until the
   * operator asked this one for more (2026-10-31). The page draws a menu as a grid (page.ts
   * menu()), several items a row on a desktop and two on a phone, where a chat app gives a button
   * a row or a slot of its own; so 24 costs fewer rows here than 12 does on Telegram, and a page
   * of long model ids is still one phone screen (core/paging.ts PAGE_SIZE_MAX). `/cd` is not
   * bounded by that — it has a larger page of its own below.
   */
  menuPageSize: 24,
  /**
   * `/cd` gets the whole scan on one page — 61 is the scan's 60 sub-directories plus the root it
   * always prepends, so this menu never pages here. `menuPageSize` above stays 24: that number is
   * about a page of long model ids still fitting a phone screen, which a list of directory names
   * does not share, and the transcript scrolls anyway (2026-11-11, operator's request: a
   * 32-directory workspace was two pages for no reason a browser imposes).
   */
  workdirPageSize: WORKDIR_PAGE_SIZE_MAX,
  /**
   * Received, not registered in the platform's own UI — the same shape as Telegram, where a
   * slash command arrives as an ordinary message. `registerCommands` here only hands the page
   * the vocabulary for its autocomplete; invoking one sends plain text, which `route()`
   * intercepts exactly as it does anywhere else. So there is no interaction to close out.
   */
  slashCommands: true,
  slashNeedsAck: false,
  canRegisterSlashAtRuntime: true,
  /**
   * No remote write rate limit: bypass `OutboundPacer`'s token bucket so back-to-back turns in one
   * topic never stall on chat-platform pacing. Streaming edit coalescing lives in `WebRoom`'s hold
   * queue instead. See the field in adapter.ts.
   */
  unpaced: true,
  /**
   * Typing here is the topic's dot, its "running" label and its Stop button — a state `room.ts`
   * holds until `stopTyping`, not an indicator that fades. So the pacer must not drop a start the
   * way it drops a chat app's beat. See the field in adapter.ts.
   */
  typingUntilStopped: true,
  /**
   * Not a platform limit — a browser has none. It is a ceiling on how large one message may
   * grow before the writer seals it and starts another, and it exists because a streaming edit
   * re-renders the whole body: without a bound, one runaway reply becomes an unbounded DOM
   * node. 20k characters is far past any real answer, so nothing is ever split in practice.
   */
  maxMessageLength: 20_000,
  /**
   * The whole command, near enough, where a chat app gets the operator's 40 characters: the page
   * folds every tool line to one row and opens it on a click, so a long one costs nothing until
   * someone asks to read it. Bounded rather than unlimited because each line is re-sent on every
   * edit of its bubble, and a heredoc'd script can run to pages — past this it keeps its `…`.
   */
  toolPreviewLimit: 2_000,
  toolNotes: true,
  thoughts: true,
  // maxEditsPerMessage is deliberately absent: nothing here refuses an edit after N of them.
};

/**
 * Build the adapter the daemon drives.
 *
 * `start()` binds the port — not this function. `createPlatformAdapters` runs in
 * `commands/start.ts` well before `Daemon.run()` registers the inbound handlers, so a server
 * listening from the factory would accept a message in that window and drop it into a null
 * handler with nothing logged.
 */
export interface WebuiAdapterOptions {
  /** Additional directories (e.g. agent working dirs) forbidden from hosting plugins. */
  readonly forbiddenPluginRoots?: readonly string[];
}

export function createWebuiAdapter(instance: WebuiInstance, opts?: WebuiAdapterOptions): PlatformAdapter {
  // Per instance rather than one shared file: two web UIs on two ports are two deployments,
  // and merging their topic lists would put one's rooms in the other's switcher.
  const topics = new TopicStore(path.join(configDir(), `webui-topics-${instance.id}.json`), instance.maxTopics);
  const room = new WebRoom(instance, topics);
  const uploads = path.join(configDir(), `webui-uploads-${instance.id}`);
  room.downloadTable.useUploads(diskUploadStore(uploads));
  // Before anything can attach: a page that connects first would be handed an empty topic.
  room.useTranscripts(diskTranscriptStore(path.join(configDir(), `webui-transcripts-${instance.id}`)));
  // The page is never without a room to be in, including on a brand-new install. After the transcripts,
  // which may have topics to put back: made first, this one would be saved as the whole list.
  topics.current();
  // After the transcripts: a kept file is served only while a restored message still shows it.
  room.downloadTable.useDownloads(diskDownloadStore(path.join(configDir(), `webui-downloads-${instance.id}.json`), uploads));
  // The file window's bookmarks, per instance like the topic list: kept here so every device shows the same ones.
  room.filesPanel.useBookmarks(new BookmarkStore(path.join(configDir(), `webui-bookmarks-${instance.id}.json`)));
  // Owned here because both ends of it are wired here: the server feeds it (a pane attaches on
  // every proxied handshake) and the room reads it (the switcher's terminal marker). Given the
  // command up front, since whether a session can be ended at all decides whether the page
  // renders a close button.
  const sessions = new TerminalSessions(instance.terminal.endCommand);
  room.useTerminalSessions(sessions);
  // Push notifications to devices whose page is closed (webpush.ts). Beside the other per-instance
  // state; the key is made on first start and kept, since every device's subscription names it.
  const push = initWebPush(path.join(configDir(), `webui-push-${instance.id}`));
  if (push) {
    room.useNotifier((notice) => {
      if (push.count > 0) void push.notifyAll(notice);
    });
  }
  const forbiddenRoots = [...(instance.files?.roots ?? []), ...(opts?.forbiddenPluginRoots ?? [])];
  const plugins = loadPlugins(instance.plugins ?? [], { forbiddenRoots });
  const pluginHost = new PluginHostManager({
    room,
    plugins,
    storageDir: path.join(configDir(), 'plugins'),
  });
  const server = createWebServer(
    room,
    // Beside the topic file, per instance for the same reason. Persisted so that an upgrade —
    // which in a container is a restart — does not ask for the secret again; see `auth.ts`.
    new WebAuth({
      token: instance.token,
      store: fileSessionStore(path.join(configDir(), `webui-sessions-${instance.id}.json`)),
    }),
    instance,
    {
      enabled: instance.terminal.enabled,
      // Beside the topic file above, and for the same reason: this is the directory both ends
      // of the terminal already share. The daemon's config lives here, so in a container it is
      // the bind mount, which is where ttyd can reach it without a second volume.
      socket: instance.terminal.socket ?? path.join(configDir(), `webui-term-${instance.id}.sock`),
      sessions,
    },
    // Absent unless configured, and that absence is the whole of "SSO is off": the server has
    // no fallback path that half-trusts a header when there is nothing to verify it against.
    instance.sso ? new WebSso(instance.sso) : undefined,
    push,
    loadAssets(),
    plugins,
    pluginHost,
    instance.usage?.enabled ? new UsageStore(path.join(configDir(), 'usage')) : undefined
  );
  const topicOf = makeTopicOf(room, instance);
  const topicTree = buildTopicTree(room);
  const presence = buildTopicPresence(room, topicOf);
  const workbench = buildWorkbenchHost(room, instance.id);
  return {
    ...describe(instance),
    topics: topicTree,
    presence,
    workbench,
    ...outbound(room, topicOf),
    ...lifecycle(room, server, pluginHost),
    async sendUrgentPush(address, notice) {
      if (!push || push.count === 0) return false;
      const results = await push.notifyAll({
        topic: topicOf(address, 'sendUrgentPush'),
        title: notice.title,
        body: notice.body,
      });
      return results.includes('sent');
    },
  };
}

function describe(instance: WebuiInstance): Pick<PlatformAdapter, 'platform' | 'platformType' | 'capabilities'> {
  return { platform: instance.id, platformType: 'webui', capabilities: CAPABILITIES };
}

function initWebPush(dir: string): WebPush | undefined {
  try {
    return new WebPush(dir);
  } catch (e) {
    if (!(e instanceof WebPushStorageError)) throw e;
    console.warn(
      `[webui] push notifications unavailable: could not access ${e.path} (${secrets.redact(e.message)}). ` +
        'Fix the permissions and restart to re-enable notifications.'
    );
    return undefined;
  }
}

/**
 * The operator's own pictures and the agent's sent files, on disk, so the page can serve them from a
 * copy of its own (room.ts `UploadStore`). Per instance and beside its topic file, for the reason that
 * file is per instance.
 *
 * Not emptied at start any more: the download table naming these files is kept too
 * (`diskDownloadStore`), and its `load` removes whatever in here it does not name.
 *
 * Every file is written under a temporary name (`PART_PREFIX`) and renamed once whole, so a daemon
 * killed mid-write leaves a part the next start removes — never a file under a name the table could
 * hold, served short. The browser's file name is never part of the path, only its extension — which
 * `inlineImageType` has already matched against its closed list before anything reaches here. A copy
 * of the agent's file takes no part of its name at all: the download is served under `Download.name`.
 */
export function diskUploadStore(dir: string): UploadStore {
  const failed = (what: string, e: unknown): void =>
    console.error(`[webui] could not ${what}: ${e instanceof Error ? e.message : e}`);
  const part = (): string => path.join(dir, `${PART_PREFIX}${randomUUID()}`);
  return {
    save(name, base64) {
      const file = path.join(dir, `${randomUUID()}${/\.[a-z0-9]+$/i.exec(name)?.[0]?.toLowerCase() ?? ''}`);
      const tmp = part();
      // Decoded inside the chain, not before it, so a large screenshot is not turned back into bytes
      // on the request that is still waiting for its 202.
      const ready = fs.promises
        .mkdir(dir, { recursive: true, mode: 0o700 })
        .then(() => fs.promises.writeFile(tmp, Buffer.from(base64, 'base64'), { mode: 0o600 }))
        .then(() => fs.promises.rename(tmp, file))
        .catch(async (e: unknown) => {
          await fs.promises.rm(tmp, { force: true }).catch(() => {});
          failed(`keep ${name} for the transcript`, e);
        });
      return { path: file, ready };
    },
    async copy(source) {
      const file = path.join(dir, randomUUID());
      const tmp = part();
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await fs.promises.copyFile(source, tmp);
        // copyFile gives the copy the source's mode, and the agent's file may well be 0644.
        await fs.promises.chmod(tmp, 0o600);
        await fs.promises.rename(tmp, file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true });
        throw e;
      }
      return file;
    },
    discard(file) {
      fs.promises.rm(file, { force: true }).catch((e: unknown) => failed(`delete ${file}`, e));
    },
  };
}

/** The name a file is written under until it is whole. Never matches `KEPT_NAME`, so no table can hold it. */
const PART_PREFIX = '.part-';
/** A name `diskUploadStore` gives a finished file: a UUID, and the extension `save` keeps. */
const KEPT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[a-z0-9]+)?$/;
/** A download token as `WebRoom.publish` mints it. */
const KEPT_TOKEN = /^[0-9a-f]{32}$/;
/** How long a kept file outlives the run that published it, counted from when it was published. */
export const KEEP_DOWNLOADS_MS = 30 * 24 * 60 * 60 * 1000;
/** How far ahead of the clock a kept entry may claim to be from; past it the entry is not one. */
const KEPT_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * The download table, on disk (room.ts `DownloadStore`), naming files in `dir` — the upload store's
 * directory — by name alone. `0600`, written to a temporary name and renamed.
 *
 * Its content is untrusted input (README "Files outlive a restart"): an entry survives `load` only as a
 * regular file directly in `dir` after `realpath`, younger than `KEEP_DOWNLOADS_MS`. Then everything in
 * `dir` no surviving entry names is removed. A table that cannot be read is an empty one, never a throw,
 * and no word on what is in `dir`: it is set aside (state-file.ts), and nothing is removed while it is there.
 */
export function diskDownloadStore(file: string, dir: string, now: () => number = Date.now): DownloadStore {
  const failed = (what: string, e: unknown): void =>
    console.error(`[webui] could not ${what}: ${e instanceof Error ? e.message : e}`);
  const disk = new StateFile(file, {
    tag: 'webui',
    unsaved: 'no link to a file sent since is saved',
    lost:
      `No file in ${dir} was removed, but the links to them do not open. While that copy is there, none is cleared away at start. ` +
      'To get the links back, see "If the table of sent files cannot be read" in docs/web-ui.md',
  });
  let intact = false;
  const save = (entries: KeptDownload[]): void => {
    const files = [];
    for (const e of entries) {
      const name = path.relative(dir, e.path);
      if (KEPT_NAME.test(name)) files.push({ token: e.token, file: name, name: e.name, at: e.at });
    }
    try {
      disk.write(JSON.stringify({ v: 1, files }));
    } catch (e) {
      failed(`keep the download table ${file}`, e);
    }
  };
  return {
    load() {
      const table = readKeptTable(disk);
      if ('damage' in table) {
        disk.recover(table.damage, () => save([]));
        return [];
      }
      intact = !disk.hasCopy();
      if (!intact) {
        console.warn(
          `[webui] a damaged copy of ${file} is still beside it: until that is removed, no file in ${dir} is cleared away at ` +
            'start (docs/web-ui.md, "If the table of sent files cannot be read")'
        );
      }
      try {
        return loadKeptDownloads(table.rows, dir, now(), intact);
      } catch (e) {
        failed(`read the kept download table ${file}`, e);
        return [];
      }
    },
    intact: () => intact,
    save,
  };
}

function loadKeptDownloads(rows: unknown[], dir: string, now: number, sweep: boolean): KeptDownload[] {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    // No directory: nothing to serve, and nothing to sweep.
    return [];
  }
  const out: KeptDownload[] = [];
  const names = new Set<string>();
  const tokens = new Set<string>();
  const dropped = { malformed: 0, missing: 0, expired: 0 };
  for (const row of rows) {
    const k = parseKeptDownload(row);
    if (!k || names.has(k.file) || tokens.has(k.token)) {
      dropped.malformed += 1;
      continue;
    }
    const full = path.join(dir, k.file);
    if (!isKeptFile(full, real)) {
      dropped.missing += 1;
      continue;
    }
    // Left out of `names`, so the sweep below deletes it.
    if (now - k.at > KEEP_DOWNLOADS_MS || k.at - now > KEPT_SKEW_MS) {
      dropped.expired += 1;
      continue;
    }
    names.add(k.file);
    tokens.add(k.token);
    out.push({ token: k.token, path: full, name: k.name, at: k.at });
  }
  const swept = sweep ? sweepUploads(dir, names) : 0;
  if (dropped.malformed + dropped.missing + dropped.expired + swept > 0) {
    console.log(
      `[webui] kept ${out.length} file(s) from the last run; dropped ${dropped.expired} expired, ${dropped.missing} missing ` +
        `and ${dropped.malformed} malformed entries; removed ${swept} file(s) no entry names`
    );
  }
  return out;
}

/**
 * The table's rows, or why it is not a table this build wrote: rows none of which is an entry are not
 * one either. A missing file is a first start.
 */
function readKeptTable(disk: StateFile): { rows: unknown[] } | { damage: string } {
  const read = disk.read();
  if ('damage' in read) return read;
  if ('missing' in read) return { rows: [] };
  const { v, files } = read.data;
  if (v === 1 && Array.isArray(files) && (files.length === 0 || files.some((row) => parseKeptDownload(row)))) return { rows: files };
  return { damage: 'it is not a table this version writes' };
}

function parseKeptDownload(row: unknown): { token: string; file: string; name: string; at: number } | null {
  const r = row as { token?: unknown; file?: unknown; name?: unknown; at?: unknown } | null;
  if (!r || typeof r !== 'object') return null;
  const { token, file, name, at } = r;
  if (typeof token !== 'string' || !KEPT_TOKEN.test(token)) return null;
  if (typeof file !== 'string' || !KEPT_NAME.test(file)) return null;
  if (typeof name !== 'string' || name === '' || name.length > 1024) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { token, file, name, at };
}

/** A regular file itself (not a link to one), directly in the directory `real` resolves to. */
function isKeptFile(full: string, real: string): boolean {
  try {
    return fs.lstatSync(full).isFile() && path.dirname(fs.realpathSync(full)) === real;
  } catch {
    return false;
  }
}

/** Remove everything in `dir` but `keep`; a link is removed, never what it points at. Returns how many. */
function sweepUploads(dir: string, keep: ReadonlySet<string>): number {
  let swept = 0;
  for (const name of fs.readdirSync(dir)) {
    if (keep.has(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      swept += 1;
    } catch (e) {
      console.error(`[webui] could not remove ${name} from ${dir}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return swept;
}

/**
 * Every topic's transcript, on disk (room.ts `TranscriptStore`): one `<topic id>.json` per topic.
 *
 * `0600` in a `0700` directory, like the uploads beside it. A transcript is agent output, which
 * carries the bytes of whatever the agent read; that is no wider than the agent's own session files,
 * which hold all of it already, but it is not something to leave world-readable either. Written to a
 * temporary name and renamed, so a daemon killed mid-write leaves the previous copy rather than
 * half of a new one.
 *
 * ── Two ways to write, and why ──────────────────────────────────────────────
 * The routine write (`save`, every few seconds while a topic changes) must not hold the event loop:
 * it used to be one `JSON.stringify` and one `writeFileSync` of the whole ring, and a 1000-message
 * topic (3 MB) held it for 28 ms at the median and 91 ms at worst (measured 2026-11-07) — every
 * stream, IPC call and pacer timer in the daemon waiting behind it, every three seconds, for as long
 * as a long topic streamed. So it serialises a message at a time and writes each `BATCH_BYTES` of
 * them to the file as it goes (`writeOut`), the event loop running between batches. Not one string
 * written at the end: the 3 MB join and its 3 MB encoding were a stall of their own, with the
 * collection after them. The rename stays synchronous, for the ordering below.
 *
 * The exit write (`saveNow`) stays synchronous, because `dispose` runs on the way out and a promise
 * there would be abandoned by the exit it is racing.
 *
 * Writes to one topic go one at a time, and only the newest waiting one is written: a write queued
 * behind another that has since been superseded is skipped. A `saveNow` or `drop` moves the topic's
 * fence, and an async write that finds the fence moved when it is about to rename throws its
 * temporary file away instead — otherwise a write begun before the exit write, or before a delete,
 * could land after it and put an older transcript, or a deleted one, back.
 */
function readTranscriptFile(target: string, topicId: string): TranscriptReadResult {
  let text: string;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, missing: true };
    const damage = e instanceof Error ? e.message : String(e);
    console.error(`[webui] could not read the kept transcript ${topicId}.json (${damage})`);
    return { ok: false, damage };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const damage = text === '' ? 'it is empty' : 'it is not valid JSON';
    console.error(`[webui] could not read the kept transcript ${topicId}.json (${damage})`);
    return { ok: false, damage };
  }
  if (!Array.isArray(raw)) {
    const damage = 'it is not a JSON array';
    console.error(`[webui] could not read the kept transcript ${topicId}.json (${damage})`);
    return { ok: false, damage };
  }
  const kept = raw.map(parseKept).filter((k): k is Kept => k !== null);
  if (raw.length > 0 && kept.length === 0) {
    const damage = 'none of its entries is a message';
    console.error(`[webui] could not read the kept transcript ${topicId}.json (${damage})`);
    return { ok: false, damage };
  }
  return { ok: true, messages: kept };
}

export function diskTranscriptStore(dir: string): TranscriptStore {
  const file = (topicId: string): string => path.join(dir, `${topicId}.json`);
  const failed = (what: string, e: unknown): void =>
    console.error(`[webui] could not ${what}: ${e instanceof Error ? e.message : e}`);
  // Three per-topic records, each held only while a write of that topic is queued or under way —
  // topics come and go by the thousand over a daemon's life (a scheduled run opens one each time),
  // and a number kept for every id ever written would be a leak of its own.
  /** The end of each topic's queue of writes. */
  const tails = new Map<string, Promise<boolean>>();
  /** The newest `save` asked for, so an older one still queued can step aside. */
  const latest = new Map<string, number>();
  /** Moved by a `saveNow` or `drop` that finds a write queued or under way; see above. */
  const fences = new Map<string, number>();
  /** Topics whose file on disk could not be read; set aside as `.damaged-*` before any overwrite. */
  const damaged = new Map<string, string>();
  let asked = 0;
  const fenceOf = (topicId: string): number => fences.get(topicId) ?? 0;
  const moveFence = (topicId: string): void => {
    if (tails.has(topicId)) fences.set(topicId, fenceOf(topicId) + 1);
  };
  const setAsideIfDamaged = (topicId: string): boolean => {
    const damage = damaged.get(topicId);
    if (damage === undefined) return true;
    const moved = setAsideDamagedFile(
      file(topicId),
      damage,
      'webui',
      `changes to topic ${topicId}'s transcript are not saved`
    );
    if (moved) damaged.delete(topicId);
    return moved;
  };
  const listTopics = (): string[] => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const ids: string[] = [];
    for (const name of names) {
      // A write the last run was killed in the middle of. Nothing is writing yet — this runs
      // before anything can attach — so it is nobody's.
      if (name.endsWith('.tmp')) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {
          /* left for the next start; it is never read */
        }
        continue;
      }
      const m = /^([0-9a-f]{8})\.json$/.exec(name);
      if (m?.[1]) ids.push(m[1]);
    }
    return ids;
  };
  const loadTopic = (topicId: string): TranscriptReadResult => {
    const res = readTranscriptFile(file(topicId), topicId);
    if (res.ok) damaged.delete(topicId);
    else if ('damage' in res) damaged.set(topicId, res.damage);
    return res;
  };

  const write = async (topicId: string, messages: Kept[], mine: number, fence: number): Promise<boolean> => {
    if (latest.get(topicId) !== mine || fenceOf(topicId) !== fence) return true;
    // Its own name, not `saveNow`'s: the exit write can run while this one's bytes are still going
    // out on the thread pool, and two writers on one file would interleave.
    const tmp = `${file(topicId)}.tmp`;
    try {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeOut(tmp, messages);
      if (fenceOf(topicId) !== fence) {
        await fs.promises.rm(tmp, { force: true });
        return true;
      }
      if (!setAsideIfDamaged(topicId)) {
        await fs.promises.rm(tmp, { force: true });
        return false;
      }
      fs.renameSync(tmp, file(topicId));
      return true;
    } catch (e) {
      failed(`keep the transcript of ${topicId}`, e);
      return false;
    }
  };

  return {
    listTopics,
    loadTopic,
    load() {
      const out = new Map<string, Kept[]>();
      for (const id of listTopics()) {
        const res = loadTopic(id);
        if (res.ok && res.messages.length) out.set(id, res.messages);
      }
      return out;
    },
    save(topicId, messages) {
      const mine = ++asked;
      latest.set(topicId, mine);
      const fence = fenceOf(topicId);
      const next = (tails.get(topicId) ?? Promise.resolve(true)).then(() => write(topicId, messages, mine, fence));
      tails.set(topicId, next);
      void next.finally(() => {
        if (tails.get(topicId) !== next) return;
        tails.delete(topicId);
        latest.delete(topicId);
        fences.delete(topicId);
      });
      return next;
    },
    saveNow(topicId, messages) {
      moveFence(topicId);
      const tmp = `${file(topicId)}.exit.tmp`;
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tmp, JSON.stringify(messages), { mode: 0o600 });
        if (!setAsideIfDamaged(topicId)) {
          try {
            fs.rmSync(tmp, { force: true });
          } catch {
            /* best-effort cleanup */
          }
          return;
        }
        fs.renameSync(tmp, file(topicId));
      } catch (e) {
        failed(`keep the transcript of ${topicId}`, e);
      }
    },
    drop(topicId) {
      moveFence(topicId);
      damaged.delete(topicId);
      try {
        fs.rmSync(file(topicId), { force: true });
      } catch (e) {
        failed(`forget the transcript of ${topicId}`, e);
      }
    },
  };
}

/**
 * How much JSON `writeOut` makes before it hands it to the file and lets the event loop run. At the
 * ~70 MB/s `JSON.stringify` manages on a transcript, a few milliseconds of work.
 */
const BATCH_BYTES = 256 * 1024;

/**
 * Write `JSON.stringify(messages)`, byte for byte, to `tmp` (created `0600`), without holding the
 * event loop for all of it: one message at a time, a batch of them per write. Safe across the awaits
 * because what it is handed is a snapshot (`WebRoom.writeKept`) of message objects the room
 * replaces rather than edits.
 */
async function writeOut(tmp: string, messages: Kept[]): Promise<void> {
  const out = await fs.promises.open(tmp, 'w', 0o600);
  try {
    await out.write('[');
    let batch: string[] = [];
    let size = 0;
    let comma = '';
    for (const k of messages) {
      const part = JSON.stringify(k);
      batch.push(part);
      size += part.length;
      if (size < BATCH_BYTES) continue;
      await out.write(comma + batch.join(','));
      comma = ',';
      batch = [];
      size = 0;
    }
    await out.write(`${batch.length ? comma + batch.join(',') : ''}]`);
  } finally {
    await out.close();
  }
}

/**
 * One kept message, or null. Rebuilt field by field rather than trusted whole: the file is this
 * daemon's own and `0600`, but what comes out of it goes straight to the page as markup, so only
 * the fields `WebMessage` has, of the types it has them, are carried across.
 */
function parseKept(value: unknown): Kept | null {
  if (!value || typeof value !== 'object') return null;
  const { msg, text } = value as { msg?: Record<string, unknown>; text?: unknown };
  if (!msg || typeof text !== 'string') return null;
  const { id, own, html, at, endedAt, g, reactions, quote, file, nonce, kind, series, subagentEnd, turnChanges, handoff, card, wasSettings } = msg;
  const rewindTurn = msg.rewindTurn;
  if (typeof id !== 'string' || typeof html !== 'string' || typeof at !== 'number' || typeof g !== 'number') return null;
  const k = keptKind(kind);
  const q = keptQuote(quote);
  const tc = keptTurnChanges(turnChanges);
  const ho = keptHandoff(handoff);
  const f = keptFile(file);
  const end = keptSubagentEnd(subagentEnd);
  return {
    text,
    msg: {
      id,
      own: own === true,
      html,
      at,
      ...keptEndedAt(endedAt),
      g,
      buttons: [],
      reactions: Array.isArray(reactions) ? reactions.filter((r): r is string => typeof r === 'string') : [],
      ...(q ? { quote: q } : {}),
      // Not `view`: the reader is answered from the download table, and whether this token is still in
      // it is decided after the transcripts are read — `WebRoom.useDownloads` puts it back if it is.
      ...(f ? { file: f } : {}),
      ...(typeof nonce === 'string' ? { nonce } : {}),
      // The kinds the page draws differently, restored across a restart so the marking — and a
      // report's folding — survives a reload exactly as it was.
      ...(k ? { kind: k } : {}),
      ...seriesOf({ series }),
      ...(end ? { subagentEnd: end } : {}),
      // A turn's change entry is part of its reply: without it a restart would take the line, and
      // the way into that turn's diff, off every reply that had one.
      ...(tc ? { turnChanges: tc } : {}),
      ...(ho ? { handoff: ho } : {}),
      ...keptAsk(msg.ask),
      ...keptPluginCard(msg.pluginCard),
      ...(typeof card === 'string' ? { card } : {}),
      ...keptWasSettings(wasSettings),
      ...keptQuiet(msg.quiet),
      ...keptRewindTurn(rewindTurn),
    },
  };
}

function keptWasSettings(value: unknown): { wasSettings?: true } {
  return value === true ? { wasSettings: true } : {};
}

function keptQuiet(value: unknown): { quiet?: true } {
  return value === true ? { quiet: true } : {};
}

function keptRewindTurn(value: unknown): { rewindTurn: number } | Record<string, never> {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? { rewindTurn: value } : {};
}

function keptEndedAt(value: unknown): { endedAt: number } | Record<string, never> {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? { endedAt: value } : {};
}

function keptSubagentEnd(value: unknown): SubagentEnd | undefined {
  const { state, ms } = (value ?? {}) as { state?: unknown; ms?: unknown };
  if (state !== 'completed' && state !== 'failed' && state !== 'stopped') return undefined;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? { state, ms } : undefined;
}

function keptFile(file: unknown): WebMessage['file'] {
  const f = file as { name?: unknown; url?: unknown; image?: unknown } | undefined;
  if (typeof f?.name !== 'string' || typeof f.url !== 'string') return undefined;
  return { name: f.name, url: f.url, ...(f.image === true ? { image: true } : {}) };
}

/** A kept refusal's handoff payload: pure client-side data that stays usable across restarts. */
function keptHandoff(value: unknown): AgentHandoffAction | undefined {
  const v = value as Record<string, unknown> | undefined;
  if (
    !v ||
    typeof v.agentId !== 'string' ||
    typeof v.agentName !== 'string' ||
    typeof v.fromAgent !== 'string' ||
    typeof v.sessionId !== 'string'
  ) {
    return undefined;
  }
  return {
    agentId: v.agentId,
    agentName: v.agentName,
    fromAgent: v.fromAgent,
    sessionId: v.sessionId,
    ...(typeof v.workdir === 'string' ? { workdir: v.workdir } : {}),
    ...(typeof v.sameHost === 'boolean' ? { sameHost: v.sameHost } : {}),
    ...(typeof v.fromTopicId === 'string' ? { fromTopicId: v.fromTopicId } : {}),
    ...(typeof v.fromTopicTitle === 'string' ? { fromTopicTitle: v.fromTopicTitle } : {}),
  };
}

/** Every field of `T`, the optional ones too: one added to the type does not compile until it is read back here. */
type KeptShape<T> = { [K in keyof Required<T>]: z.ZodType<T[K]> };
type FieldOf<K extends ElicitField['kind']> = Extract<ElicitField, { kind: K }>;

const optionalText = z.string().optional();
const optionalNumber = z.number().optional();
const fieldBase = { key: z.string(), label: z.string(), description: optionalText, required: z.boolean() };

const KeptFieldSchema = z.discriminatedUnion('kind', [
  z.object({
    ...fieldBase,
    kind: z.literal('text'),
    default: optionalText,
    minLength: optionalNumber,
    maxLength: optionalNumber,
    secret: z.boolean().optional(),
  } satisfies KeptShape<FieldOf<'text'>>),
  z.object({
    ...fieldBase,
    kind: z.literal('number'),
    integer: z.boolean(),
    default: optionalNumber,
    min: optionalNumber,
    max: optionalNumber,
  } satisfies KeptShape<FieldOf<'number'>>),
  z.object({ ...fieldBase, kind: z.literal('boolean'), default: z.boolean().optional() } satisfies KeptShape<FieldOf<'boolean'>>),
  z.object({
    ...fieldBase,
    kind: z.literal('choice'),
    options: z.array(z.object({ label: z.string(), value: z.string(), description: optionalText } satisfies KeptShape<ElicitOption>)),
    default: optionalText,
  } satisfies KeptShape<FieldOf<'choice'>>),
]);

const KeptAskSchema = z.object({
  variant: z.enum(['question', 'permission', 'form', 'relay']),
  prompt: z.string(),
  target: z.object({ title: z.string(), agent: z.string(), topic: optionalText } satisfies KeptShape<NonNullable<AskCard['target']>>).optional(),
  detail: optionalText,
  // Numbers, not merely present: the page writes both into its markup unescaped.
  step: z.object({ n: z.number(), of: z.number() }).optional(),
  options: z.array(
    z.object({
      label: z.string(),
      description: optionalText,
      allows: z.boolean().optional(),
      always: z.boolean().optional(),
    } satisfies KeptShape<AskCardOption>)
  ),
  multi: z.boolean(),
  acceptsText: z.boolean(),
  timeoutMin: optionalNumber,
  state: z.enum(['open', 'answered', 'timeout', 'replaced', 'withdrawn', 'cancelled', 'sent', 'failed']),
  picked: z.array(z.number()).optional(),
  typed: optionalText,
  reason: optionalText,
  emptyDone: z.boolean().optional(),
  fields: z.array(KeptFieldSchema).optional(),
  submitted: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  problem: optionalText,
} satisfies KeptShape<AskCard>);

const keptLocalizedText = z.custom<LocalizedText>(isLocalizedText);

const KeptPluginCardSchema = z.object({
  cardId: z.string(),
  pluginId: z.string(),
  pluginName: optionalText,
  title: keptLocalizedText,
  subtitle: optionalText,
  body: optionalText,
  icon: z.enum(PLUGIN_CARD_ICONS).optional(),
  tone: z.enum(['neutral', 'info', 'warning', 'danger', 'success']).optional(),
  badge: optionalText,
  rows: z.array(z.object({ label: z.string(), value: z.string() } satisfies KeptShape<PluginCardRow>)).optional(),
  actions: z
    .array(
      z.object({
        id: z.string(),
        label: keptLocalizedText,
        style: z.enum(['primary', 'secondary', 'danger']).optional(),
        disabled: z.boolean().optional(),
        openView: z
          .object({
            view: z.string(),
            params: z.record(z.string(), z.unknown()).optional(),
            key: optionalText,
          } satisfies KeptShape<PluginCardOpenView>)
          .optional(),
      } satisfies KeptShape<PluginCardAction>)
    )
    .optional(),
  form: z
    .object({
      fields: z.array(KeptFieldSchema),
      submitLabel: optionalText,
      cancelLabel: optionalText,
      submitted: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      problem: optionalText,
    } satisfies KeptShape<PluginCardForm>)
    .optional(),
  statusText: keptLocalizedText.optional(),
  state: z.enum(['open', 'resolved', 'dismissed', 'expired', 'unavailable']),
  version: z.number(),
} satisfies KeptShape<PluginCard>);

function keptPluginCard(value: unknown): { pluginCard?: PluginCard } {
  const { data } = KeptPluginCardSchema.safeParse(value);
  return data ? { pluginCard: data } : {};
}

/**
 * A kept question's card, whole or not at all: without it the message is the question's text. One
 * still open comes back open, and `WebRoom.useTranscripts` takes its buttons, which is how the page
 * knows nothing will answer it.
 */
function keptAsk(value: unknown): { ask?: AskCard } {
  const { data } = KeptAskSchema.safeParse(value);
  return data ? { ask: data } : {};
}

/** A kept reply's turn-change entry: four counts, each a non-negative integer, or nothing. */
function keptTurnChanges(value: unknown): WebMessage['turnChanges'] {
  const v = value as { turn?: unknown; files?: unknown; additions?: unknown; deletions?: unknown; truncated?: unknown } | undefined;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (!v || !count(v.turn) || !count(v.files) || !count(v.additions) || !count(v.deletions)) return undefined;
  return {
    turn: v.turn,
    files: v.files,
    additions: v.additions,
    deletions: v.deletions,
    ...(v.truncated === true ? { truncated: true as const } : {}),
  };
}

/** A kept reply's quote, and the id of the message it answers when it named one (a side answer's question). */
function keptQuote(quote: unknown): WebMessage['quote'] {
  const q = quote as { html?: unknown; id?: unknown } | undefined;
  if (typeof q?.html !== 'string') return undefined;
  return { html: q.html, ...(typeof q.id === 'string' ? { id: q.id } : {}) };
}

/**
 * A `kind` this build knows, or nothing: an older file may hold a value from a future one. The
 * list lives beside `MessageKind` in adapter.ts, so this cannot carry a second copy of the union.
 */
function keptKind(kind: unknown): MessageKind | undefined {
  return (MESSAGE_KINDS as readonly unknown[]).includes(kind) ? (kind as MessageKind) : undefined;
}

/** Longer than any key the daemon sends (a tool call's id); a kept value past it is not one. */
const MAX_SERIES = 256;

/** The series a message belongs to (SendOptions.series), on a send or read back from the file. */
function seriesOf(opts: { series?: unknown } | undefined): { series?: string } {
  const s = opts?.series;
  return typeof s === 'string' && s !== '' && s.length <= MAX_SERIES ? { series: s } : {};
}

type Outbound = Pick<
  PlatformAdapter,
  | 'sendMessage'
  | 'editMessage'
  | 'deleteMessage'
  | 'sendFile'
  | 'replyMessage'
  | 'sendButtons'
  | 'editButtons'
  | 'addReaction'
  | 'removeReaction'
  | 'startTyping'
  | 'stopTyping'
  | 'createThread'
  | 'renameThread'
  | 'measureRendered'
  | 'fetchHistory'
  | 'fetchAttachment'
  | 'readPublishedFile'
>;

/** A published file's bytes, its size checked before it is read. */
async function readDownload(entry: Download, maxBytes: number): Promise<{ name: string; bytes: Buffer }> {
  if (entry.ready) await entry.ready;
  const size = await fs.promises.stat(entry.path).then(
    (s) => s.size,
    () => undefined
  );
  if (size === undefined) throw new Error(`${entry.name} is no longer on the gateway's disk`);
  if (size > maxBytes) throw new Error(`${entry.name} is ${size} bytes, over the ${maxBytes}-byte limit for a fetched file`);
  return { name: entry.name, bytes: await fs.promises.readFile(entry.path) };
}

/** A file a message links to (`InboundMessage.linkedFiles`), by its `f/<token>`; undefined for any other URL. */
async function fetchLinked(room: WebRoom, url: string, maxBytes: number): Promise<{ name: string; bytes: Buffer; mime?: string } | undefined> {
  const token = /^f\/([0-9a-f]{32})$/.exec(url)?.[1];
  if (!token) return undefined;
  try {
    const entry = room.downloadTable.resolveDownload(token);
    if (!entry) throw new Error('the page no longer keeps it');
    const file = await readDownload(entry, maxBytes);
    const mime = inlineImageType(file.name) ?? (/\.pdf$/i.test(file.name) ? 'application/pdf' : undefined);
    return { ...file, ...(mime ? { mime } : {}) };
  } catch (e) {
    console.warn(`[webui] linked file f/${token} not read:`, e instanceof Error ? e.message : e);
    throw e;
  }
}

/**
 * Whether an address names a topic this store still has — the adapter's `hasThread`.
 *
 * Its own function because the room behind the adapter is not part of its public shape: this is
 * the only way to test the question against a real room, and a daily run's decision to reopen a
 * deleted topic is worth testing (room.test.ts).
 */
export function hasTopic(topics: { has(id: string): boolean }, address: ConversationAddress): boolean {
  return address.channel === CHANNEL && address.thread !== undefined && topics.has(address.thread);
}

type TopicResolver = (address: ConversationAddress, op: string) => string;

/** Refuse wrong channel or deleted topic instead of guessing a default room (guards `--channel` overrides and stale refs). */
function makeTopicOf(room: WebRoom, instance: WebuiInstance): TopicResolver {
  return (address, op) => {
    const where = `${address.channel}${address.thread ? `/${address.thread}` : ''}`;
    if (address.channel !== CHANNEL || !address.thread) {
      throw new Error(`[webui] ${op}: "${instance.id}" addresses topics as ${CHANNEL}/<topic id>, not ${where}`);
    }
    if (!room.topics.has(address.thread)) {
      throw new Error(`[webui] ${op}: no such topic ${where}`);
    }
    return address.thread;
  };
}

function buildTopicTree(room: WebRoom): TopicTree {
  return {
    // Bypass `topicOf`: callers ask about topics that may already have been deleted, so reads must be forgiving.
    parentOf: (address) => {
      const parent = address.channel === CHANNEL && address.thread ? room.parentOf(address.thread) : undefined;
      return parent ? { channel: CHANNEL, thread: parent } : undefined;
    },
    childrenOf: (address) =>
      address.channel === CHANNEL && address.thread
        ? room.childrenOf(address.thread).map((thread) => ({ channel: CHANNEL, thread }))
        : [],
    hasThread: (address) => hasTopic(room.topics, address),
    titleOf: (address) => (hasTopic(room.topics, address) && room.topics.get(address.thread!)?.title) || undefined,
    defaultAddress: () => ({ channel: CHANNEL, thread: room.defaultTopicId() }),
    removeThread: (address) => hasTopic(room.topics, address) && room.deleteTopic(address.thread!),
    retireThread: (address) => hasTopic(room.topics, address) && room.retireTopic(address.thread!),
    reparentThread: (address, parent) =>
      hasTopic(room.topics, address) &&
      hasTopic(room.topics, parent) &&
      room.reparentTopic(address.thread!, parent.thread!),
    forkThread: async (source, opts) => {
      const topic = source.channel === CHANNEL && source.thread ? room.forkTopic(source.thread, opts.turn) : undefined;
      if (!topic) throw new Error('the topic to fork is gone');
      return {
        address: { channel: CHANNEL, thread: topic.id },
        title: topic.title,
        discard: () => void room.deleteTopic(topic.id),
      };
    },
  };
}

function buildTopicPresence(room: WebRoom, topicOf: TopicResolver): TopicPresence {
  return {
    setStatus: (address, status) => room.setStatus(topicOf(address, 'setStatus'), status),
    setActivity: (address, activity, ending) => room.setActivity(topicOf(address, 'setActivity'), activity, ending),
    outcomeOf: (address) => (address.channel === CHANNEL && address.thread ? room.topics.get(address.thread)?.outcome : undefined),
    endingChars: () => room.endingChars(),
    setDecideWords: (words) => room.setDecideWords(words),
    setPendingQueue: (address, items) => room.setPendingQueue(topicOf(address, 'setPendingQueue'), items),
    setBackgroundTasks: (address, view, source) => room.setBackgroundTasks(topicOf(address, 'setBackgroundTasks'), view, source),
    markPendingDelivered: (address, messageIds) =>
      room.markPendingDelivered(topicOf(address, 'markPendingDelivered'), messageIds),
    usePendingQueueActions: (actions) => room.usePendingQueueActions(actions),
    setOfflineMachines: (machines) => room.setOfflineMachines(machines),
    // Bypass `topicOf`: a deleted topic answers "never seen" (`undefined`) rather than throwing.
    seenAt: (address) => (address.channel === CHANNEL && address.thread ? room.seenAt(address.thread) : undefined),
  };
}

function buildWorkbenchHost(room: WebRoom, instanceId: string): WorkbenchHost {
  return {
    useWorkdirLookup: (lookup) => room.useWorkdirLookup(lookup),
    refreshWorkdir: (address) => {
      if (address.channel === CHANNEL && address.thread) room.refreshWorkdir(address.thread);
    },
    useLivenessLookup: (lookup) => room.useLivenessLookup(lookup),
    useGitPanel: (panel) => room.gitPanel.useGitPanel(panel),
    useScheduleLookup: (lookup) => room.useScheduleLookup(lookup),
    useQuietGone: (gone) => room.useQuietGone(gone),
    useTopicDeleted: (deleted) => {
      room.onRoomEvent('topic', (data) => {
        const rec = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
        if (rec?.action === 'deleted' && typeof rec.topicId === 'string') {
          deleted({ platform: instanceId, channel: CHANNEL, thread: rec.topicId, kind: 'direct', user: '' });
        }
      });
    },
    useSchedulePanel: (panel) => room.schedulePanel.useSchedulePanel(panel),
    useGatewayPlugins: (panel) => room.useGatewayPlugins(panel),
    useGatewayPluginViews: (panel) => room.useGatewayPluginViews(panel),
    useGatewayPluginEntries: (panel) => room.useGatewayPluginEntries(panel),
    gatewayPluginsChanged: () => room.gatewayPluginsChanged(),
    gatewayPluginEntriesChanged: () => room.gatewayPluginEntriesChanged(),
    useGatewayPluginNotifications: (panel) => room.useGatewayPluginNotifications(panel),
    gatewayPluginNotificationsChanged: () => room.gatewayPluginNotificationsChanged(),
    sendPluginPush: (push) => room.sendPluginPush(push),
    useManagedTopicLookup: (lookup) => room.useManagedTopicLookup(lookup),
    useManagedTopicControl: (control) => room.useManagedTopicControl(control),
    useManagedTopicReveal: (reveal) => room.useManagedTopicReveal(reveal),
    managedTopicsChanged: () => room.managedTopicsChanged(),
    useSkillsPanel: (panel) => room.skillsPanel.useSkillsPanel(panel),
    useHistoryPanel: (panel) => room.historyPanel.useHistoryPanel(panel),
    useFilesPanel: (panel) => room.filesPanel.useFilesPanel(panel),
    useInstructionsPanel: (panel) => room.useInstructionsPanel(panel),
    useIdleReclaim: (reclaim) => room.useIdleReclaim(reclaim),
    useBackgroundTasks: (panel) => room.useBackgroundTasks(panel),
    useTopicKill: (kill) => room.useTopicKill(kill),
    useTopicPromote: (promote) => room.useTopicPromote(promote),
    useAgentCatalog: (lookup) => room.useAgentCatalog(lookup),
    agentsChanged: () => room.agentsChanged(),
    useTopicSetup: (setup) => room.useTopicSetup(setup),
    useWorkdirBrowser: (browse) => room.launchPanel.useWorkdirBrowser(browse),
    useWorkdirCreator: (create) => room.launchPanel.useWorkdirCreator(create),
    useModelPicker: (picker) => room.optionPanel.useModelPicker(picker),
    useOptionPicker: (picker) => room.optionPanel.useOptionPicker(picker),
    useTurnChanges: (panel) => room.useTurnChanges(panel),
    useVoiceTranscriber: (transcriber) => room.useVoiceTranscriber(transcriber),
    attachTurnChanges: (address, entry, reply) => {
      if (address.channel !== CHANNEL || !address.thread) return;
      room.attachTurnChanges(address.thread, entry, reply?.messageId);
    },
    markRewindTurn: (address, messageId, turn) => {
      if (address.channel !== CHANNEL || !address.thread) return;
      room.markRewindTurn(address.thread, messageId, turn);
    },
    clearRewindTurns: (address) => {
      if (address.channel !== CHANNEL || !address.thread) return;
      room.clearRewindTurns(address.thread);
    },
    rewindTopic: (address, turn, text) => {
      if (address.channel !== CHANNEL || !address.thread) return false;
      return room.rewindTopic(address.thread, turn, text);
    },
  };
}

function outbound(room: WebRoom, topicOf: TopicResolver): Outbound {
  const ref = (topic: string, id: string): MessageRef => ({
    address: { channel: CHANNEL, thread: topic },
    messageId: id,
  });

  return {
    async sendMessage(address, text, opts) {
      const topic = topicOf(address, 'sendMessage');
      const card = opts?.schedule;
      // The card is drawn from its data; `text` is still what the message says to fetch-messages.
      const kind = card ? 'schedule' : opts?.kind;
      const handoff = opts?.handoff;
      const part = {
        own: false,
        html: card ? renderWebScheduleCard(card) : webMessageHtml(kind, text),
        ...(kind ? { kind } : {}),
        ...seriesOf(opts),
        ...(handoff ? { handoff } : {}),
        ...(opts?.card !== undefined ? { card: opts.card } : {}),
        ...(opts?.quiet ? { quiet: true } : {}),
      };
      const kept = opts?.card !== undefined ? room.recard(topic, opts.card, text) : undefined;
      return ref(topic, kept ?? room.post(topic, part, text).id);
    },
    async editMessage(r, text) {
      room.revise(topicOf(r.address, 'editMessage'), r.messageId, text);
    },
    async deleteMessage(r) {
      room.remove(topicOf(r.address, 'deleteMessage'), r.messageId);
    },
    async sendFile(address, file, opts) {
      const topic = topicOf(address, 'sendFile');
      const name = file.name ?? file.path.split('/').pop() ?? 'file';
      // Copied before this returns, because the path may not outlive the call — see `publishCopy`.
      const quiet = opts?.quiet === true;
      const url = await room.downloadTable.publishCopy(file.path, name, quiet);
      if (url === undefined) throw new Error('the page keeps no more files, and this one may not take the place of another');
      const caption = file.caption ?? '';
      // A screenshot the agent just took is worth more on screen than in the downloads folder,
      // so an image says so and the page draws it. Everything else stays a link, including the
      // formats that only *look* like images — see `inlineImageType` for which and why. A report
      // or a log gets a reader as well as the link: `readableKind` is that list, and `view` the
      // URL that renders one (see `reading.ts`).
      const image = inlineImageType(name) !== undefined;
      const view = readableKind(name) !== undefined ? room.downloadTable.viewUrl(url) : undefined;
      return ref(
        topic,
        room.post(
          topic,
          {
            own: false,
            html: renderWebMarkdown(caption),
            file: { name, url, ...(image ? { image } : {}), ...(view ? { view } : {}) },
            ...(quiet ? { quiet } : {}),
          },
          caption
        ).id
      );
    },
    async replyMessage(r, text, opts) {
      // A quote of the message being answered, which is all "native reply" can mean on a page
      // whose topics are flat: the reader sees what it is about without scrolling. Its id goes
      // with it, which is how the page pairs a side answer with the `/btw` it answers.
      const topic = topicOf(r.address, 'replyMessage');
      const quote = room.htmlOf(topic, r.messageId);
      const kind = opts?.kind;
      const part = {
        own: false,
        html: webMessageHtml(kind, text),
        quote: { html: quote, id: r.messageId },
        ...(kind ? { kind } : {}),
        ...seriesOf(opts),
      };
      return ref(topic, room.post(topic, part, text).id);
    },
    async sendButtons(address, text, buttons, screen?: SettingsScreen, opts?: SendOptions) {
      const topic = topicOf(address, 'sendButtons');
      const kind = opts?.kind;
      const workdir = opts?.workdir;
      const handoff = opts?.handoff;
      const ask = opts?.ask;
      const pluginCard = opts?.pluginCard;
      return ref(
        topic,
        room.post(
          topic,
          {
            own: false,
            // The same rule as a plain send: a report sent with buttons is still line-based, and
            // rendering it as markdown would leave the page a "Show all" with nothing to open.
            html: webMessageHtml(kind, text, ask, pluginCard),
            buttons,
            ...(screen ? { settings: screen } : {}),
            ...(workdir ? { workdir } : {}),
            ...(ask ? { ask } : {}),
            ...(pluginCard ? { pluginCard } : {}),
            ...(opts?.acceptsText === false ? { buttonsOnly: true } : {}),
            ...(kind ? { kind } : {}),
            ...seriesOf(opts),
            ...(handoff ? { handoff } : {}),
          },
          text
        ).id
      );
    },
    async editButtons(r, text, buttons, screen?: SettingsScreen, opts?: SendOptions) {
      room.revise(topicOf(r.address, 'editButtons'), r.messageId, text, buttons, screen, {
        ...(opts?.workdir ? { workdir: opts.workdir } : {}),
        ...(opts?.handoff ? { handoff: opts.handoff } : {}),
        ...(opts?.ask ? { ask: opts.ask } : {}),
        ...(opts?.pluginCard ? { pluginCard: opts.pluginCard } : {}),
        ...(opts?.acceptsText === false ? { buttonsOnly: true } : {}),
      });
    },
    async addReaction(r, emoji) {
      room.react(topicOf(r.address, 'addReaction'), r.messageId, emoji, true);
    },
    async removeReaction(r, emoji) {
      room.react(topicOf(r.address, 'removeReaction'), r.messageId, emoji, false);
    },
    async startTyping(address) {
      room.setTyping(topicOf(address, 'startTyping'), true);
    },
    async stopTyping(address) {
      room.setTyping(topicOf(address, 'stopTyping'), false);
    },
    /**
     * Open a topic.
     *
     * Reached from the reverse command, so an agent can file a side errand into a room of its
     * own rather than into the middle of the conversation that asked for it. The daemon's own
     * `autoThread: 'perTurn'` never gets here — that path requires `kind: 'group'` and this
     * platform reports `'direct'`.
     */
    async createThread(_r, name, opts) {
      const under = opts?.under?.channel === CHANNEL ? opts.under.thread : undefined;
      const topic = room.createTopic(name, under, {
        scheduled: opts?.scheduled === true,
        ...(opts?.task !== undefined ? { task: opts.task } : {}),
        ...(opts?.quiet ? { quiet: true } : {}),
      });
      return { address: { channel: CHANNEL, thread: topic.id } };
    },
    /** Name a topic. The string is `formatLaneTitle`'s `[agent] subject`. */
    async renameThread(address, name) {
      room.renameTopic(topicOf(address, 'renameThread'), name);
    },
    /**
     * Identity, and it has to be: `maxMessageLength` counts the raw markdown the writer is
     * chunking, not the html this adapter renders it into. Measuring the html would make a
     * fenced code block read three to five times its real size and chop replies at a fraction
     * of the stated limit for no reason.
     */
    measureRendered(text) {
      return text.length;
    },
    async fetchHistory(address, opts) {
      return room.history(topicOf(address, 'fetchHistory'), opts);
    },
    async readPublishedFile(address, token, maxBytes) {
      const entry = room.downloadTable.publishedIn(topicOf(address, 'readPublishedFile'), token);
      return entry && readDownload(entry, maxBytes);
    },
    fetchAttachment: (url, maxBytes = Infinity) => fetchLinked(room, url, maxBytes),
  };
}

function lifecycle(
  room: WebRoom,
  server: WebServer,
  pluginHost: PluginHostManager
): Pick<
  PlatformAdapter,
  | 'onMessage'
  | 'onButton'
  | 'onCommand'
  | 'onHumanActivity'
  | 'registerCommands'
  | 'start'
  | 'stop'
> {
  return {
    onMessage: (handler) => room.onMessage(handler),
    onButton: (handler) => room.onButton(handler),
    onHumanActivity: (handler) => room.onHumanActivity(handler),
    /**
     * Accepted and never called.
     *
     * A slash command reaches this platform as an ordinary message (see `slashCommands`
     * above), so there is no interaction event to normalise. The registration still has to be
     * accepted: the daemon wires all three handlers on every adapter before starting it, and
     * an adapter that refused one would fail `Daemon.run()`.
     */
    onCommand: () => {},
    async registerCommands(cmds: SlashCommandSpec[]) {
      room.setCommands(cmds);
    },
    start: async () => {
      await pluginHost.activateAll();
      await server.start();
    },
    stop: async () => {
      // Send whatever is being held before the sockets go, so a turn that ended just as the
      // daemon was asked to stop is not left with its last edit in a queue nobody will run.
      await pluginHost.dispose();
      room.dispose();
      await server.stop();
    },
  };
}
