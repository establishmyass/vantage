import { spawn } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lchownSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Inside the container the kernel runs as root (an unprivileged user on the host) and everything the agent starts
 * runs as one of these users. They cannot read the kernel's database, its secrets, or each other's home folders.
 * Chromium has a user of its own, so no MCP server can read its logins, and so does each MCP server, from
 * SERVER_IDS up, so none can read another's keys. The fixed ids match the users created in deploy/Containerfile.
 */
export const USERS = { agent: 2001, mcp: 2002, delegate: 2003, browser: 2004 } as const;
export const SERVER_IDS = 3000;
const WORK_GROUP = 2000;
export type User = keyof typeof USERS;
/** Who a child process runs as: one of the fixed users, or one made for it, with a home of that name. */
export type Account = User | { name: string; uid: number };

const isolated = process.getuid?.() === 0;

const make = (path: string, mode: number, owner?: number) => {
  if (existsSync(path)) return;
  mkdirSync(path, { recursive: true });
  chmodSync(path, mode);
  if (isolated && owner !== undefined) chownSync(path, owner, WORK_GROUP);
};

/** Creates each user's home and the shared workspace. Folders that exist are left alone. */
export function prepareFolders(dataDir: string): void {
  make(join(dataDir, 'private'), 0o700);
  make(join(dataDir, 'plugins'), 0o755);
  make(join(dataDir, 'home'), 0o755);
  for (const user of Object.keys(USERS) as User[]) make(join(dataDir, 'home', user), 0o700, USERS[user]);
  make(join(dataDir, 'workspace'), 0o2770, USERS.agent);
}

/**
 * Moves a folder from one user's home to another's and gives it to that user, if it is there and the new place is
 * free. The kernel may change owners but not look into other users' folders, so it takes each folder before it
 * looks inside, and gives it away once it is done there.
 */
export function moveHome(dataDir: string, from: User, name: string, to: User, newName: string): void {
  const homes = [join(dataDir, 'home', from), join(dataDir, 'home', to)] as const;
  const [source, target] = [join(homes[0], name), join(homes[1], newName)];
  if (!isolated) return void (existsSync(source) && !existsSync(target) && renameSync(source, target));
  const adopt = (path: string, last = true) => {
    if (lstatSync(path).isDirectory()) {
      chownSync(path, 0, WORK_GROUP);
      for (const entry of readdirSync(path)) adopt(join(path, entry));
    }
    if (last) lchownSync(path, USERS[to], WORK_GROUP);
  };
  for (const home of homes) chownSync(home, 0, WORK_GROUP);
  try {
    if (existsSync(source) && !existsSync(target)) {
      // Moving a folder to another parent takes write access to the folder itself, so it changes hands last.
      adopt(source, false);
      renameSync(source, target);
      chownSync(target, USERS[to], WORK_GROUP);
    }
  } finally {
    chownSync(homes[0], USERS[from], WORK_GROUP);
    chownSync(homes[1], USERS[to], WORK_GROUP);
  }
}

export type Launch = { file: string; args: string[]; env: Record<string, string>; cwd: string };

/** How to start `command` as `who`, sharing the workspace and inheriting nothing from the kernel's environment. */
export function launch(dataDir: string, who: Account, command: string[], extraEnv: Record<string, string> = {}): Launch {
  if (!isolated && process.env.VANTAGE_UNSANDBOXED !== '1') {
    throw new Error('Commands only run inside the Vantage container, where they are isolated from the host. To run them as your own user anyway, set VANTAGE_UNSANDBOXED=1.');
  }
  const [uid, home] = typeof who === 'string' ? [USERS[who], join(dataDir, 'home', who)] : [who.uid, join(dataDir, 'home', who.name)];
  if (typeof who !== 'string') make(home, 0o700, uid);
  const drop = isolated ? ['setpriv', `--reuid=${uid}`, `--regid=${WORK_GROUP}`, '--clear-groups', '--no-new-privs'] : [];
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

export type Outcome = { output: string; code: number | null };

/** Keeps memory flat when a command prints without end. */
const MAX_CAPTURE = 1_000_000;

/** Runs a command for as long as it takes. Aborting kills everything it started. */
export function run({ file, args, env, cwd }: Launch, { signal, onOutput }: { signal: AbortSignal; onOutput?: (soFar: string) => void }): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(file, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk: string) => {
      output += chunk;
      if (output.length > MAX_CAPTURE) output = `${output.slice(0, MAX_CAPTURE / 4)}\n[…]\n${output.slice(-MAX_CAPTURE / 2)}`;
      onOutput?.(output);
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
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', (error) => { signal.removeEventListener('abort', kill); reject(error); });
    // 'exit', not 'close': a server left running in the background keeps the pipes open, and that is allowed.
    child.on('exit', (code) => {
      signal.removeEventListener('abort', kill);
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (signal.aborted) reject(new Error(signal.reason?.name === 'TimeoutError' ? 'It took too long.' : 'Stopped by the user.'));
        else resolve({ output: output.trimEnd(), code });
      }, 50);
    });
  });
}
