import { Writable } from 'node:stream';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentState } from './agents.ts';
import { loadConfig } from './config.ts';
import type { Preset } from './providers/index.ts';

// The setup questions, asked in the terminal and answered through the same API the web app uses.
// `install.sh` runs this once, and it can be run again at any time.

const { accessToken, port } = loadConfig();
let cookie = '';

async function api(method: string, path: string, body: object = {}): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, headers: { 'content-type': 'application/json', cookie }, ...(method !== 'GET' && { body: JSON.stringify(body) }),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
  cookie ||= response.headers.get('set-cookie')?.split(';')[0] ?? '';
  return result;
}

let hidden = false;
const screen = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk); done(); } });
const terminal = createInterface({ input: process.stdin, output: screen, terminal: true });
/** Ctrl+C gives up on the sign-in in progress, or else on the questions. */
let giveUp: () => void = () => process.exit(130);
terminal.on('SIGINT', () => giveUp());
terminal.on('close', () => process.exit(0));

async function choose(title: string, options: [name: string, about: string][]): Promise<number> {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
  options.forEach(([name, about], index) => console.log(`  ${index + 1}  ${name}${about && `\x1b[2m  ${about}\x1b[0m`}`));
  while (true) {
    const answer = (await terminal.question('> [1] ')).trim() || '1';
    if (options[Number(answer) - 1]) return Number(answer) - 1;
    console.log(`Type a number from 1 to ${options.length}.`);
  }
}

async function secret(question: string): Promise<string> {
  process.stdout.write(`${question} (it stays hidden while you type or paste)\n> `);
  hidden = true;
  try {
    return (await terminal.question('')).trim();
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
          const code = (await terminal.question('If it asks for a code, paste it here and press Enter:\n', { signal: asking.signal })).trim();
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

await api('POST', '/login', { token: accessToken });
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
terminal.close();
