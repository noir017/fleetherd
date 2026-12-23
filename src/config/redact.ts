/**
 * What must not reach the daemon's log or an agent: the values this config took from the
 * environment, and the shapes a credential has in a URL. HTTP clients put the whole URL into their
 * errors (`fetch https://api.telegram.org/bot<token>/sendMessage failed`), so a failed send would
 * otherwise print the token.
 */

const MASK = '***';
/** Shorter than this, a value is as likely to be a word that belongs in the log. */
const MIN_LENGTH = 8;

/** Every pattern starts at a literal (`/bot`, `://`, `?`), so a long line with none of them costs one scan. */
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/bot\d+(?::|%3A)[\w-]+/gi, '/bot<token>'],
  [/:\/\/[^\s/?#:"'`<>\\]*:[^\s/?#"'`<>\\]*@/g, `://${MASK}@`],
  [/([?&][\w.-]*(?:token|key|secret)=)[^\s&#"'`<>)\\]+/gi, `$1${MASK}`],
];

/** Values that are settings rather than secrets, and that the log would be unreadable without. */
const PLAIN: readonly RegExp[] = [
  // Numbers, ids, IPv4 addresses, port lists.
  /^[\d\s.,:/_+-]+$/,
  // URLs. One carrying a credential is the patterns' to mask.
  /^[a-z][a-z0-9+.-]*:\/\//i,
  // `gw.example.com`, `me@gw.example.com:22`, `192.0.2.1:80`, `redis:6379`. Lower case only: a
  // Discord token or a JWT is dotted too.
  /^(?:[\w.+-]+@)?(?:[a-z0-9-]+\.)+(?:[a-z]{2,24}|\d{1,3})(?::\d+)?$/,
  /^[a-z][a-z0-9-]*:\d+$/,
  // Paths.
  /^(?:~|\.{1,2})\/|^\/(?:[a-z]{2,}|Users|Volumes)\/|^[A-Za-z]:\\/,
];

/** Whether a value from the environment is masked wherever it appears. */
export function isSecretValue(value: string): boolean {
  return value.length >= MIN_LENGTH && !PLAIN.some((p) => p.test(value));
}

export class SecretTable {
  private readonly values = new Set<string>();
  /** Longest first, so a value that contains another is masked whole. */
  private ordered: string[] = [];

  /**
   * Values are only ever added: after a `/reload` the platform adapters go on using the old token
   * until the daemon restarts, so it stays as secret as the new one.
   */
  add(values: Iterable<string | undefined>): void {
    for (const value of values) {
      // The log is written by the line, so a key that spans lines (`\n` written out, in `.env`) is
      // known by each of them too.
      for (const v of new Set([value ?? '', ...(value ?? '').split(/\r?\n|\\n/)])) {
        if (!isSecretValue(v) || v.startsWith('-----')) continue;
        this.values.add(v);
        this.values.add(encodeURIComponent(v));
      }
    }
    this.ordered = [...this.values].sort((a, b) => b.length - a.length);
  }

  readonly redact = (text: string): string => {
    let out = text;
    for (const v of this.ordered) if (out.includes(v)) out = out.replaceAll(v, MASK);
    for (const [pattern, mask] of PATTERNS) out = out.replace(pattern, mask);
    return out;
  };
}

/** The running process's table, filled by readConfig (load.ts) at startup and on every reload. */
export const secrets = new SecretTable();

/** `env`, noting in `read` every value looked up in it: what `${VAR}` expansion put into the config. */
export function recordingReads(env: NodeJS.ProcessEnv, read: Set<string | undefined>): NodeJS.ProcessEnv {
  return new Proxy(env, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver) as string | undefined;
      read.add(value);
      return value;
    },
  });
}
