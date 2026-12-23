import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig, resolveSocketPath, configDir, defaultSocketPath, readRawConfigIfExists } from '../config/load.js';
import { HostDefSchema, type Config } from '../config/schema.js';
import { Daemon } from '../daemon/daemon.js';
import { createPlatformAdapters } from '../platform/platform-factory.js';
import { createAcpAgentFactory } from '../daemon/agent-acp.js';
import { agyPluginProvision } from '../daemon/agy-plugin.js';
import { instructionsProvision } from '../daemon/instructions.js';
import { managedSkillsProvision } from '../daemon/managed-skills.js';
import { bundledSkillProvision } from '../daemon/skill-link.js';
import { ConversationStore, migrateLegacySessions } from '../daemon/conversation-store.js';
import { WorkdirUsageStore } from '../daemon/workdir-usage.js';
import { IterateStore } from '../daemon/iterate-store.js';
import { ScheduleStore } from '../daemon/schedule-store.js';
import { ensureReverseCliShim } from '../daemon/reverse-cli-shim.js';
import { gatewayNamespace, remoteHosts } from '../daemon/remote-hosts.js';
import { takeHandover } from '../daemon/handover.js';
import { conversationKey } from '../core/conversation.js';
import { hostsWithConfiguredAgents, refreshPods } from '../daemon/pods.js';
import { backUpForRenames, readAgentRenames, renameAgentsInConfig, setRenamesAside } from '../daemon/agent-renames.js';
import { HistoryStore } from '../history/store.js';
import { importWebuiTranscripts } from '../history/import-webui.js';
import { installDaemonLog } from './log-file.js';
import { mcpSession } from './mcp.js';
import { renderResult } from './reverse.js';
import { legacyConfigDirNote, migrateHostDir } from '../legacy-name.js';
import { detectEnvLocale, type Locale } from '../core/i18n/index.js';
import { tCli } from '../core/i18n/cli.js';

/**
 * `fleetherd start` — default command. Read config -> build platform adapter + agent factory -> start the daemon.
 */
export async function runStart(): Promise<void> {
  // First, so that a config that does not load is still explained in the file. `docker logs` is
  // lost with the container on an update; this copy lives on the config volume (log-file.ts).
  const flushLog = installDaemonLog(path.join(configDir(), 'logs'));
  // The daemon stops through process.exit() (its signal handlers, a normal shutdown), and 'exit'
  // is where the last line still waiting for its newline gets written. The log writes are
  // synchronous, so doing it there is safe.
  process.once('exit', flushLog);
  // Long-running daemon backstop: an occasional network blip (e.g. a transient
  // discord.com TLS drop while sending a reaction) shouldn't crash the whole process.
  // Log and keep running; never exit.
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? reason.stack ?? reason.message : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err.stack ?? err.message);
  });

  // This machine's ~/.talkcode (local agents' workspaces, their skills and instructions) becomes
  // ~/.fleetherd before anything here can create the new one — what every remote host's bootstrap
  // does on connect (remote/connection.ts). Not the config directory, which stays where it is.
  const moved = migrateHostDir(os.homedir());
  if (moved) console.log(`[home] ${moved}`);
  const legacyConfig = legacyConfigDirNote(configDir(), os.homedir());
  if (legacyConfig) console.warn(legacyConfig);

  // Before any host is configured (loadConfigReadingPods may already reach one): what the previous
  // process left running is resumed on the connection the host is first reached by. Native-tools
  // sessions are among it, so the server they run on is set first.
  remoteHosts.serveMcpWith(mcpSession);
  const handover = takeHandover(configDir(), gatewayNamespace());
  if (handover) remoteHosts.expectHandover(handover.hosts);

  // Agent renames first (daemon/agent-renames.ts): config.yaml has to carry the new ids before it is
  // validated, and the stores before anything reads them.
  const renames = readAgentRenames(configDir());
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (renames) {
    backUpForRenames(configDir(), stamp);
    renameAgentsInConfig(renames);
  }
  const cfg = await loadConfigReadingPods();
  const locale: Locale = cfg.locale ?? detectEnvLocale(process.env);
  const socket = resolveSocketPath(cfg);

  // Provision the reverse-CLI shim up front (agent-acp refreshes it per spawn): fail loudly at
  // startup rather than on the agent's first `fleetherd` call.
  ensureReverseCliShim();

  // One adapter per configured platform instance; the daemon drives them all.
  const forbiddenPluginRoots = cfg.agents
    .filter((a) => !a.host)
    .flatMap((a) => [a.cwd, path.join(os.homedir(), '.fleetherd', 'agents', a.id)].filter((p): p is string => Boolean(p)));
  const platforms = await createPlatformAdapters(cfg.platforms, { forbiddenPluginRoots });
  // Conversation state outlives the daemon: the store remembers which agent answers each
  // conversation and, per agent, that agent's own session id (ACP session id / agy conversation id)
  // so a restart resumes it. Only /new forgets any of it.
  const store = new ConversationStore(path.join(configDir(), 'conversations.json'));
  migrateLegacy(cfg, store, locale);
  // How often each directory has been chosen with `/cd`, so the menu leads with the projects this
  // machine actually works in. Separate from the conversation store because it is a fact about the
  // MACHINE, not about one topic — a brand-new conversation gets the benefit of it immediately.
  const workdirUsage = new WorkdirUsageStore(path.join(configDir(), 'workdir-usage.json'));
  // The host table every agent's spawn resolves against, before the factory exists. The Daemon
  // configures them again; that keeps every live connection (RemoteHosts.configure).
  remoteHosts.configure(cfg, socket);
  // Order sets the key order in connect agents' `_meta.fleetherd` (`instructions` before `skills`).
  const provisions = [bundledSkillProvision, agyPluginProvision, instructionsProvision, managedSkillsProvision];
  const agents = createAcpAgentFactory(cfg, socket, store, { provisions });
  // Scheduled tasks: their own file (a task is not a property of a conversation), and a directory
  // of bash-run logs beside it. See daemon/schedule-store.ts for why that file is 0600 and atomic.
  const schedules = {
    store: new ScheduleStore(path.join(configDir(), 'schedules.json')),
    runsDir: path.join(configDir(), 'schedule-runs'),
  };
  if (renames) {
    const conversations = store.renameAgents(renames);
    const tasks = schedules.store.renameAgents(renames);
    setRenamesAside(configDir(), stamp);
    console.log(
      tCli(locale, 'start.renamesApplied', {
        renames: [...renames].map(([a, b]) => `${a} → ${b}`).join(', '),
        conversations,
        tasks,
        stamp,
      })
    );
  }
  const daemon = new Daemon(cfg, platforms, agents, socket, store, workdirUsage, schedules, openHistory(locale), new IterateStore(path.join(configDir(), 'iterate')));
  if (handover) daemon.expectHandover(handover.conversations, handover.inbox, handover.delegation, handover.runs);
  daemon.renderToolsWith((action, data) => {
    const out = renderResult(action, data);
    return [out.stdout, out.stderr].filter(Boolean).join('\n');
  });

  await daemon.run();
  console.log(tCli(locale, 'start.daemonRunning', { socket }));

  // Don't register SIGINT/SIGTERM here: installSignalHandlers inside daemon.run()
  // already handles graceful shutdown (exit codes 130/143, cleanup, re-entrancy guard).
  // A second set here would conflict (double stop / inconsistent exit codes).
}

/**
 * loadConfig, and when that fails on a gateway with hosts, read their pods and try once more.
 *
 * Routing may name an agent a pod declared (`cc@devbox`), which exists only through pods.json
 * (config/pods.ts). Without that file — a new config directory, or one somebody cleaned — the config
 * would not load, and a gateway that does not start cannot be told what is wrong from the chat. The
 * pods are read the way the daemon reads them, with the hosts as config.yaml has them.
 */
async function loadConfigReadingPods(): Promise<Config> {
  const envLocale = detectEnvLocale(process.env);
  try {
    return loadConfig();
  } catch (e) {
    const raw = readRawConfigIfExists();
    const locale: Locale = (raw?.locale as Locale | undefined) ?? envLocale;
    const hosts = z.record(z.string(), HostDefSchema).safeParse(raw?.hosts);
    if (!hosts.success || Object.keys(hosts.data).length === 0) throw e;
    console.warn(tCli(locale, 'start.podsLoadFallback'));
    remoteHosts.configure({ hosts: hosts.data }, defaultSocketPath());
    const read = await refreshPods({
      dir: configDir(),
      hostIds: remoteHosts.ids(),
      host: (id) => remoteHosts.get(id),
      configured: hostsWithConfiguredAgents(raw),
      timeoutMs: 60_000,
    });
    for (const n of read.notes) console.warn(`[pods] ${n}`);
    if (!read.changed) throw e;
    return loadConfig();
  }
}

/**
 * Carry pre-refactor `sessions.json` bindings into `conversations.json`, once.
 *
 * Dropping them would silently restart every in-flight task on upgrade, which is exactly what the
 * "an IM client must not disturb the agent's context" rule forbids. Old keys were
 * `<agentId>:<platform>:<c|t|u>:<rest>`, where a Telegram `rest` may still hold the retired
 * `<chat>:<topic>` composite — split back into channel and thread here.
 *
 * Best-effort and idempotent-ish: entries whose key no longer maps under the CURRENT scope are
 * skipped, and the legacy file is left untouched so a downgrade still finds it.
 */
function migrateLegacy(cfg: ReturnType<typeof loadConfig>, store: ConversationStore, locale: Locale): void {
  const legacy = path.join(configDir(), 'sessions.json');
  const recovered = migrateLegacySessions(legacy, store, ({ platform, marker, rest }) => {
    // Old scope markers: c = per_channel, t = per_thread, u = per_user, plus the shared key.
    if (marker === 'shared') return conversationKey('shared', BLANK);
    if (marker === 'u') {
      return conversationKey('per_user', { ...BLANK, platform, user: rest });
    }
    // c / t both stored the channel id, with a Telegram topic possibly glued on as `<chat>:<topic>`.
    const sep = rest.indexOf(':');
    const channel = sep < 0 ? rest : rest.slice(0, sep);
    const thread = sep < 0 ? undefined : rest.slice(sep + 1) || undefined;
    const ref = {
      ...BLANK,
      platform,
      channel,
      ...(thread != null ? { thread } : {}),
      kind: thread != null ? ('thread' as const) : ('group' as const),
    };
    // Key under the scope now configured, so migrated entries are found by today's lookups.
    return conversationKey(cfg.session.scope, ref);
  });
  if (recovered > 0) {
    console.log(tCli(locale, 'start.migrateLegacySessions', { count: recovered }));
  }
}

/** Placeholder ref fields the key function ignores for the scope in question. */
const BLANK = { platform: '', channel: '', kind: 'group' as const, user: '' };

/**
 * The conversation library, and the one-time fold-in of what the web UI already kept.
 *
 * The import is idempotent per transcript file (`HistoryStore.importSession`), so this runs on
 * every start and only the first one does work. A library that cannot be opened is not fatal:
 * `HistoryStore` logs it once and the daemon runs without history, which is what the recording
 * path's best-effort rule already assumes.
 */
function openHistory(locale: Locale): HistoryStore {
  const store = new HistoryStore(path.join(configDir(), 'history.db'));
  const imported = importWebuiTranscripts(configDir(), store);
  if (imported.imported > 0) {
    console.log(
      tCli(locale, 'start.historyImported', {
        count: imported.imported,
        messages: imported.messages,
      })
    );
  }
  if (imported.failed > 0) {
    console.warn(tCli(locale, 'start.historyImportFailed', { count: imported.failed }));
  }
  return store;
}
