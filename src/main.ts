import { join } from 'node:path';
import { Agent as Dispatcher, setGlobalDispatcher } from 'undici';
import { Agent } from './agent.ts';
import { Agents } from './agents.ts';
import { Bridge } from './bridge.ts';
import { loadConfig } from './config.ts';
import { log } from './log.ts';
import { Permissions } from './permissions.ts';
import { PluginHost } from './plugins.ts';
import { bots } from './plugins/bots.ts';
import { control } from './plugins/control.ts';
import { delegate } from './plugins/delegate.ts';
import { goals } from './plugins/goals.ts';
import { McpPlugin } from './plugins/mcp.ts';
import { Notifier, notifyTool } from './notify.ts';
import { discord } from './discord.ts';
import { slack } from './slack.ts';
import { telegram } from './telegram.ts';
import { memory } from './plugins/memory.ts';
import { routines } from './plugins/routines.ts';
import { shell } from './plugins/shell.ts';
import { email } from './plugins/email.ts';
import { skills } from './plugins/skills.ts';
import { web } from './plugins/web.ts';
import { workflows } from './plugins/workflows.ts';
import { Models } from './providers/index.ts';
import { prepareFolders } from './sandbox.ts';
import { createHttpServer } from './server.ts';
import { upgradeAddons } from './addons.ts';
import { Browser, browserTools } from './browser.ts';
import { captchaTools } from './captcha.ts';
import { Secrets, secretTools } from './secrets.ts';
import { Store } from './store.ts';
import { Tasks } from './tasks.ts';
import { Vault } from './vault.ts';

// Node gives up on a reply after five silent minutes, which a model that thinks for longer would never get past.
// The run loop watches for silence itself.
setGlobalDispatcher(new Dispatcher({ headersTimeout: 0, bodyTimeout: 0 }));

const config = loadConfig();
prepareFolders(config.dataDir);
const store = new Store(join(config.dataDir, 'private/vantage.db'), new Vault(config.masterKey));
const agents = new Agents(config.dataDir, store);
const models = new Models(store, { agents });
const permissions = new Permissions(store);
const tasks = new Tasks(store);
const secrets = new Secrets(store);
const browser = new Browser(config.dataDir);
const mcpConfig = store.secret('mcp');
if (mcpConfig) store.setSecret('mcp', upgradeAddons(mcpConfig));
const plugins = new PluginHost(permissions, secrets);
const agent = new Agent({ store, models, plugins, permissions, tasks, agents, bridge: new Bridge() });
const mcp = new McpPlugin(config.origin, browser);

const notifier = new Notifier(store, config.origin);
const services = { dataDir: config.dataDir, store, models, agent, permissions, tasks, secrets };
for (const plugin of [control, memory, routines, shell, web, email, skills, secretTools, browserTools(browser), captchaTools(browser), notifyTool(notifier), telegram(notifier, config.origin), slack(notifier, config.origin), discord(notifier, config.origin), delegate, bots, goals, workflows(plugins, notifier), mcp]) await plugins.load(plugin, services, true);
// Plugins baked into an image built on top of this one, then the user's own.
await plugins.loadInstalled(join(import.meta.dirname, '../extensions'), services);
await plugins.loadInstalled(join(config.dataDir, 'plugins'), services);

permissions.events.on('asked', ({ source, kind, title, detail, sessionId }) =>
  notifier.alert({ kind: 'waiting', title: `${source} ${{ question: 'asks', permission: 'wants to use', secret: 'asks for a secret' }[kind]}: ${title}`, text: detail, sessionId }));
agent.events.on('session', (sessionId, event) => {
  if (event.type === 'message' && event.message.message.role === 'notice') {
    const { kind, text } = event.message.message;
    if (kind === 'error') notifier.alert({ kind: 'error', title: 'A chat stopped with an error.', text, sessionId });
    if (kind === 'refusal') notifier.alert({ kind: 'blocked', title: 'The model would not go on.', text, sessionId });
  }
  // Short waits for a model are routine. Say something once it is out for a while.
  if (event.type === 'status' && event.until && event.until - Date.now() >= 60_000) notifier.alert({ kind: 'blocked', title: 'Waiting for the model to come back.', text: event.text, sessionId });
});

const server = createHttpServer({ config, store, models, agent, agents, permissions, tasks, plugins, mcp, notifier, secrets, browser });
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
  tasks.close();
  await agent.close();
  await plugins.close();
  store.db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
