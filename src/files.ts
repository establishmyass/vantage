import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { launch } from './sandbox.ts';

/**
 * Files the user and the bot pass each other live in the workspace. The kernel may not enter it, so every read and
 * write here runs as the agent's user, with exactly the rights the agent itself has.
 */

/** A path inside the workspace, written relative to it. Anything that could climb out is refused. */
export function workspacePath(path: string): string {
  const clean = path.replace(/^\/+/, '');
  if (!clean || clean.includes('\0') || clean.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('That is not a file in the workspace.');
  }
  return clean;
}

function start(dataDir: string, script: string, args: string[]) {
  const { file, args: argv, env, cwd } = launch(dataDir, 'agent', ['sh', '-c', script, 'sh', ...args]);
  return spawn(file, argv, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
}

function finish(child: ReturnType<typeof start>, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.trim() || `Exit code ${code}.`))));
    child.stdin.end(input);
  });
}

/** Never overwrites: a name that is taken gets a number. Returns where it was saved. */
const SAVE = 'mkdir -p "$1" && base=${2%.*} && ext=${2#"$base"} && n=$2 && i=1 && while [ -e "$1/$n" ]; do n="$base-$i$ext"; i=$((i+1)); done && cat > "$1/$n" && printf %s "$1/$n"';

export async function saveUpload(dataDir: string, name: string, data: Buffer, now = new Date()): Promise<string> {
  const safe = name.normalize('NFC').replace(/[^\p{L}\p{N}._\- ()]/gu, '_').replace(/^[.\s]+/, '').slice(-120) || 'file';
  return (await finish(start(dataDir, SAVE, [`uploads/${now.toISOString().slice(0, 10)}`, safe]), data)).toString('utf8');
}

/** The size of a regular file, or undefined if there is none there for the agent to read. */
export async function fileSize(dataDir: string, path: string): Promise<number | undefined> {
  const out = await finish(start(dataDir, '[ -f "$1" ] && [ -r "$1" ] && wc -c < "$1" || true', [workspacePath(path)]));
  return out.length ? Number(out.toString().trim()) : undefined;
}

export const readWorkspaceFile = (dataDir: string, path: string): Promise<Buffer> => finish(start(dataDir, 'exec cat -- "$1"', [workspacePath(path)]));

/** For downloads, which can be larger than is worth holding in memory. */
export function streamWorkspaceFile(dataDir: string, path: string): Readable {
  const child = start(dataDir, 'exec cat -- "$1"', [workspacePath(path)]);
  child.stdin.end();
  return child.stdout;
}

/** Pictures every vision model takes. Anything else is passed as a file the bot can open with its tools. */
export const PICTURES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const MAX_PICTURE = 5_000_000;
export const MAX_UPLOAD = 50_000_000;

export const pictureType = (path: string): string | undefined => PICTURES[/\.[^./]+$/.exec(path.toLowerCase())?.[0] ?? ''];
