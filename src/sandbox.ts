import { spawn } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Inside the container the kernel runs as root (an unprivileged user on the host) and everything the agent starts
 * runs as one of these users. They cannot read the kernel's database, its secrets, or each other's home folders.
 * The ids match the users created in deploy/Containerfile.
 */
export const USERS = { agent: 2001, mcp: 2002, delegate: 2003 } as const;
const WORK_GROUP = 2000;
export type User = keyof typeof USERS;

const isolated = process.getuid?.() === 0;

/** Creates each user's home and the shared workspace. Folders that exist are left alone. */
export function prepareFolders(dataDir: string): void {
  const make = (path: string, mode: number, owner?: number) => {
    if (existsSync(path)) return;
    mkdirSync(path, { recursive: true });
    chmodSync(path, mode);
    if (isolated && owner !== undefined) chownSync(path, owner, WORK_GROUP);
  };
  make(join(dataDir, 'private'), 0o700);
  make(join(dataDir, 'plugins'), 0o755);
  make(join(dataDir, 'home'), 0o755);
  for (const user of Object.keys(USERS) as User[]) make(join(dataDir, 'home', user), 0o700, USERS[user]);
  make(join(dataDir, 'workspace'), 0o2770, USERS.agent);
}

export type Launch = { file: string; args: string[]; env: Record<string, string>; cwd: string };

/** How to start `command` as `user`, sharing the workspace and inheriting nothing from the kernel's environment. */
export function launch(dataDir: string, user: User, command: string[], extraEnv: Record<string, string> = {}): Launch {
  if (!isolated && process.env.VANTAGE_UNSANDBOXED !== '1') {
    throw new Error('Commands only run inside the Vantage container, where they are isolated from the host. To run them as your own user anyway, set VANTAGE_UNSANDBOXED=1.');
  }
  const home = join(dataDir, 'home', user);
  const drop = isolated ? ['setpriv', `--reuid=${USERS[user]}`, `--regid=${WORK_GROUP}`, '--clear-groups', '--no-new-privs'] : [];
  // The kernel itself is not allowed into the workspace, so the switch of user has to come before the switch of folder.
  const enter = ['sh', '-c', 'umask 002; cd "$0" && exec "$@"', join(dataDir, 'workspace')];
  const [file, ...args] = [...drop, ...enter, ...command] as [string, ...string[]];
  return {
    file,
    args,
    cwd: '/',
    env: {
      HOME: home,
      PATH: `${home}/.local/bin:${home}/.npm-global/bin:/usr/local/bin:/usr/bin:/bin`,
      NPM_CONFIG_PREFIX: `${home}/.npm-global`,
      LANG: 'C.UTF-8',
      TERM: 'dumb',
      ...extraEnv,
    },
  };
}

export type Outcome = { output: string; code: number | null; timedOut: boolean };

/** Keeps memory flat when a command prints without end. */
const MAX_CAPTURE = 1_000_000;

/** Runs a command to completion. Stopping or timing out kills everything it started. */
export function run({ file, args, env, cwd }: Launch, { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(file, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const collect = (chunk: string) => {
      output += chunk;
      if (output.length > MAX_CAPTURE) output = `${output.slice(0, MAX_CAPTURE / 4)}\n[…]\n${output.slice(-MAX_CAPTURE / 2)}`;
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
    };
    child.on('error', (error) => { finish(); reject(error); });
    // 'exit', not 'close': a server left running in the background keeps the pipes open, and that is allowed.
    child.on('exit', (code) => {
      finish();
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (signal.aborted) reject(new Error('Stopped by the user.'));
        else resolve({ output: output.trimEnd(), code, timedOut });
      }, 50);
    });
  });
}
