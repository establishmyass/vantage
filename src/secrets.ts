import type { Plugin } from './plugins.ts';
import type { Store } from './store.ts';

/**
 * Passwords and keys the bot uses without ever seeing them. Tool inputs name one as {{secret:NAME}}, the value is
 * filled in only as the tool runs, and wherever it shows up in what comes back, the name goes back in its place.
 */
export const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9_]+)\}\}/g;
const PREFIX = 'bot:';
/** Shorter values would hide ordinary words in every output. */
const SHORTEST_HIDDEN = 4;

export const placeholder = (name: string) => `{{secret:${name}}}`;

export class Secrets {
  #store: Store;
  #values = new Map<string, string>();

  constructor(store: Store) {
    this.#store = store;
    for (const name of store.secretNames(PREFIX)) this.#values.set(name, store.secret(`${PREFIX}${name}`)!);
  }

  names(): string[] {
    return [...this.#values.keys()].sort();
  }

  save(name: string, value: string): void {
    if (!NAME.test(name)) throw new Error('A name is capital letters, digits and _, starting with a letter, such as GITHUB_TOKEN.');
    if (!value) throw new Error('The value is empty.');
    this.#store.setSecret(`${PREFIX}${name}`, value);
    this.#values.set(name, value);
  }

  delete(name: string): void {
    this.#store.deleteSecret(`${PREFIX}${name}`);
    this.#values.delete(name);
  }

  /** Every string in `value` with its placeholders filled. A name that does not exist is an error, not left as is. */
  fill<T>(value: T): T {
    if (typeof value === 'string') {
      return value.replace(PLACEHOLDER, (_, name: string) => {
        const secret = this.#values.get(name);
        if (secret === undefined) throw new Error(`There is no secret named ${name}. secret_list shows the ones there are, and secret_request asks the user for a new one.`);
        return secret;
      }) as T;
    }
    if (Array.isArray(value)) return value.map((item) => this.fill(item)) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.fill(item)])) as T;
    return value;
  }

  /** shortcut: catches a value as it is, URL-encoded or in base64; one cut or reshaped some other way slips through. */
  hide(text: string): string {
    let hidden = text;
    // Longest first, so a secret that contains another is replaced whole.
    for (const [name, value] of [...this.#values].sort((a, b) => b[1].length - a[1].length)) {
      if (value.length < SHORTEST_HIDDEN) continue;
      for (const form of new Set([value, encodeURIComponent(value), Buffer.from(value).toString('base64')])) hidden = hidden.replaceAll(form, placeholder(name));
    }
    return hidden;
  }
}

export const secretTools: Plugin = {
  name: 'secrets',
  setup({ secrets, permissions, setTools }) {
    setTools([
      {
        name: 'secret_request',
        safe: true,
        description: `Ask the user for a password, API key or other secret. They type it into a masked field that you never see, and it is kept encrypted. Then put ${placeholder('NAME')} in any tool input where the value belongs, such as a shell command, a browser form or a request header. It is filled in as the tool runs, and replaced by its name again in anything the tool returns. Never ask for a secret in the chat itself.`,
        input: {
          type: 'object', additionalProperties: false, required: ['name', 'why'],
          properties: {
            name: { type: 'string', pattern: NAME.source, description: 'Capital letters, digits and _, such as GITHUB_TOKEN' },
            why: { type: 'string', minLength: 1, description: 'What it is for and where the user finds it, in a sentence or two' },
            replace: { type: 'boolean', description: 'Ask again for one that is already saved, such as when it stopped working' },
          },
        },
        async run({ name, why, replace }: { name: string; why: string; replace?: boolean }, { sessionId, signal, source, callId }) {
          if (secrets.names().includes(name) && !replace) return `${name} is already saved. Use ${placeholder(name)}.`;
          const saved = await permissions.secret({ sessionId, signal, source: source ?? 'Vantage', title: name, why, id: callId });
          return saved ? `The user saved ${name}. Use ${placeholder(name)} wherever the value belongs.` : `The user did not give ${name}. Carry on without it, or ask them what they would rather do.`;
        },
      },
      {
        name: 'secret_list',
        safe: true,
        description: 'List the names of the secrets the user has saved.',
        input: { type: 'object', additionalProperties: false, properties: {} },
        run: async () => (secrets.names().map(placeholder).join('\n') || 'There are no secrets saved.'),
      },
    ]);
  },
};
