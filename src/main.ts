import { join } from 'node:path';
import { Agent } from './agent.ts';
import { loadConfig } from './config.ts';
import { log } from './log.ts';
import { PluginHost } from './plugins.ts';
import { delegate } from './plugins/delegate.ts';
import { McpPlugin } from './plugins/mcp.ts';
import { memory } from './plugins/memory.ts';
import { schedule } from './plugins/schedule.ts';
import { shell } from './plugins/shell.ts';
import { Models } from './providers/index.ts';
import { prepareFolders } from './sandbox.ts';
import { createHttpServer } from './server.ts';
import { Store } from './store.ts';
import { Vault } from './vault.ts';

const config = loadConfig();
prepareFolders(config.dataDir);
const store = new Store(join(config.dataDir, 'private/vantage.db'), new Vault(config.masterKey));
const models = new Models(store);
const plugins = new PluginHost();
const agent = new Agent(store, models, plugins);
const mcp = new McpPlugin();

const services = { dataDir: config.dataDir, store, models, agent };
for (const plugin of [memory, schedule, shell, delegate, mcp]) await plugins.load(plugin, services, true);
await plugins.loadInstalled(join(config.dataDir, 'plugins'), services);

const server = createHttpServer({ config, store, models, agent, plugins, mcp });
server.listen(config.port, config.host, () => {
  log('info', 'ready', { host: config.host, port: config.port });
  agent.resume();
});

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  log('info', 'stopping', { signal });
  server.close();
  await agent.close();
  await plugins.close();
  store.db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
