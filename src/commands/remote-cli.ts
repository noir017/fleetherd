import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { commandHint, isBridgedCommand } from '../ipc/commands.js';
import { envOf } from '../legacy-name.js';

/**
 * What a `fleetherd` invocation does when it lands on the full Node CLI inside an agent on a host
 * the gateway reaches over ssh.
 *
 * Reverse commands on a host are meant to be the gateway's own CLI, reached through the `fleetherd`
 * shim fleetherd-remote puts first on PATH (remote/shim.go): same parsing, same validation, same
 * output, and nothing to drift. PATH is not dependable, though. codex runs the commands it is asked
 * to run with `bash -lc`, and a login shell re-reads /etc/profile, which rebuilds PATH from the
 * system default — so `fleetherd` becomes whatever the image installed (on uniagent, this CLI). It
 * then looks for a config file that lives on the gateway's machine, not this one, and answers
 * "config not found at ~/.config/fleetherd/config.yaml; run `fleetherd setup` first" — every reverse
 * command from that agent is dead.
 *
 * So an agent's environment decides (FLEETHERD_REMOTE_SOCK, which the host's daemon sets for every
 * process it starts): with it set, this CLI is not the gateway's CLI at all, but a wrapper for the
 * shim. FLEETHERD_REMOTE_CLI names the shim — an absolute path the host's daemon knows and the
 * socket's path does not, since the socket is per gateway and the shim is per version
 * (remote/daemon.go agentEnv) — and argv goes there unchanged.
 *
 * What may go there is what only the gateway can answer: the reverse commands and `mcp` — the same
 * set the gateway's bridge accepts (ipc/commands.ts isBridgedCommand), minus the pages this program
 * renders itself. `help`, `--help` and `--version` are answered here, because they read nothing but
 * this program's own catalog and must keep working when the host's helper is older than the CLI.
 * Everything else is refused HERE, before it leaves the machine: `start` / `setup` / `doctor` are
 * the gateway's own administration, and a login shell must not be able to turn this binary into a
 * way to run them on the gateway.
 */

export type RemoteCliPlan =
  /** Not an agent's shell on a host, or a page this program renders itself: behave as always. */
  | { kind: 'local' }
  /** Hand argv to the host's `fleetherd` shim, which carries it to the gateway. */
  | { kind: 'forward'; shim: string }
  /** Say why not, and exit 2 — the same shape the gateway's bridge uses for a command it turns away. */
  | { kind: 'refuse'; message: string };

/**
 * The invocations answered by the binary itself: its help pages and its version. They need no
 * gateway, so sending them there would only add a way for them to fail.
 */
const SELF_ANSWERED = new Set(['help', '--help', '-h', '--version', '-V']);

/**
 * The commands the gateway runs for itself (cli.ts registers them). On a host they are not
 * merely unknown — they are the gateway's administration, which is why they get their own sentence.
 * A typo (`task-agent`) is just a command that does not exist here.
 */
const MANAGEMENT = new Set(['start', 'setup', 'doctor', 'usage']);

/**
 * The decision, with everything it reads passed in: the CLI calls it with process.argv and
 * process.env, tests call it with whatever they are pinning.
 */
export function planRemoteCli(argv: string[], env: NodeJS.ProcessEnv): RemoteCliPlan {
  if (!envOf('REMOTE_SOCK', env)) return { kind: 'local' };
  const command = argv[0];
  if (!isBridgedCommand(argv)) {
    // Why the binary is not the CLI at all, and the one way to get the CLI back on this machine:
    // the operator's own shell has the same variable set when it was opened from an agent, and
    // "command not found" / "config not found" reads as a broken install instead. Both names are
    // named because a host's daemon sets both (withLegacyNames): unsetting only the current one
    // leaves envOf falling back to the old one, and the command is refused again.
    const set = ['FLEETHERD_REMOTE_SOCK', 'TALKCODE_REMOTE_SOCK'].filter((name) => env[name]);
    const unsets = set.map((name) => `-u ${name}`).join(' ');
    const unset =
      `${set.join(' and ')} ${set.length > 1 ? 'are' : 'is'} set in this environment; ` +
      `to run the full CLI on this machine, unset ${set.length > 1 ? 'both' : 'it'} first: \`env ${unsets} fleetherd …\`.`;
    const hint = commandHint(command ?? '');
    const why =
      command === undefined
        ? 'fleetherd: an agent on a host can run only the reverse commands, `mcp` and `help`; `fleetherd help` lists them.'
        : MANAGEMENT.has(command)
          ? `fleetherd: "${command}" is the gateway's own administration; an agent on a host can run only the reverse commands, \`mcp\` and \`help\` (\`fleetherd help\` lists them).`
          : // The gateway's own wording for a command it turns away, so the two sides say the same thing.
            `fleetherd: "${command}" is not a command an agent can run here; \`fleetherd help\` lists them.`;
    return { kind: 'refuse', message: [why, hint, unset].filter(Boolean).join(' ') };
  }
  if (SELF_ANSWERED.has(command!)) return { kind: 'local' };
  const shim = envOf('REMOTE_CLI', env);
  if (!shim) {
    // A fleetherd-remote older than this CLI: the host's helper predates the variable that says where
    // its shim is. Naming the cause matters — the alternative reading of this state is "the CLI is
    // broken", and nothing on the host can be edited to fix it.
    return {
      kind: 'refuse',
      message:
        'fleetherd: this agent runs on a host reached over ssh, but the fleetherd-remote serving it did not say where its fleetherd command is (FLEETHERD_REMOTE_CLI) — it is older than this CLI. Update the gateway: it installs fleetherd-remote on each host, and the next connection replaces this one.',
    };
  }
  if (!isExecutable(shim)) {
    return {
      kind: 'refuse',
      message: `fleetherd: the fleetherd-remote on this host pointed at ${shim}, which is not there; the gateway reinstalls its helper on the next connection to the host.`,
    };
  }
  return { kind: 'forward', shim };
}

/**
 * Do what `planRemoteCli` decided. `null` means "not a host: carry on as the CLI"; otherwise the
 * process should exit with the returned code, which the caller does.
 */
export async function handOffRemoteCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<number | null> {
  const plan = planRemoteCli(argv, env);
  if (plan.kind === 'local') return null;
  if (plan.kind === 'refuse') {
    process.stderr.write(`${plan.message}\n`);
    return 2;
  }
  return await runShim(plan.shim, argv);
}

/** Run the shim with the descriptors this process was given, and carry its exit code back. */
function runShim(shim: string, argv: string[]): Promise<number> {
  return new Promise((resolve) => {
    // Inherited, not piped: `fleetherd mcp` is a stdio server and `ask` blocks on a person, so the
    // child must own the same stdin and stdout rather than talking to a wrapper that relays.
    const child = spawn(shim, argv, { stdio: 'inherit' });
    // A harness stops a command with a signal. It has to reach the shim, or a killed `mcp` or `ask`
    // leaves the shim waiting on a socket the gateway still thinks is alive.
    const signals: NodeJS.Signals[] =
      process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const relay = (sig: NodeJS.Signals): void => void child.kill(sig);
    for (const sig of signals) process.on(sig, relay);
    let settled = false;
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      for (const sig of signals) process.off(sig, relay);
      resolve(code);
    };
    child.on('error', (e) => {
      process.stderr.write(`fleetherd: cannot run the host's fleetherd command at ${shim}: ${e.message}\n`);
      done(127);
    });
    child.on('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
