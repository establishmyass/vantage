import type { Plugin } from './plugins.ts';
import { totp } from './security.ts';
import type { Store } from './store.ts';

/**
 * Passwords and keys the bot uses without ever seeing them. Tool inputs name one as {{secret:NAME}}, the value is
 * filled in only as the tool runs, and wherever it shows up in what comes back, the name goes back in its place.
 * A secret that holds an authenticator key also gives the current sign-in code, as {{totp:NAME}}.
 */
export const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{(secret|totp):([A-Za-z0-9_]+)\}\}/g;
const PREFIX = 'bot:';
/** Shorter values would hide ordinary words in every output. */
const SHORTEST_HIDDEN = 4;
/** A code is hidden this long after it is filled in. By then it no longer works anyway. */
const CODE_HIDDEN_MS = 5 * 60_000;
const ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'];

export const placeholder = (name: string) => `{{secret:${name}}}`;

/** The current code for an authenticator key: the text key a site shows, or the otpauth:// address in its QR code. */
export function totpCode(key: string, now = Date.now()): string {
  const uri = /^otpauth:/i.test(key.trim()) ? URL.parse(key.trim()) : null;
  const params = uri?.searchParams ?? new URLSearchParams({ secret: key });
  const secret = (params.get('secret') ?? '').replace(/[\s=-]/g, '');
  const digits = Number(params.get('digits') ?? 6);
  const period = Number(params.get('period') ?? 30);
  const algorithm = (params.get('algorithm') ?? 'SHA1').toUpperCase();
  if ((uri && uri.host !== 'totp') || !/^[A-Z2-7]{16,}$/i.test(secret) || !Number.isInteger(digits) || digits < 6 || digits > 10
    || !Number.isInteger(period) || period < 1 || !ALGORITHMS.includes(algorithm)) {
    throw new Error('It does not hold an authenticator key. Save the text key the site shows under “Can’t scan the QR code?”, or the otpauth:// address in the QR code.');
  }
  return totp(secret, Math.floor(now / 1000 / period), digits, algorithm.toLowerCase());
}

export class Secrets {
  #store: Store;
  #values = new Map<string, string>();
  #codes = new Map<string, { name: string; until: number }>();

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
      return value.replace(PLACEHOLDER, (_, kind: string, name: string) => {
        const secret = this.#values.get(name);
        if (secret === undefined) throw new Error(`There is no secret named ${name}. secret_list shows the ones there are, and secret_request asks the user for a new one.`);
        if (kind === 'secret') return secret;
        let code: string;
        try {
          code = totpCode(secret);
        } catch (error) {
          throw new Error(`${name}: ${(error as Error).message}`);
        }
        this.#codes.set(code, { name, until: Date.now() + CODE_HIDDEN_MS });
        return code;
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
    const now = Date.now();
    for (const [code, { name, until }] of this.#codes) {
      if (until < now) this.#codes.delete(code);
      else hidden = hidden.replaceAll(code, `{{totp:${name}}}`);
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
        description: `Ask the user for a password, API key or other secret. They type it into a masked field that you never see, and it is kept encrypted. Then put ${placeholder('NAME')} in any tool input where the value belongs, such as a shell command, a browser form or a request header. It is filled in as the tool runs, and replaced by its name again in anything the tool returns. For sign-in codes from an authenticator app, ask for the key the site shows under "Can't scan the QR code?" (or its otpauth:// address), then put {{totp:NAME}} where the code goes: it becomes the current code. Never ask for a secret in the chat itself.`,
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
