import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Client, StreamableHTTPClientTransport, UnauthorizedError,
  type OAuthClientMetadata, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthClientInformation, type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BROWSER_ENDPOINT, type Browser } from '../browser.ts';
import { errorText, log } from '../log.ts';
import type { Plugin, PluginContext } from '../plugins.ts';
import { launch, SERVER_IDS, type Account } from '../sandbox.ts';
import type { Store } from '../store.ts';
import type { Tool } from '../types.ts';

/** The `mcpServers` format every MCP server's own documentation uses, so people can paste it in as is. */
type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string>; oauth?: OAuthApp };
/** An OAuth app the user registered with a server that does not let apps register themselves. */
type OAuthApp = { clientId: string; clientSecret?: string };
type Server = { config: ServerConfig; client?: Client; tools: Tool[]; error?: string; login?: Login; signIn?: string };

const CONNECT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 10 * 60_000;

const isStringMap = (value: unknown): value is Record<string, string> | undefined =>
  value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === 'string'));

export function parseMcpConfig(json: string): Record<string, ServerConfig> {
  if (!json.trim()) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`That is not valid JSON: ${errorText(error)}`);
  }
  const servers = parsed?.mcpServers;
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) throw new Error('Expected {"mcpServers": {"name": {"command": "…"} or {"url": "…"}}}');
  for (const [name, server] of Object.entries<any>(servers)) {
    if (!/^[\w-]{1,24}$/.test(name)) throw new Error(`"${name}" is not a valid server name. Use up to 24 letters, digits, - or _.`);
    const local = typeof server?.command === 'string' && isStringMap(server.env)
      && (server.args === undefined || (Array.isArray(server.args) && server.args.every((arg: unknown) => typeof arg === 'string')));
    const oauth = server?.oauth;
    const app = oauth === undefined || (typeof oauth === 'object' && typeof oauth?.clientId === 'string' && oauth.clientId.trim() !== '' && ['undefined', 'string'].includes(typeof oauth.clientSecret));
    const remote = URL.canParse(server?.url) && isStringMap(server.headers) && app;
    if (!local && !remote) throw new Error(`Server "${name}" needs a "command" (with optional "args" and "env") or a "url" (with optional "headers", and "oauth" with a "clientId" and an optional "clientSecret").`);
  }
  return servers;
}

type Saved = { url: string; client?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens; verifier?: string; state?: string; discovery?: OAuthDiscoveryState };

/**
 * Signs Vantage in to a remote server the way the MCP spec describes: OAuth with PKCE, registering itself with the
 * server first, or as the app the user registered there. What the server hands back is sealed in the store, and kept
 * only while the address stays the same.
 */
class Login implements OAuthClientProvider {
  #store: Store;
  #key: string;
  #url: string;
  #onRedirect: (url: URL) => void;
  #app: () => StoredOAuthClientInformation | undefined;
  readonly redirectUrl: string;
  readonly sdkLogger = { warn: (...args: unknown[]) => log('warn', 'mcp.oauth', { message: args.map(String).join(' ') }) };

  constructor(store: Store, name: string, url: string, redirectUrl: string, onRedirect: (url: URL) => void, app: () => StoredOAuthClientInformation | undefined) {
    this.#store = store;
    this.#app = app;
    this.#key = `oauth:${name}`;
    this.#url = url;
    this.redirectUrl = redirectUrl;
    this.#onRedirect = onRedirect;
  }

  #load(): Saved {
    const saved = JSON.parse(this.#store.secret(this.#key) ?? 'null') as Saved | null;
    return saved?.url === this.#url ? saved : { url: this.#url };
  }

  #save(change: Partial<Saved>): void {
    this.#store.setSecret(this.#key, JSON.stringify({ ...this.#load(), ...change }));
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'Vantage', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }

  state(): string {
    const state = randomBytes(24).toString('base64url');
    this.#save({ state });
    return state;
  }

  /** Whether `state` is the one this sign-in sent out. */
  sent(state: string): boolean {
    const mine = Buffer.from(this.#load().state ?? '');
    const theirs = Buffer.from(state);
    return mine.length > 0 && mine.length === theirs.length && timingSafeEqual(mine, theirs);
  }

  clientInformation() { return this.#app() ?? this.#load().client; }
  saveClientInformation(client: StoredOAuthClientInformation) { if (!this.#app()) this.#save({ client }); }
  tokens() { return this.#load().tokens; }
  saveTokens(tokens: StoredOAuthTokens) { this.#save({ tokens, state: undefined, verifier: undefined }); }
  redirectToAuthorization(url: URL) { this.#onRedirect(url); }
  saveCodeVerifier(verifier: string) { this.#save({ verifier }); }
  discoveryState() { return this.#load().discovery; }
  saveDiscoveryState(discovery: OAuthDiscoveryState) { this.#save({ discovery }); }

  codeVerifier(): string {
    const { verifier } = this.#load();
    if (!verifier) throw new Error('This sign-in expired. Start it again.');
    return verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all') return void this.#store.setSecret(this.#key, JSON.stringify({ url: this.#url }));
    const field = ({ client: 'client', tokens: 'tokens', verifier: 'verifier', discovery: 'discovery' } as const)[scope];
    this.#save({ [field]: undefined });
  }
}

export class McpPlugin implements Plugin {
  name = 'mcp';
  #context!: PluginContext;
  #servers = new Map<string, Server>();
  #closed = false;
  #redirectUrl: string;
  #browser: Pick<Browser, 'endpoint'> | undefined;

  /** `origin` is the address the user opens Vantage at, where a sign-in comes back to. `browser` is the shared one. */
  constructor(origin = '', browser?: Pick<Browser, 'endpoint'>) {
    this.#redirectUrl = origin && new URL('/connectors/callback', origin).href;
    this.#browser = browser;
  }

  async setup(context: PluginContext): Promise<void> {
    this.#context = context;
    // The user each server runs as. A name keeps its id, so its home and what it cached there stay its own.
    context.store.migrate('mcp', ['CREATE TABLE mcp_users (name TEXT PRIMARY KEY, uid INTEGER NOT NULL UNIQUE) STRICT']);
    context.onClose(async () => {
      this.#closed = true;
      await this.#disconnect();
    });
    // Servers connect in the background so a slow one cannot hold up the boot.
    void this.#apply(parseMcpConfig(context.store.secret('mcp') ?? ''));
    context.every(60_000, () => this.#connectMissing());
  }

  config(): string {
    return this.#context.store.secret('mcp') ?? '';
  }

  async configure(json: string): Promise<void> {
    const servers = parseMcpConfig(json);
    this.#context.store.setSecret('mcp', json);
    // A sign-in belongs to its server, and goes when the server does.
    for (const name of this.#context.store.secretNames('oauth:')) if (!(name in servers)) this.#context.store.deleteSecret(`oauth:${name}`);
    await this.#apply(servers);
  }

  status(): { name: string; connected: boolean; tools: number; error?: string; signIn?: string }[] {
    return [...this.#servers].map(([name, server]) => ({ name, connected: !!server.client, tools: server.tools.length, error: server.error, signIn: server.signIn }));
  }

  /** Finishes a sign-in when the user's browser comes back from the server's sign-in page. Returns the server's name. */
  async finishSignIn(params: URLSearchParams): Promise<string> {
    const state = params.get('state') ?? '';
    const found = [...this.#servers].find(([, server]) => server.login?.sent(state));
    if (!found) throw new Error('This sign-in is not one Vantage started, or it was already used. Start it again from Settings.');
    const [name, server] = found;
    if (params.has('error')) throw new Error(`${name} did not sign you in: ${params.get('error_description') ?? params.get('error')}`);
    const { url } = server.config as { url: string };
    await new StreamableHTTPClientTransport(new URL(url), { authProvider: server.login }).finishAuth(params);
    server.signIn = undefined;
    await this.#connectMissing();
    if (!server.client) throw new Error(`Signed in, but ${name} did not connect: ${server.error}`);
    return name;
  }

  async #apply(configs: Record<string, ServerConfig>): Promise<void> {
    // A server whose settings did not change keeps its connection, and any sign-in the user is in the middle of.
    const old = this.#servers;
    this.#servers = new Map(Object.entries(configs).map(([name, config]) => {
      const kept = old.get(name);
      if (kept && JSON.stringify(kept.config) === JSON.stringify(config)) {
        old.delete(name);
        return [name, kept];
      }
      const server: Server = { config, tools: [] };
      if ('url' in config && !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === 'authorization')) {
        const { oauth } = config;
        server.login = new Login(this.#context.store, name, config.url, this.#redirectUrl, (url) => {
          if (!/^https:|^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url.href)) throw new Error(`${name} sent a sign-in page that is not on HTTPS.`);
          server.signIn = url.href;
        }, () => oauth && { client_id: oauth.clientId, client_secret: oauth.clientSecret && this.#context.secrets.fill([oauth.clientSecret])[0] });
      }
      return [name, server];
    }));
    await this.#disconnect(old);
    this.#publish();
    await this.#connectMissing();
  }

  async #connectMissing(): Promise<void> {
    // A server waiting for the user to sign in stays put, or each try would start a new sign-in and spoil theirs.
    await Promise.all([...this.#servers].filter(([, server]) => !server.client && !server.signIn).map(async ([name, server]) => {
      try {
        if (server.login && !this.#redirectUrl) throw new Error('Set VANTAGE_ORIGIN to the address you open Vantage at, so a sign-in can come back to it.');
        await this.#connect(name, server);
        log('info', 'mcp.connected', { server: name, tools: server.tools.length });
      } catch (error) {
        server.error = error instanceof UnauthorizedError && server.signIn ? `Sign in to ${name} to connect.`
          : /does not support dynamic client registration/.test(errorText(error))
            ? `${name} does not let apps register themselves. Register Vantage there as an OAuth app, with ${this.#redirectUrl} as its return address, then add ${name} again with the client ID it gives you.`
            : errorText(error);
        log('warn', 'mcp.failed', { server: name });
      }
      this.#publish();
    }));
  }

  async #connect(name: string, server: Server): Promise<void> {
    const client = new Client({ name: 'vantage', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
    client.onclose = () => {
      if (server.client !== client) return;
      server.client = undefined;
      server.tools = [];
      server.error = 'Disconnected. Trying again within a minute.';
      this.#publish();
    };
    try {
      await client.connect(await this.#transport(name, server), { timeout: CONNECT_TIMEOUT_MS });
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
      if (this.#closed || this.#servers.get(name) !== server) throw new Error('No longer configured.');
      server.tools = tools.map((tool) => ({
        name: `${name}__${tool.name}`.replace(/[^\w-]/g, '_').slice(0, 64),
        description: tool.description ?? tool.name,
        input: tool.inputSchema as Record<string, unknown>,
        run: async (input, { signal }) => {
          const result = await client.callTool({ name: tool.name, arguments: input }, { signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true });
          const text = result.content
            .flatMap((part) => (part.type === 'text' ? [part.text] : part.type === 'image' ? [] : part.type === 'resource' && 'text' in part.resource ? [part.resource.text] : [`[${part.type} not shown]`]))
            .join('\n');
          if (result.isError) throw new Error(text || 'The tool failed without saying why.');
          return {
            text: text || (result.structuredContent === undefined ? '' : JSON.stringify(result.structuredContent)),
            images: result.content.flatMap((part) => (part.type === 'image' ? [{ mediaType: part.mimeType, data: part.data }] : [])),
          };
        },
      }));
      server.client = client;
      server.error = undefined;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  /** Settings may name the user's secrets as {{secret:NAME}}, so keys need not be pasted into them, and the shared browser as {{browser}}. */
  #account(name: string): Account {
    const { db } = this.#context.store;
    let row = db.prepare('SELECT uid FROM mcp_users WHERE name = ?').get(name) as { uid: number } | undefined;
    if (!row) {
      const { top } = db.prepare('SELECT max(uid) AS top FROM mcp_users').get() as { top: number | null };
      row = { uid: (top ?? SERVER_IDS - 1) + 1 };
      db.prepare('INSERT INTO mcp_users (name, uid) VALUES (?, ?)').run(name, row.uid);
    }
    return { name: `mcp-${name}`, uid: row.uid };
  }

  async #transport(name: string, { config, login }: Server) {
    const { secrets } = this.#context;
    if ('url' in config) return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: secrets.fill(config.headers ?? {}) }, authProvider: login });
    const filled = secrets.fill(config.env ?? {});
    for (const [key, value] of Object.entries(filled)) {
      if (value !== BROWSER_ENDPOINT) continue;
      if (!this.#browser) throw new Error('There is no shared browser here.');
      filled[key] = await this.#browser.endpoint();
    }
    const { file, args, env, cwd } = launch(this.#context.dataDir, this.#account(name), [config.command, ...secrets.fill(config.args ?? [])], filled);
    return new StdioClientTransport({ command: file, args, env, cwd, stderr: 'ignore' });
  }

  #publish(): void {
    if (this.#closed) return;
    const servers = [...this.#servers.values()];
    const connected = servers.filter((server) => server.client).length;
    this.#context.setNote(servers.length ? `${connected} of ${servers.length} servers connected` : 'No servers added yet');
    try {
      this.#context.setTools(servers.flatMap((server) => server.tools));
    } catch (error) {
      this.#context.setNote(`Some tools were not added: ${errorText(error)}`);
    }
  }

  async #disconnect(servers = this.#servers): Promise<void> {
    const clients = [...servers.values()].flatMap((server) => server.client ?? []);
    servers.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}
