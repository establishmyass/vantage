import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { errorText, log } from '../log.ts';
import type { Plugin, PluginContext } from '../plugins.ts';
import { launch } from '../sandbox.ts';
import type { Tool } from '../types.ts';

/** The `mcpServers` format every MCP server's own documentation uses, so people can paste it in as is. */
type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };
type Server = { config: ServerConfig; client?: Client; tools: Tool[]; error?: string };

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
    const remote = URL.canParse(server?.url) && isStringMap(server.headers);
    if (!local && !remote) throw new Error(`Server "${name}" needs a "command" (with optional "args" and "env") or a "url" (with optional "headers").`);
  }
  return servers;
}

export class McpPlugin implements Plugin {
  name = 'mcp';
  #context!: PluginContext;
  #servers = new Map<string, Server>();
  #closed = false;

  async setup(context: PluginContext): Promise<void> {
    this.#context = context;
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
    await this.#apply(servers);
  }

  status(): { name: string; connected: boolean; tools: number; error?: string }[] {
    return [...this.#servers].map(([name, server]) => ({ name, connected: !!server.client, tools: server.tools.length, error: server.error }));
  }

  async #apply(configs: Record<string, ServerConfig>): Promise<void> {
    await this.#disconnect();
    this.#servers = new Map(Object.entries(configs).map(([name, config]) => [name, { config, tools: [] }]));
    this.#publish();
    await this.#connectMissing();
  }

  async #connectMissing(): Promise<void> {
    await Promise.all([...this.#servers].filter(([, server]) => !server.client).map(async ([name, server]) => {
      try {
        await this.#connect(name, server);
        log('info', 'mcp.connected', { server: name, tools: server.tools.length });
      } catch (error) {
        server.error = errorText(error);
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
      await client.connect(this.#transport(server.config), { timeout: CONNECT_TIMEOUT_MS });
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
      if (this.#closed || this.#servers.get(name) !== server) throw new Error('No longer configured.');
      server.tools = tools.map((tool) => ({
        name: `${name}__${tool.name}`.replace(/[^\w-]/g, '_').slice(0, 64),
        description: tool.description ?? tool.name,
        input: tool.inputSchema as Record<string, unknown>,
        run: async (input, { signal }) => {
          const result = await client.callTool({ name: tool.name, arguments: input }, { signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true });
          const text = result.content
            .map((part) => (part.type === 'text' ? part.text : part.type === 'resource' && 'text' in part.resource ? part.resource.text : `[${part.type} not shown]`))
            .join('\n');
          if (result.isError) throw new Error(text || 'The tool failed without saying why.');
          return text || (result.structuredContent === undefined ? '' : JSON.stringify(result.structuredContent));
        },
      }));
      server.client = client;
      server.error = undefined;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  /** Settings may name the user's secrets as {{secret:NAME}}, so keys need not be pasted into them. */
  #transport(config: ServerConfig) {
    const { secrets } = this.#context;
    if ('url' in config) return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: secrets.fill(config.headers ?? {}) } });
    const { file, args, env, cwd } = launch(this.#context.dataDir, 'mcp', [config.command, ...secrets.fill(config.args ?? [])], secrets.fill(config.env));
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

  async #disconnect(): Promise<void> {
    const clients = [...this.#servers.values()].flatMap((server) => server.client ?? []);
    this.#servers.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}
