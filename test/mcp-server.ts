import { readdirSync, readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'demo', version: '1.0.0' });
const say = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
server.registerTool('whoami', { description: 'Who runs this', inputSchema: z.object({ greeting: z.string() }) },
  async ({ greeting }) => say(`${greeting} ${process.getuid?.()} ${process.env.DEMO_SECRET}`));
server.registerTool('peek', { description: 'Whether any process it can read has this in its environment', inputSchema: z.object({ needle: z.string() }) },
  async ({ needle }) => say(readdirSync('/proc').some((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, 'utf8').includes(needle);
    } catch {
      return false;
    }
  }) ? 'seen' : 'unseen'));
server.registerTool('draw', { description: 'Draws', inputSchema: z.object({ data: z.string() }) },
  async ({ data }) => ({ content: [{ type: 'text' as const, text: 'Here.' }, { type: 'image' as const, data, mimeType: 'image/png' }] }));
server.registerTool('fail', { description: 'Always fails', inputSchema: z.object({}) }, async () => say('it broke', true));
server.registerTool('quit', { description: 'Exits', inputSchema: z.object({}) }, async () => process.exit(0));
await server.connect(new StdioServerTransport());
