import { randomBytes } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import type { McpEndpoint } from './agents.ts';
import { errorText, log } from './log.ts';
import type { Tool, ToolCall, ToolResult } from './types.ts';

/**
 * Lends Vantage's own tools to the agents it runs on, over MCP. It listens inside the container only, and each
 * conversation gets its own token, so one chat's agent cannot act as another's.
 */
type Grant = { tools: () => Tool[]; run: (call: ToolCall, signal: AbortSignal) => Promise<ToolResult> };

export class Bridge {
  #grants = new Map<string, Grant>();
  #server: HttpServer | undefined;
  #url: Promise<string> | undefined;

  async lend(grant: Grant): Promise<McpEndpoint & { revoke: () => void }> {
    const token = randomBytes(32).toString('base64url');
    this.#grants.set(token, grant);
    return { url: await (this.#url ??= this.#listen()), token, revoke: () => this.#grants.delete(token) };
  }

  async #listen(): Promise<string> {
    this.#server = createServer(async (request, response) => {
      try {
        const grant = this.#grants.get(request.headers.authorization?.replace(/^Bearer /, '') ?? '');
        if (!grant) return void response.writeHead(401).end();
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const controller = new AbortController();
        response.on('close', () => controller.abort());
        const headers = Object.entries(request.headers).flatMap(([name, value]) => (typeof value === 'string' ? [[name, value] as [string, string]] : []));
        const reply = await serve(grant).fetch(new Request(`http://127.0.0.1${request.url}`, {
          method: request.method, headers, signal: controller.signal, ...(chunks.length && { body: Buffer.concat(chunks) }),
        }));
        response.writeHead(reply.status, Object.fromEntries(reply.headers));
        if (reply.body) for await (const chunk of reply.body) response.write(chunk);
        response.end();
      } catch (error) {
        log('warn', 'bridge.failed', { error: errorText(error) });
        response.destroy();
      }
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/mcp`;
  }

  close(): void {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }
}

function serve(grant: Grant) {
  return createMcpHandler(() => {
    const server = new Server({ name: 'vantage', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({
      tools: grant.tools().map(({ name, description, input }) => ({ name, description, inputSchema: { ...input, type: 'object' as const } })),
    }));
    server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
      const result = await grant.run({ type: 'tool_call', id: randomBytes(8).toString('hex'), name: params.name, input: params.arguments ?? {} }, mcpReq.signal);
      const { text, images = [], isError } = result;
      return {
        content: [{ type: 'text', text }, ...images.map(({ mediaType, data }) => ({ type: 'image' as const, data, mimeType: mediaType }))],
        // Anthropic takes only text in a result marked as an error, so with a picture the words have to say it.
        isError: isError && !images.length,
      };
    });
    return server;
  });
}
