import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'demo', version: '1.0.0' });
const say = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
server.registerTool('whoami', { description: 'Who runs this', inputSchema: z.object({ greeting: z.string() }) },
  async ({ greeting }) => say(`${greeting} ${process.getuid?.()} ${process.env.DEMO_SECRET}`));
server.registerTool('fail', { description: 'Always fails', inputSchema: z.object({}) }, async () => say('it broke', true));
server.registerTool('quit', { description: 'Exits', inputSchema: z.object({}) }, async () => process.exit(0));
await server.connect(new StdioServerTransport());
