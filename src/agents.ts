import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { errorText, log } from './log.ts';
import { takePictures } from './pictures.ts';
import { ProviderError } from './providers/errors.ts';
import { launch, run } from './sandbox.ts';
import type { Store } from './store.ts';
import type { Picture } from './types.ts';

/**
 * Other vendors' agents, driven over the Agent Client Protocol. Each one is its vendor's own unmodified program,
 * signed in by the user through that vendor's own sign-in, so a subscription is used the way its vendor allows.
 * Vantage never reads or stores those credentials. See ARCHITECTURE.md.
 */
type Spec = {
  label: string;
  plan: string;
  /** Present on the agent's PATH once it is installed. */
  needs: string[];
  start: string;
  install: string;
  login: string;
  /** The value of the agent's own "mode" option in which it asks before acting. Vantage then answers for the user. */
  asks?: string;
  /** Prints JSON to read usage from, for agents that do not report it over the protocol. */
  usage?: { command: string; read: (output: unknown) => Pool[] | Promise<Pool[]> };
};

// Claude Code puts its program in place with an install script, which newer npm versions only run when told to.
const npm = (...packages: string[]) => `npm install --global --no-fund --no-audit --no-update-notifier --allow-scripts=@anthropic-ai/claude-code ${packages.map((name) => `${name}@latest`).join(' ')}`;

export const AGENTS: Record<string, Spec> = {
  claude: {
    label: 'Claude Code', plan: 'Claude plan',
    needs: ['claude', 'claude-agent-acp'],
    start: 'CLAUDE_CODE_EXECUTABLE="$(command -v claude)" exec claude-agent-acp',
    install: npm('@anthropic-ai/claude-code', '@agentclientprotocol/claude-agent-acp'),
    login: 'claude auth login --claudeai',
    // Read as the agent's own user, which only reads. Vantage never writes the file or refreshes the login.
    usage: { command: 'cat "$HOME/.claude/.credentials.json"', read: claudeUsage },
    asks: 'default',
  },
  codex: {
    label: 'Codex', plan: 'ChatGPT plan',
    needs: ['codex', 'codex-acp'],
    start: 'CODEX_PATH="$(command -v codex)" exec codex-acp',
    install: npm('@openai/codex', '@agentclientprotocol/codex-acp'),
    login: 'codex login --device-auth',
    asks: 'read-only',
  },
  grok: {
    label: 'Grok Build', plan: 'SuperGrok or X Premium plan',
    needs: ['grok'],
    start: 'exec grok agent stdio',
    install: npm('@xai-official/grok'),
    login: 'grok login --device-auth',
    usage: { command: 'grok usage --json', read: grokUsage },
  },
  agy: {
    label: 'Antigravity', plan: 'Google AI plan',
    needs: ['agy'],
    start: 'exec agy acp',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    login: 'agy acp --login',
    asks: 'default',
    usage: { command: 'agy usage --output-format json', read: antigravityUsage },
  },
};

const PREFIX = 'agent:';
export const agentOf = (connectionId: string): string | undefined =>
  (connectionId.startsWith(PREFIX) && connectionId.slice(PREFIX.length) in AGENTS ? connectionId.slice(PREFIX.length) : undefined);
export const connectionOf = (agent: string): string => PREFIX + agent;

export type Meter = { label: string; usedPercent: number; resetsAt: number | null };
export type Pool = { label: string; meters: Meter[] };
export type AgentModel = { id: string; name: string; description: string };
export type AgentState = {
  id: string; label: string; plan: string;
  state: 'missing' | 'signed-out' | 'ready';
  error?: string;
  models: AgentModel[];
  quota: Pool[];
  checkedAt: number;
  /** An install or sign-in in progress, with what its program has printed so far. */
  job?: { kind: 'install' | 'login'; output: string };
};

const percent = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined);
/** A reset time of zero or 1970 means "none scheduled". */
const time = (value: unknown): number | null => {
  const at = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
};

export function acpUsage(status: unknown): Pool[] {
  const pools = (status as Partial<acp.QuotaStatusResponse> | undefined)?.pools ?? [];
  return pools.flatMap((pool) => {
    const meters = (pool.meters ?? []).flatMap((meter): Meter[] => {
      const usedPercent = percent(meter.usedPercent ?? (meter.limit ? ((meter.used ?? 0) / meter.limit) * 100 : undefined));
      return usedPercent === undefined ? [] : [{ label: meter.label ?? windowName(meter.window) ?? meter.meterId, usedPercent, resetsAt: time(meter.resetsAt) }];
    });
    return meters.length ? [{ label: pool.label ?? pool.poolId, meters }] : [];
  });
}

function windowName(window: string | null | undefined): string | undefined {
  const [, days, hours] = /^P(?:(\d+)D)?(?:T(\d+)H)?$/.exec(window ?? '') ?? [];
  if (days === '7') return 'Weekly limit';
  if (days === '1' || hours === '24') return 'Daily limit';
  if (days) return `${days}-day limit`;
  return hours ? `${hours}-hour limit` : undefined;
}

/**
 * Claude reports usage to the signed-in program only, so ask as it does: with its login, at the address it uses.
 * After Orca (github.com/stablyai/orca). An expired login shows nothing until Claude Code next renews it.
 */
export async function claudeUsage(output: unknown): Promise<Pool[]> {
  const login = (output as { claudeAiOauth?: { accessToken?: string; expiresAt?: number; subscriptionType?: string } } | null)?.claudeAiOauth;
  if (!login?.accessToken || (login.expiresAt ?? Infinity) < Date.now()) return [];
  const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: { authorization: `Bearer ${login.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': 'claude-code/2.1.0' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Claude's usage page answered ${response.status}.`);
  type Window = { utilization?: number; used_percentage?: number; resets_at?: string | number } | null;
  const reply = await response.json() as Record<string, Window> & { limits?: { kind?: string; percent?: number; resets_at?: string | number; scope?: { model?: { display_name?: string } } }[] };
  const meter = (label: string, window: Window | undefined): Meter[] => {
    const usedPercent = percent(window?.utilization ?? window?.used_percentage);
    return usedPercent === undefined ? [] : [{ label, usedPercent, resetsAt: time(window?.resets_at) }];
  };
  const models = (reply.limits ?? []).filter((limit) => limit.kind === 'weekly_scoped' && limit.scope?.model?.display_name)
    .flatMap((limit) => meter(`Weekly, ${limit.scope!.model!.display_name}`, { used_percentage: limit.percent, resets_at: limit.resets_at }));
  const meters = [
    ...meter('5-hour limit', reply.five_hour),
    ...meter('Weekly limit', reply.seven_day),
    ...(models.length ? models : [...meter('Weekly, Opus', reply.seven_day_opus), ...meter('Weekly, Sonnet', reply.seven_day_sonnet)]),
  ];
  const plan = login.subscriptionType ? `Claude ${login.subscriptionType[0]!.toUpperCase()}${login.subscriptionType.slice(1)}` : 'Claude plan';
  return meters.length ? [{ label: plan, meters }] : [];
}

export function grokUsage(output: unknown): Pool[] {
  const reply = output as { status?: string; plan?: string; period?: string; usedPercent?: number; resetsAt?: unknown } | null;
  const usedPercent = percent(reply?.usedPercent);
  if (reply?.status !== 'ok' || usedPercent === undefined) return [];
  const period = reply.period ? `${reply.period[0]!.toUpperCase()}${reply.period.slice(1)} limit` : 'Limit';
  return [{ label: reply.plan ?? 'Plan usage', meters: [{ label: period, usedPercent, resetsAt: time(reply.resetsAt) }] }];
}

export function antigravityUsage(output: unknown): Pool[] {
  type Bucket = { name?: string; window?: string; remaining_fraction?: number; reset_time?: string; disabled?: boolean };
  const reply = output as { status?: string; command?: { name?: string; data?: { groups?: { name?: string; buckets?: Bucket[] }[] } } } | null;
  if (reply?.status !== 'SUCCESS' || reply.command?.name !== 'usage') return [];
  return (reply.command.data?.groups ?? []).flatMap((group) => {
    const meters = (group.buckets ?? []).flatMap((bucket): Meter[] => {
      const left = percent(typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction * 100 : undefined);
      const label = bucket.window === '5h' ? '5-hour limit' : bucket.window === 'weekly' ? 'Weekly limit' : bucket.window === 'daily' ? 'Daily limit' : bucket.name ?? 'Limit';
      return left === undefined || bucket.disabled ? [] : [{ label, usedPercent: Math.round(100 - left), resetsAt: time(bucket.reset_time) }];
    });
    return meters.length ? [{ label: group.name ?? 'Plan usage', meters }] : [];
  });
}

/** What an agent tells us during a turn, and the one thing it asks. */
export type Listener = {
  text(kind: 'text' | 'thinking', text: string): void;
  call(call: AgentCall): void;
  /** `signal` ends with the turn, after which nobody needs the answer. */
  allow(call: AgentCall, signal: AbortSignal): Promise<boolean>;
};
export type AgentCall = {
  id: string; name: string; title: string; input: Record<string, unknown>;
  /** One of Vantage's own tools, which asks for permission itself when it runs. */
  ours: boolean;
  output: string;
  images: Picture[];
  state: 'open' | 'done' | 'failed';
};

type Live = { context: acp.ClientContext; init: acp.InitializeResponse; child: ChildProcess; closed: boolean; quota: Pool[]; busy: number; usedAt: number };
export type McpEndpoint = { url: string; token: string };
export type ChatOptions = { model?: string; system: string; mcp?: McpEndpoint; resume?: string };

const SIGNED_OUT = -32000;
const QUOTA = -32003;
const IDLE_MS = 5 * 60_000;
const START_MS = 120_000;
const CANCEL_MS = 10_000;
const FRESH_MS = 60_000;

class SignedOut extends ProviderError {}

/** One conversation held by an agent. */
export class AgentChat {
  readonly id: string;
  readonly agent: string;
  /** False when the agent has no slot for a system prompt, so it has to be part of the first message. */
  readonly tookSystem: boolean;
  listener: Listener | undefined;
  calls = new Map<string, AgentCall>();
  turn = new AbortController();
  ended = () => {};
  #live: Live;
  #config: acp.SessionConfigOption[];

  constructor(agent: string, id: string, live: Live, config: acp.SessionConfigOption[], tookSystem: boolean) {
    this.agent = agent;
    this.id = id;
    this.tookSystem = tookSystem;
    this.#live = live;
    this.#config = config;
  }

  get open(): boolean {
    return !this.#live.closed;
  }

  get models(): AgentModel[] {
    const option = this.#config.find((item) => item.category === 'model' || item.id === 'model');
    if (option?.type !== 'select') return [];
    return option.options.flatMap((item) => ('options' in item ? item.options : [item]))
      .map((item) => ({ id: item.value, name: item.name, description: item.description ?? '' }));
  }

  async set(id: 'mode' | 'model', value: string): Promise<void> {
    const option = this.#config.find((item) => item.category === id || item.id === id);
    if (option?.currentValue === value) return;
    const { configOptions } = await this.#live.context.request(acp.methods.agent.session.setConfigOption, { sessionId: this.id, configId: option?.id ?? id, value });
    this.#config = configOptions;
    const now = configOptions.find((item) => item.id === (option?.id ?? id))?.currentValue;
    if (now !== value) throw new Error(`${AGENTS[this.agent]!.label} did not accept ${id} "${value}".`);
  }

  /** Resolves when the agent has finished its turn. Permission requests keep it open for as long as they take. */
  async prompt(text: string, signal: AbortSignal, listener: Listener): Promise<acp.PromptResponse> {
    signal.throwIfAborted();
    this.listener = listener;
    this.turn = new AbortController();
    this.calls.clear();
    this.#live.busy++;
    const cancel = () => void this.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await this.#live.context.request(acp.methods.agent.session.prompt, { sessionId: this.id, prompt: [{ type: 'text', text }] });
    } catch (error) {
      throw explain(this.agent, error, this.open);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.turn.abort();
      this.listener = undefined;
      this.#live.busy--;
      this.#live.usedAt = Date.now();
    }
  }

  /** Asks the agent to stop its turn, and stops the agent itself if it does not listen. */
  async cancel(): Promise<void> {
    const { listener } = this;
    this.turn.abort();
    await this.#live.context.notify(acp.methods.agent.session.cancel, { sessionId: this.id }).catch(() => {});
    await sleep(CANCEL_MS, undefined, { ref: false });
    if (listener && this.listener === listener) kill(this.#live.child);
  }

  /** Adds a message to the turn in progress. False when the agent cannot do that, or has just finished. */
  async steer(text: string): Promise<boolean> {
    if (!(this.#live.init._meta?.steering as { supported?: boolean } | undefined)?.supported || !this.listener) return false;
    const reply = await this.#live.context.request<{ outcome?: string }>('_session/steering', {
      sessionId: this.id, prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } },
    }).catch(() => undefined);
    return reply?.outcome === 'injected';
  }

  async close(): Promise<void> {
    this.ended();
    if (this.#live.init.agentCapabilities?.sessionCapabilities?.close) {
      await this.#live.context.request(acp.methods.agent.session.close, { sessionId: this.id }).catch(() => {});
    }
  }
}

function kill(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Turns a protocol error into one the run loop knows how to handle. */
function explain(agent: string, error: unknown, open: boolean): Error {
  const { label } = AGENTS[agent]!;
  if (error instanceof acp.RequestError) {
    const data = error.data as { resetsAt?: unknown; message?: unknown; details?: unknown } | undefined;
    if (error.code === SIGNED_OUT) return new SignedOut(`${label} is not signed in. Sign in from Settings, under Models.`, false);
    if (error.code === QUOTA) {
      const at = time(data?.resetsAt);
      return new ProviderError(`Your ${AGENTS[agent]!.plan} has reached its limit.`, at !== null, at === null ? undefined : Math.max(at - Date.now(), 0) + 1000, true);
    }
    const detail = [data?.message, data?.details].find((item) => typeof item === 'string') ?? error.message;
    if (open) return new ProviderError(`${label}: ${detail}`, false);
  }
  return open ? (error as Error) : new ProviderError(`${label} stopped unexpectedly.`, true);
}

function toCall(update: Partial<acp.ToolCallUpdate> & { toolCallId: string }, known: AgentCall | undefined): AgentCall {
  const meta = (update._meta ?? {}) as { is_mcp_tool_call?: boolean; claudeCode?: { toolName?: string } };
  const raw = (update.rawInput && typeof update.rawInput === 'object' && Object.keys(update.rawInput).length ? update.rawInput : undefined) as Record<string, unknown> | undefined;
  // Codex calls every tool from an MCP server "execute" and names the real one inside.
  const mcp = meta.is_mcp_tool_call === true && typeof raw?.server === 'string' && typeof raw.tool === 'string' ? `mcp__${raw.server}__${raw.tool}` : undefined;
  const input = (mcp ? raw!.arguments ?? {} : raw ?? known?.input ?? {}) as Record<string, unknown>;
  const name = mcp ?? update.name ?? meta.claudeCode?.toolName ?? known?.name ?? update.kind ?? 'tool';
  // Only fields the agent's own program fills in count here. A title can quote the model, so it proves nothing.
  const ours = known?.ours || name.startsWith('mcp__vantage__');
  const pictures: Picture[] = [];
  const content = takePictures(update.content ?? [], pictures) as acp.ToolCallContent[];
  const said = content.flatMap((part) =>
    part.type === 'content' && part.content.type === 'text' ? [part.content.text]
    : part.type === 'diff' ? [`${part.path}\n${(part.oldText ?? '').split('\n').map((line) => `- ${line}`).join('\n')}\n${part.newText.split('\n').map((line) => `+ ${line}`).join('\n')}`]
    : []).join('\n');
  // An agent may report the same pictures in both places.
  const rawPictures: Picture[] = [];
  const raws = takePictures(update.rawOutput, rawPictures);
  const result = raws === undefined || raws === null ? '' : typeof raws === 'string' ? raws : JSON.stringify(raws, null, 2);
  const images = rawPictures.length ? rawPictures : pictures;
  const stream = (update._meta as { terminal_output_delta?: { data?: string }; terminal_output?: { data?: string } } | undefined);
  const streamed = stream?.terminal_output_delta?.data !== undefined ? (known?.output ?? '') + stream.terminal_output_delta.data : stream?.terminal_output?.data;
  return {
    id: update.toolCallId, name, ours, input,
    title: update.title ?? known?.title ?? name,
    output: streamed ?? (result || said || known?.output || ''),
    images: images.length ? images : known?.images ?? [],
    state: update.status === 'completed' ? 'done' : update.status === 'failed' ? 'failed' : known?.state ?? 'open',
  };
}

/** Installs, signs in, starts and watches the agents. Each one that is in use is a single process. */
export class Agents {
  readonly events = new EventEmitter<{ changed: [] }>().setMaxListeners(0);
  #dataDir: string;
  #store: Store;
  #specs: Record<string, Spec>;
  #states = new Map<string, AgentState>();
  #live = new Map<string, Promise<Live>>();
  #chats = new Map<string, AgentChat>();
  #checks = new Map<string, Promise<void>>();
  #jobs = new Map<string, ChildProcess>();
  #timer: NodeJS.Timeout;

  constructor(dataDir: string, store: Store, specs = AGENTS) {
    this.#dataDir = dataDir;
    this.#store = store;
    this.#specs = specs;
    const saved = JSON.parse(store.setting('agents') ?? '{}') as Record<string, AgentState>;
    for (const [id, { label, plan }] of Object.entries(specs)) {
      this.#states.set(id, { state: 'missing', models: [], quota: [], checkedAt: 0, ...saved[id], id, label, plan });
    }
    this.#timer = setInterval(() => this.#closeIdle(), 60_000).unref();
  }

  states(): AgentState[] {
    return [...this.#states.values()];
  }

  state(id: string): AgentState {
    const state = this.#states.get(id);
    if (!state) throw new Error('There is no such agent.');
    return state;
  }

  #update(id: string, change: Partial<AgentState>): void {
    const next = { ...this.state(id), ...change };
    this.#states.set(id, next);
    this.#store.setSetting('agents', JSON.stringify(Object.fromEntries(this.states().map(({ job: _, ...state }) => [state.id, state]))));
    this.events.emit('changed');
  }

  /** Looks again at what is installed, signed in, on offer and used up. Never throws: the result is in `state`. */
  check(id: string, force = false): Promise<void> {
    const running = this.#checks.get(id);
    if (running) return running;
    if (!force && Date.now() - this.state(id).checkedAt < FRESH_MS) return Promise.resolve();
    const check = this.#check(id).catch((error) => this.#update(id, { error: errorText(error), checkedAt: Date.now() })).finally(() => this.#checks.delete(id));
    this.#checks.set(id, check);
    return check;
  }

  /** Reads the quota again, through the process that is already running if there is one. */
  async refresh(id: string): Promise<void> {
    const { state, checkedAt } = this.state(id);
    if (state !== 'ready' || Date.now() - checkedAt < FRESH_MS) return;
    const live = await this.#live.get(id)?.catch(() => undefined);
    const quota = live && await this.#quota(this.#specs[id]!, live).catch(() => []);
    if (quota?.length) this.#update(id, { quota, checkedAt: Date.now() });
    else await this.check(id);
  }

  async #check(id: string): Promise<void> {
    const spec = this.#specs[id]!;
    if (!(await this.#installed(spec))) return this.#update(id, { state: 'missing', models: [], quota: [], error: undefined, checkedAt: Date.now() });
    let live: Live;
    let chat: AgentChat;
    try {
      live = await this.#connect(id);
      chat = await this.open(id, { system: '' });
    } catch (error) {
      if (!(error instanceof SignedOut)) throw error;
      return this.#update(id, { state: 'signed-out', quota: [], error: undefined, checkedAt: Date.now() });
    }
    const status = live.init.agentCapabilities?.auth?.status
      ? await live.context.request(acp.methods.agent.auth.status, {}).catch(() => undefined) : undefined;
    if (status?.state === 'unauthenticated') {
      await chat.close();
      return this.#update(id, { state: 'signed-out', quota: [], error: undefined, checkedAt: Date.now() });
    }
    const listed = (live.init._meta?.modelState as { availableModels?: { modelId: string; name?: string; description?: string }[] } | undefined)?.availableModels ?? [];
    const models = chat.models.length ? chat.models : listed.map((model) => ({ id: model.modelId, name: model.name ?? model.modelId, description: model.description ?? '' }));
    const quota = await this.#quota(spec, live).catch((error) => { log('warn', 'agent.quota_failed', { agent: id, error: errorText(error) }); return undefined; });
    await chat.close();
    this.#update(id, { state: 'ready', models, quota: quota?.length ? quota : live.quota, error: undefined, checkedAt: Date.now() });
  }

  async #installed(spec: Spec): Promise<boolean> {
    const { code } = await run(launch(this.#dataDir, 'delegate', ['sh', '-c', 'for name in "$@"; do command -v "$name" >/dev/null || exit 1; done', 'sh', ...spec.needs]), { signal: AbortSignal.timeout(20_000) });
    return code === 0;
  }

  /** The program's own read first, which works before any conversation. Then what it reports over the protocol. */
  async #quota(spec: Spec, live: Live): Promise<Pool[]> {
    const pools = spec.usage
      ? await this.#readUsage(spec.usage).catch((error) => { log('warn', 'agent.usage_failed', { agent: spec.label, error: errorText(error) }); return []; })
      : [];
    if (pools.length || !live.init.agentCapabilities?.quota) return pools;
    return acpUsage(await live.context.request(acp.methods.agent.quota.status, {}));
  }

  async #readUsage(usage: NonNullable<Spec['usage']>): Promise<Pool[]> {
    const { output, code } = await run(launch(this.#dataDir, 'delegate', ['sh', '-c', `${usage.command} 2>/dev/null`], { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }), { signal: AbortSignal.timeout(30_000) });
    if (code !== 0) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch {
      // The error would quote the output, which may hold a login.
      throw new Error('The usage was not readable.');
    }
    return await usage.read(parsed);
  }

  /** Starts or resumes a conversation. It always runs in the agent's own "ask first" mode. */
  async open(id: string, { model, system, mcp, resume }: ChatOptions): Promise<AgentChat> {
    const live = await this.#connect(id);
    const { sessionCapabilities, loadSession } = live.init.agentCapabilities ?? {};
    const request = {
      cwd: `${this.#dataDir}/workspace`,
      mcpServers: mcp ? [{ type: 'http' as const, name: 'vantage', url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }] : [],
      ...(system && sessionCapabilities?.systemPrompt && { systemPrompt: { mode: 'append', content: [{ type: 'text' as const, text: system }] } }),
    };
    try {
      live.busy++;
      const reply = !resume ? await live.context.request(acp.methods.agent.session.new, request)
        : sessionCapabilities?.resume ? await live.context.request(acp.methods.agent.session.resume, { ...request, sessionId: resume })
        : loadSession ? await live.context.request(acp.methods.agent.session.load, { ...request, sessionId: resume })
        : undefined;
      if (!reply) throw new Error(`${this.#specs[id]!.label} cannot reopen a conversation.`);
      const chat = new AgentChat(id, resume ?? (reply as acp.NewSessionResponse).sessionId, live, (reply as acp.NewSessionResponse).configOptions ?? [], !!sessionCapabilities?.systemPrompt);
      this.#chats.set(`${id} ${chat.id}`, chat);
      chat.ended = () => void this.#chats.delete(`${id} ${chat.id}`);
      const { asks } = this.#specs[id]!;
      if (asks) await chat.set('mode', asks);
      if (model) await chat.set('model', model);
      return chat;
    } catch (error) {
      const problem = explain(id, error, !live.closed);
      if (problem instanceof SignedOut) this.#update(id, { state: 'signed-out', quota: [] });
      throw problem;
    } finally {
      live.busy--;
      live.usedAt = Date.now();
    }
  }

  #connect(id: string): Promise<Live> {
    const known = this.#live.get(id);
    if (known) return known;
    const drop = () => { if (this.#live.get(id) === starting) this.#live.delete(id); };
    const starting = this.#start(id, drop);
    this.#live.set(id, starting);
    starting.catch(drop);
    return starting;
  }

  async #start(id: string, drop: () => void): Promise<Live> {
    const spec = this.#specs[id]!;
    const { file, args, env, cwd } = launch(this.#dataDir, 'delegate', ['sh', '-c', spec.start], { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    const child = spawn(file, args, { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {});
    const chat = (sessionId: string) => this.#chats.get(`${id} ${sessionId}`);
    const live: Partial<Live> = { child, closed: false, quota: [], busy: 0, usedAt: Date.now() };
    const gone = new Promise<never>((_, reject) => {
      // Its output ending is the first sign of a crash, ahead of the exit itself and of any request failing over it.
      const end = () => {
        if (live.closed) return;
        live.closed = true;
        kill(child);
        drop();
        for (const [key, chat] of this.#chats) if (chat.agent === id && !chat.open) this.#chats.delete(key);
        reject(new ProviderError(`${spec.label} stopped unexpectedly.`, true));
      };
      child.stdout.once('end', end);
      child.once('error', end);
      child.once('exit', end);
    });
    gone.catch(() => {});
    const connection = acp.client({ name: 'vantage' })
      .onNotification(acp.methods.client.session.update, ({ params }) => receive(chat(params.sessionId), params.update))
      .onNotification(acp.methods.client.quota.statusUpdate, ({ params }) => {
        const quota = acpUsage(params);
        live.quota = quota;
        if (quota.length) this.#update(id, { quota, checkedAt: Date.now() });
      })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => permit(chat(params.sessionId), params))
      .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
    try {
      live.context = connection.agent;
      live.init = await Promise.race([
        connection.agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'vantage', version: '1' } }),
        gone,
        sleep(START_MS, undefined, { ref: false }).then(() => { throw new ProviderError(`${spec.label} did not start.`, true); }),
      ]);
    } catch (error) {
      kill(child);
      throw error;
    }
    log('info', 'agent.started', { agent: id });
    return live as Live;
  }

  #closeIdle(): void {
    for (const [id, starting] of this.#live) {
      void starting.then((live) => {
        if (live.busy || Date.now() - live.usedAt < IDLE_MS || this.#live.get(id) !== starting) return;
        this.#live.delete(id);
        kill(live.child);
      }, () => {});
    }
  }

  // Installing and signing in both run the vendor's own program and show what it prints.

  startJob(id: string, kind: 'install' | 'login'): void {
    const spec = this.#specs[this.state(id).id]!;
    this.stopJob(id);
    const command = kind === 'install' ? spec.install : spec.login;
    // A terminal of its own: sign-in programs refuse to prompt without one. Wide, so a long link stays on one line.
    const { file, args, env, cwd } = launch(this.#dataDir, 'delegate', ['script', '-qfec', `stty cols 2000 -echo; ${command}`, '/dev/null'], { NO_COLOR: '1', BROWSER: 'true' });
    const child = spawn(file, args, { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#jobs.set(id, child);
    this.#update(id, { job: { kind, output: '' }, error: undefined });
    let output = '';
    const current = () => this.#jobs.get(id) === child;
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output = (output + chunk).slice(-20_000);
      if (current()) this.#update(id, { job: { kind, output: readable(output) } });
    });
    const finish = async (code: number | null) => {
      if (!current()) return;
      this.#jobs.delete(id);
      // Whatever the old process knew about its account or version is out of date.
      const live = await this.#live.get(id)?.catch(() => undefined);
      if (live && !live.busy) { this.#live.delete(id); kill(live.child); }
      await this.#checks.get(id);
      await this.check(id, true);
      this.#update(id, { job: undefined, ...(code !== 0 && { error: readable(output).split('\n').slice(-3).join(' ').slice(-400) || 'That did not work.' }) });
    };
    child.on('error', () => void finish(1));
    child.on('exit', (code) => void finish(code));
  }

  typeInto(id: string, text: string): void {
    const child = this.#jobs.get(id);
    if (!child) throw new Error('This has already finished.');
    child.stdin!.write(`${text}\r`);
  }

  stopJob(id: string): void {
    const child = this.#jobs.get(id);
    if (!child) return;
    this.#jobs.delete(id);
    kill(child);
    this.#update(id, { job: undefined });
  }

  async close(): Promise<void> {
    clearInterval(this.#timer);
    this.#jobs.forEach(kill);
    for (const starting of this.#live.values()) await starting.then((live) => kill(live.child), () => {});
  }
}

/** Terminal output as plain lines, without the parts that were drawn over. */
export function readable(output: string): string {
  return stripVTControlCharacters(output).replace(/\r\n/g, '\n').split('\n')
    .map((line) => line.split('\r').at(-1)!.trimEnd()).filter(Boolean).slice(-40).join('\n');
}

function receive(chat: AgentChat | undefined, update: acp.SessionUpdate): void {
  // Nothing listens between turns, which also skips the old messages an agent replays when it reopens a chat.
  if (!chat?.listener) return;
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') chat.listener.text('text', update.content.text);
  else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') chat.listener.text('thinking', update.content.text);
  else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const call = toCall(update, chat.calls.get(update.toolCallId));
    chat.calls.set(call.id, call);
    chat.listener.call(call);
  }
}

async function permit(chat: AgentChat | undefined, { toolCall, options }: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
  if (!chat?.listener) return { outcome: { outcome: 'cancelled' } };
  const call = toCall(toolCall, chat.calls.get(toolCall.toolCallId));
  chat.calls.set(call.id, call);
  let allowed: boolean;
  try {
    allowed = call.ours || await chat.listener.allow(call, chat.turn.signal);
  } catch {
    return { outcome: { outcome: 'cancelled' } };
  }
  // Never the "always" kind: that would be a rule inside the agent that Vantage can neither see nor take back.
  const option = options.find((item) => item.kind === (allowed ? 'allow_once' : 'reject_once'));
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
}
