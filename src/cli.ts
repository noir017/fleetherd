#!/usr/bin/env node
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { encode } from '@toon-format/toon';
import { runReverse } from './commands/reverse.js';
import { registerReverseCommand } from './commands/reverse-cli.js';
import { handOffRemoteCli } from './commands/remote-cli.js';
import { newProgram } from './commands/program.js';
import { REVERSE_COMMANDS, helpCommandWords, renderHelpCommand, renderHelpIndex, renderHelpTopic } from './ipc/commands.js';

// Before commander sees anything: inside an agent on a host the gateway reaches over ssh, this
// binary is not the CLI — it is a stand-in for the host's `fleetherd` shim, which carries the command
// back to the gateway (commands/remote-cli.ts says why). Nothing is parsed here, so a command that
// is not the gateway's own never gets far enough to look for a config file on the wrong machine.
const remoteExit = await handOffRemoteCli();
if (remoteExit !== null) process.exit(remoteExit);

// Note: the start path pulls in the heavy koishi + claude agent sdk stack, so it's
// lazy-loaded to keep --help / setup / doctor / reverse commands lightweight to start.
const runStart = () => import('./commands/start.js').then((m) => m.runStart());
// setup and doctor too, though they are cheap to start for a person. What is not cheap is the
// imports they would add to every OTHER run of this binary: doctor reaches the ACP SDK through
// daemon/agent-acp.ts and setup brings @inquirer/prompts, together 110 MB of RSS where a reverse
// command needs 61 (measured 2026-11-15, node 24). An agent on a remote host has each of its
// commands run here, as a process of the gateway's (daemon/remote-hosts.ts runCli), so the
// difference is the gateway's memory, once per command in flight.
const runSetup = () => import('./commands/setup.js').then((m) => m.runSetup());
const runDoctor = (opts: { migrateConfig?: boolean }) => import('./commands/doctor.js').then((m) => m.runDoctor(opts));

// AXI §6: structured error on stdout (not stderr) so an invoking agent can read and act on it.
const printError = (e: unknown): void => console.log(encode({ error: e instanceof Error ? e.message : String(e) }));

/** How long a failed start waits for its output to be read: a reader that has stopped must not keep it. */
const OUTPUT_WAIT_MS = 5_000;

/**
 * What `start` opened before it failed (history, hosts, a platform) would keep the process, and whatever restarts it
 * waits for it to exit. Not before the output is out: process.exit drops what a pipe has not taken yet.
 */
async function exitFailedStart(e: unknown): Promise<never> {
  printError(e);
  const giveUp = performance.now() + OUTPUT_WAIT_MS;
  while (process.stdout.writableLength + process.stderr.writableLength > 0 && performance.now() < giveUp) await sleep(20);
  process.exit(1);
}

/**
 * The real installed version, read from package.json at runtime.
 *
 * This used to be a string literal, and it stopped being true four minor releases ago: a 0.11.0
 * install answered `--version` with `0.2.0`. That is worse than having no flag — it is the first
 * thing you check when a deployment misbehaves, and it sent an investigation of a live daemon after
 * a phantom stale install. The uniagent image even documents the workaround (assert on the
 * installed package.json instead, since --version "will always pass").
 *
 * `createRequire` rather than a JSON import: `../package.json` sits outside rootDir, so importing
 * it would drag the file into the emitted layout and shift dist/cli.js down a directory. This path
 * is correct in both shapes — dist/cli.js and src/cli.ts are each one level below the package root.
 */
const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

const program = newProgram(version);

// Set the override before any subcommand action runs (setup/start/doctor/reverse all read it via configPath()).
program.hook('preAction', (thisCommand) => {
  const file = thisCommand.opts().config as string | undefined;
  if (file) process.env.FLEETHERD_CONFIG_FILE = file;
});

// AXI §6: agents read stdout, not stderr. Commander writes usage/validation errors to stderr by
// default; route them to stdout so the agent that invoked a reverse command can see what went wrong.
program.configureOutput({ writeErr: (str) => process.stdout.write(str) });

// --- Management commands ---
program.command('setup').description('Interactive configuration wizard').action(runSetup);
// doctor is the default: running `fleetherd` with no args shows live state (AXI §8), and being
// read-only it's safe to trigger accidentally — unlike starting a daemon.
program
  .command('doctor', { isDefault: true })
  .description('Run environment self-checks (default when no command is given)')
  .option('--migrate-config', 'rewrite a v0 config file to the v1 `platforms:` map format (backs up to config.yaml.bak first)')
  .action((opts: { migrateConfig?: boolean }) => runDoctor({ migrateConfig: opts.migrateConfig }));
program.command('start').description('Start the daemon').action(() => runStart().catch(exitFailedStart));

// --- Reverse commands (run by the agent in a shell; located by FLEETHERD_TURN_TOKEN) ---
// All derived from the single REVERSE_COMMANDS source, keeping cli, help pages, tools and IPC protocol consistent.
for (const spec of REVERSE_COMMANDS) {
  registerReverseCommand(program, spec, (action) => runReverse(action));
}

// The same commands' native-tool front door: an MCP server on stdio, started by the agent's harness
// because the daemon lists it in every ACP session (see commands/mcp.ts). Hidden — nobody types it —
// and lazy-loaded like `start`, though for a lighter reason: it is spawned once per session.
program
  .command('mcp', { hidden: true })
  .description('MCP server giving an agent session send_file and schedule as tools (started by the daemon)')
  .action(() => import('./commands/mcp.js').then((m) => m.runMcp(version)));

// An ACP agent whose backend is an HTTP API, spawned by the daemon for `harness: custom`:
// `args: [api-agent, antigravity]`. Visible, unlike `mcp`, because this is the command an operator
// writes into config.yaml. Lazy-loaded for the same reason `mcp` is: it is a per-session child.
program
  .command('api-agent <backend>')
  .description('ACP agent backed by an HTTP API (started by the daemon; backends: antigravity, mailbox)')
  .option('--models <ids>', 'antigravity: comma-separated model ids to offer (default: the backend\'s own list)')
  .option('--max-tokens <n>', 'antigravity: per-turn token budget (default: 200000)')
  .option('--url <url>', 'mailbox: the relay\'s base URL (default: $MAILBOX_URL); the token is read from $MAILBOX_TOKEN')
  .option('--pickup-timeout <s>', 'mailbox: seconds a message may wait to be picked up (default: 120)')
  .option('--silence-timeout <s>', 'mailbox: seconds a turn may go without a reply (default: 300)')
  .action((backend: string, opts: { models?: string; maxTokens?: string; url?: string; pickupTimeout?: string; silenceTimeout?: string }) =>
    import('./commands/api-agent.js').then((m) => m.runApiAgent(backend, opts)));

// `help [topic]` replaces commander's implicit `help [command]`: it is where the bundled skill sends an
// agent (see HELP_TOPICS), so it answers by TOPIC — `help schedule` — and `help schedule add` with
// one part of that page. A reverse command's name alone (`help task-read`) is that part of its
// topic's page; any other command falls back to its own flags. `--help` keeps commander's full list
// for humans.
program.helpCommand(false);
program
  .command('help [topic] [command]')
  .description('fleetherd commands by topic (schedule, channels, …); `help <topic> <command>` for one command')
  .action((topic?: string, command?: string) => {
    if (!topic) {
      console.log(renderHelpIndex());
      return;
    }
    if (command !== undefined) {
      const part = renderHelpCommand(topic, command);
      if (part) {
        console.log(part);
        return;
      }
      const words = helpCommandWords(topic);
      console.log(
        encode(
          words.length
            ? { error: `no command or action "${command}" on help topic "${topic}"`, help: `It has: ${words.join(', ')}.` }
            : { error: `no help topic "${topic}"`, help: 'Run `fleetherd help` for the topic list.' }
        )
      );
      process.exitCode = 1;
      return;
    }
    const page = renderHelpTopic(topic);
    if (page) {
      console.log(page);
      return;
    }
    const reverse = REVERSE_COMMANDS.find((c) => c.usage.split(' ')[0] === topic);
    const part = reverse && renderHelpCommand(reverse.topic, topic);
    if (part) {
      console.log(part);
      return;
    }
    const cmd = program.commands.find((c) => c.name() === topic);
    if (cmd) {
      console.log(cmd.helpInformation());
      return;
    }
    console.log(encode({ error: `no help topic or command "${topic}"`, help: 'Run `fleetherd help` for the topic list.' }));
    process.exitCode = 1;
  });

program.parseAsync(process.argv).catch((e) => {
  printError(e);
  const code = e && typeof e === 'object' && 'exitCode' in e && typeof (e as { exitCode: unknown }).exitCode === 'number'
    ? (e as { exitCode: number }).exitCode
    : 1;
  process.exitCode = code;
});
