import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { renderUnicodeCompact } from 'uqr';
import type { AgentState } from './agents.ts';
import { loadConfig } from './config.ts';
import type { Preset } from './providers/index.ts';
import { stepAt, totp, TwoFactor } from './security.ts';
import { Store } from './store.ts';
import { Vault } from './vault.ts';

// The setup questions, asked in the terminal and answered through the same API the web app uses, then the access
// token and the two-step sign-in. `install.sh` runs this at the end, and it can be run again at any time:
//   node src/setup.ts                  the questions, then the sign-in details
//   node src/setup.ts --credentials    only the sign-in details, setting up two-step sign-in if it is not yet
//   node src/setup.ts --new-2fa        a new authenticator key and recovery codes, for a new or lost phone, or to turn it on again
//   node src/setup.ts --no-2fa         turns two-step sign-in off, so the access token alone signs in

const config = loadConfig();
const store = new Store(join(config.dataDir, 'private/vantage.db'), new Vault(config.masterKey));
const twoFactor = new TwoFactor(store);
const flags = process.argv.slice(2);
const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;

let cookie = '';
async function api(method: string, path: string, body: object = {}): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${config.port}/api${path}`, {
    method, headers: { 'content-type': 'application/json', cookie }, ...(method !== 'GET' && { body: JSON.stringify(body) }),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
  return result;
}

/** Whoever can run this on the server needs no second step, so it signs itself in for as long as it runs. */
function signIn(): void {
  const value = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(value).digest('hex');
  store.db.prepare('INSERT INTO logins VALUES (?, ?)').run(hash, Date.now() + 3_600_000);
  process.on('exit', () => store.db.prepare('DELETE FROM logins WHERE hash = ?').run(hash));
  cookie = `vantage_login=${value}`;
}

if (!process.stdin.isTTY && !flags.some((flag) => flag === '--credentials' || flag === '--no-2fa')) {
  console.log('Run this in a terminal: as-vantage podman exec -it vantage node src/setup.ts');
  process.exit(1);
}
let hidden = false;
const screen = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk); done(); } });
const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: screen, terminal: true }) : undefined;
/** Ctrl+C gives up on the sign-in in progress, or else on the questions. */
let giveUp: () => void = () => process.exit(130);
terminal?.on('SIGINT', () => giveUp());
terminal?.on('close', () => process.exit(0));
const ask = (question: string, options?: { signal: AbortSignal }) => terminal!.question(question, options!);

async function choose(title: string, options: [name: string, about: string][]): Promise<number> {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
  options.forEach(([name, about], index) => console.log(`  ${index + 1}  ${name}${about && `\x1b[2m  ${about}\x1b[0m`}`));
  while (true) {
    const answer = (await ask('> [1] ')).trim() || '1';
    if (options[Number(answer) - 1]) return Number(answer) - 1;
    console.log(`Type a number from 1 to ${options.length}.`);
  }
}

async function secret(question: string): Promise<string> {
  process.stdout.write(`${question} (it stays hidden while you type or paste)\n> `);
  hidden = true;
  try {
    return (await ask('')).trim();
  } finally {
    hidden = false;
    console.log();
  }
}

const agentState = async (id: string): Promise<AgentState> => (await api('GET', '/state')).agents.find((agent: AgentState) => agent.id === id);

/** Runs an install or sign-in and passes the terminal through to it. */
async function job(id: string, kind: 'install' | 'login'): Promise<AgentState> {
  await api('POST', `/agents/${id}/${kind}`);
  const asking = new AbortController();
  const leave = giveUp;
  giveUp = () => void api('POST', `/agents/${id}/cancel`).catch(() => {});
  let shown: string[] = [];
  let asked = false;
  while (true) {
    const state = await agentState(id);
    if (!state.job) {
      asking.abort();
      giveUp = leave;
      return state;
    }
    const lines = state.job.output.split('\n').filter(Boolean);
    lines.filter((line) => !shown.includes(line)).forEach((line) => console.log(`  ${line}`));
    shown = lines;
    if (kind === 'login' && lines.length && !asked) {
      asked = true;
      void (async () => {
        while (true) {
          const code = (await ask('If it asks for a code, paste it here and press Enter:\n', { signal: asking.signal })).trim();
          if (code) await api('POST', `/agents/${id}/input`, { text: code });
        }
      })().catch(() => {});
    }
    await sleep(700);
  }
}

async function connectPlan(id: string): Promise<void> {
  let state = await agentState(id);
  if (state.state === 'missing') {
    console.log(`\nInstalling ${state.label}.`);
    state = await job(id, 'install');
  }
  if (state.state === 'signed-out') {
    console.log(`\nSigning in to ${state.label}. Open the link in any browser, or press Ctrl+C to skip this.`);
    state = await job(id, 'login');
  }
  console.log(state.state === 'ready' ? `\n${state.label} is connected.` : `\n${state.label} is not connected. ${state.error ?? ''}`);
}

async function connectKey(preset: Preset): Promise<void> {
  const key = await secret(`API key for ${preset.label}`);
  if (!key) return;
  const { models } = await api('POST', '/connections', { preset: preset.id, key });
  console.log(`${preset.label} is connected, with ${models.length} models.`);
}

async function questions(): Promise<void> {
  signIn();
  const { agents, presets } = await api('GET', '/state') as { agents: AgentState[]; presets: Preset[] };
  const mode = await choose('How much may it do by itself?', [
    ['Full access', 'Nothing waits for you, except decisions only you can make'],
    ['Approve for me', 'A model checks each action. Safe ones go ahead, and you decide the rest'],
    ['Ask before you go', 'Every action waits for your yes. Subscription agents may look at files without asking'],
  ]);
  const persona = await choose('Which personality?', [['Blank slate', 'It forms its own over time'], ['Amadeus', 'Sharp, curious and dry, after the AI in Steins;Gate']]);
  await api('PUT', '/settings', { mode: ['full', 'auto', 'ask'][mode], persona: ['blank', 'amadeus'][persona] });

  while (true) {
    const options = [
      { name: 'Done', about: 'You can always connect more in the web app', run: undefined },
      ...agents.map((agent) => ({ name: agent.plan, about: `through ${agent.label}`, run: () => connectPlan(agent.id) })),
      ...presets.map((preset) => ({ name: preset.label, about: 'with an API key', run: () => connectKey(preset) })),
    ];
    const { run } = options[await choose('Connect a model', options.map(({ name, about }) => [name, about]))]!;
    if (!run) break;
    await run().catch((error: Error) => console.log(`That did not work: ${error.message}`));
  }
}

/** Shows the access token, and sets up two-step sign-in if it is not yet, or anew when asked. */
async function credentials(renew: boolean): Promise<void> {
  console.log(`\n${bold('Your access token')}\n  ${config.accessToken}`);
  if (twoFactor.state === 'off' && !renew) {
    console.log(`\n${bold('Two-step sign-in is off.')} Anyone with this token can sign in, so keep it in a password manager.`);
    console.log('To turn it on: as-vantage podman exec -it vantage node src/setup.ts --new-2fa');
    return footer();
  }
  if (twoFactor.state === 'on' && !renew) {
    console.log(`\n${bold('Two-step sign-in')} is on, with ${twoFactor.recoveryLeft()} unused recovery codes.`);
    console.log('For a new or lost phone: as-vantage podman exec -it vantage node src/setup.ts --new-2fa');
    console.log(`\n${bold('Keep the token in a password manager.')}`);
    return footer();
  }
  if (twoFactor.state === 'on' && terminal && !/^y/i.test(await ask('This replaces the key in your authenticator app and the recovery codes. Go on? [y/N] '))) return;
  const { secret, uri, recovery } = twoFactor.enroll(config.origin ? new URL(config.origin).host : 'server');
  // Light squares on dark whatever the terminal's colours, which is how a QR code has to look.
  const qr = renderUnicodeCompact(uri, { border: 2 }).split('\n').map((line) => `  \x1b[97;40m${line}\x1b[0m`).join('\n');
  console.log(`\n${bold('Two-step sign-in')}\nScan this with an authenticator app, such as 1Password, Google Authenticator or Authy:\n\n${qr}\n`);
  console.log(`Or type in this key: ${secret.match(/.{4}/g)!.join(' ')}`);
  console.log(`\n${bold('Recovery codes')}, each good for one sign-in without the phone:\n${recovery.map((code) => `  ${code}`).join('\n')}`);
  console.log(`\n${bold('Save the token and the recovery codes in a password manager now.')} The codes are not shown again.`);
  while (terminal) {
    const code = (await ask('\nTo check the app is set up, type the 6-digit code it shows: ')).replace(/\s/g, '');
    if ([-1, 0, 1].some((offset) => totp(secret, stepAt(Date.now()) + offset) === code)) {
      console.log('That works. Sign in with the token and a code from the app.');
      break;
    }
    console.log('That is not the code. Check that the phone’s clock is right, or scan again.');
  }
  footer();
}

function footer(): void {
  console.log('\nTo see the token again: as-vantage podman exec -it vantage node src/setup.ts --credentials');
  console.log('The setup questions again: as-vantage podman exec -it vantage node src/setup.ts');
}

if (flags.includes('--no-2fa')) twoFactor.turnOff();
if (!flags.length) await questions();
await credentials(flags.includes('--new-2fa'));
process.exit(0);
