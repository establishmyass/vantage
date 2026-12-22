import { AGENTS, agentOf, connectionOf, type Agents } from '../agents.ts';
import { errorText, log } from '../log.ts';
import { inWordsOnly } from '../pictures.ts';
import { EFFORTS, type Credentials, type Effort, type ModelInfo, type Protocol, type Provider } from '../types.ts';
import type { Connection, Store } from '../store.ts';
import { anthropic } from './anthropic.ts';
import { ChatGptAuth, type Endpoints } from './chatgpt.ts';
import { ProviderError } from './errors.ts';
import { chat, responses } from './openai.ts';

/**
 * Lets a model that cannot see go on in a chat with pictures. When a request is turned down and goes through without
 * them, they were the reason, and from then on that model gets words in their place. Only in that chat, because the
 * reason may be one picture and not the model.
 */
function sighted(provider: Provider): Provider {
  const blind = new Set<string>();
  return {
    models: (creds) => provider.models(creds),
    async complete(creds, request, onDelta) {
      const model = `${creds.id} ${request.model} ${request.sessionId}`;
      const words = { ...request, messages: inWordsOnly(request.messages) };
      if (blind.has(model)) return provider.complete(creds, words, onDelta);
      try {
        return await provider.complete(creds, request, onDelta);
      } catch (error) {
        const pictures = request.messages.some((message) => message.role === 'user' && message.content.some((block) => block.type === 'image' || (block.type === 'tool_result' && !!block.images?.length)));
        if (!pictures || !(error instanceof ProviderError) || error.quota || (error.retryable && !/image|vision|multimodal/i.test(error.message))) throw error;
        const reply = await provider.complete(creds, words, onDelta).catch(() => { throw error; });
        log('warn', 'model.cannot_see', { model: request.model, error: error.message });
        blind.add(model);
        return reply;
      }
    },
  };
}

const PROVIDERS: Record<Protocol, Provider> = { anthropic: sighted(anthropic), responses: sighted(responses), chat: sighted(chat) };

export type Preset = { id: string; label: string; protocol: Protocol; baseUrl: string };

export const PRESETS: Preset[] = [
  { id: 'anthropic', label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { id: 'openai', label: 'OpenAI', protocol: 'responses', baseUrl: 'https://api.openai.com/v1' },
  { id: 'xai', label: 'xAI', protocol: 'responses', baseUrl: 'https://api.x.ai/v1' },
  { id: 'gemini', label: 'Google Gemini', protocol: 'chat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'chat', baseUrl: 'https://openrouter.ai/api/v1' },
];

/** The level nearest to the one asked for, since models differ in which they have. Of two as near, the one nearer to high. */
export function nearestEffort(wanted: Effort, efforts: Effort[]): Effort | undefined {
  const away = (from: Effort, to: Effort) => Math.abs(EFFORTS.indexOf(from) - EFFORTS.indexOf(to));
  return efforts.toSorted((a, b) => away(a, wanted) - away(b, wanted) || away(a, 'high') - away(b, 'high'))[0];
}

/** One model that could do a piece of work, over an API or through an agent. */
export type Choice = { name: string; connectionId: string; model: string; about: string };

const LIST_FRESH_MS = 60 * 60_000;
/** shortcut: a provider with hundreds of models is cut off here, so let the user pick favourites if that matters. */
const MAX_LISTED = 80;

/** Turns a stored connection into something that can be called, and knows every model there is to choose from. */
export class Models {
  readonly chatgpt: ChatGptAuth;
  #store: Store;
  #agents: Agents | undefined;
  #lists = new Map<string, { at: number; models: ModelInfo[] }>();
  #resting = new Map<string, number>();

  constructor(store: Store, { endpoints, agents }: { endpoints?: Endpoints; agents?: Agents } = {}) {
    this.#store = store;
    this.#agents = agents;
    this.chatgpt = new ChatGptAuth(store, endpoints);
  }

  async open(connectionId: string): Promise<{ provider: Provider; creds: Credentials; connection: Connection }> {
    const connection = this.#store.connection(connectionId);
    if (!connection) throw new Error('This chat has no model connection. Pick a model at the top, or add one in Settings.');
    const token = connection.auth === 'chatgpt'
      ? await this.chatgpt.accessToken(connectionId)
      : this.#store.connectionSecret(connectionId);
    const { id, protocol, baseUrl, auth } = connection;
    return { provider: PROVIDERS[protocol], creds: { id, protocol, baseUrl, auth, token }, connection };
  }

  /** The level to ask a model for, or undefined when it has none or its provider cannot say right now. */
  async effort(connectionId: string, model: string, wanted: Effort): Promise<Effort | undefined> {
    // Levels do not change by the hour, so an old list will do and no request waits for a new one.
    const models = this.#lists.get(connectionId)?.models ?? await this.list(connectionId).catch(() => []);
    return nearestEffort(wanted, models.find(({ id }) => id === model)?.efforts ?? []);
  }

  async list(connectionId: string): Promise<ModelInfo[]> {
    const known = this.#lists.get(connectionId);
    if (known && Date.now() - known.at < LIST_FRESH_MS) return known.models;
    const { provider, creds } = await this.open(connectionId);
    const models = await provider.models(creds);
    this.#lists.set(connectionId, { at: Date.now(), models });
    return models;
  }

  exists(connectionId: string): boolean {
    return !!this.#store.connection(connectionId) || !!agentOf(connectionId);
  }

  label(connectionId: string): string {
    const agent = agentOf(connectionId);
    return agent ? AGENTS[agent]!.label : this.#store.connection(connectionId)?.label ?? 'Unknown';
  }

  /** Leaves an account alone until its limit resets. */
  rest(connectionId: string, until: number): void {
    this.#resting.set(connectionId, until);
  }

  restingUntil(): number | undefined {
    const times = [...this.#resting.values()].filter((until) => until > Date.now());
    return times.length ? Math.min(...times) : undefined;
  }

  /** Everything that can be used right now, as the providers and agents themselves list it. */
  async choices(): Promise<Choice[]> {
    const rested = (connectionId: string) => (this.#resting.get(connectionId) ?? 0) <= Date.now();
    const apis = await Promise.all(this.#store.connections().filter(({ id }) => rested(id)).map(async ({ id, label }): Promise<Choice[]> => {
      try {
        return (await this.list(id)).slice(0, MAX_LISTED).map(({ id: model }) => ({ name: `${label}/${model}`, connectionId: id, model, about: '' }));
      } catch (error) {
        log('warn', 'models.list_failed', { connection: id, error: errorText(error) });
        return [];
      }
    }));
    const agents = (this.#agents?.states() ?? []).filter((state) => state.state === 'ready' && rested(connectionOf(state.id))).map((state): Choice[] => {
      const used = state.quota.flatMap((pool) => pool.meters.map((meter) => `${meter.label} ${Math.round(meter.usedPercent)}% used`)).join(', ');
      const about = (text: string) => [text, `runs through ${state.label} on the user’s ${state.plan}`, used].filter(Boolean).join('; ');
      const models = state.models.length ? state.models : [{ id: '', name: 'default', description: '' }];
      return models.map(({ id, name, description }) => ({ name: `${state.label}/${id || 'default'}`, connectionId: connectionOf(state.id), model: id, about: about(description || name) }));
    });
    return [...apis, ...agents].flat();
  }
}
