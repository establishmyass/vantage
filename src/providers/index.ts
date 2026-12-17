import type { Credentials, Protocol, Provider } from '../types.ts';
import type { Connection, Store } from '../store.ts';
import { anthropic } from './anthropic.ts';
import { ChatGptAuth, type Endpoints } from './chatgpt.ts';
import { chat, responses } from './openai.ts';

const PROVIDERS: Record<Protocol, Provider> = { anthropic, responses, chat };

export type Preset = { id: string; label: string; protocol: Protocol; baseUrl: string; suggestedModel: string };

export const PRESETS: Preset[] = [
  { id: 'anthropic', label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', suggestedModel: 'claude-opus-5-5' },
  { id: 'openai', label: 'OpenAI', protocol: 'responses', baseUrl: 'https://api.openai.com/v1', suggestedModel: 'gpt-6.3-astra' },
  { id: 'xai', label: 'xAI', protocol: 'responses', baseUrl: 'https://api.x.ai/v1', suggestedModel: 'grok-4.7' },
  { id: 'gemini', label: 'Google Gemini', protocol: 'chat', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', suggestedModel: '' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'chat', baseUrl: 'https://openrouter.ai/api/v1', suggestedModel: '' },
];

/** Turns a stored connection into something that can be called. */
export class Models {
  readonly chatgpt: ChatGptAuth;
  #store: Store;

  constructor(store: Store, endpoints?: Endpoints) {
    this.#store = store;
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

  async list(connectionId: string): Promise<string[]> {
    const { provider, creds } = await this.open(connectionId);
    return provider.models(creds);
  }
}
