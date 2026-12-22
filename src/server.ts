import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { addAddon, addConnector, addonsView, removeAddon } from './addons.ts';
import type { Agent } from './agent.ts';
import type { Agents } from './agents.ts';
import type { Browser, Input } from './browser.ts';
import { captchaView, saveCaptcha } from './captcha.ts';
import { MAX_AUDIO, saveSpeech, saveVoice, speakMessage, speechSetup, speechView, SPOKEN, transcribe, voiceSetup, voiceView } from './voice.ts';
import type { Config } from './config.ts';
import { discordSetup } from './discord.ts';
import { fileSize, MAX_PICTURE, MAX_UPLOAD, pictureType, readWorkspaceFile, saveUpload, streamWorkspaceFile, workspacePath } from './files.ts';
import { errorText, log } from './log.ts';
import { Passkeys } from './passkeys.ts';
import { MODES, SAVED, type Permissions } from './permissions.ts';
import { PERSONAS, type Persona } from './persona.ts';
import type { PluginHost } from './plugins.ts';
import { checkAccount, emailAccount, type Account } from './plugins/email.ts';
import type { McpPlugin } from './plugins/mcp.ts';
import { CHANNELS, telegramSetup, type Channel, type Channels, type Notifier } from './notify.ts';
import { forgetMemory, listMemories } from './plugins/memory.ts';
import { goalOf, prepareGoals } from './plugins/goals.ts';
import { deleteRoutine, hookKey, listRoutines, MAX_HOOK_BODY, pauseRoutine, receiveHook, runNow } from './plugins/routines.ts';
import { deleteWorkflow, getWorkflow, listWorkflows, runWorkflow } from './plugins/workflows.ts';
import { deleteSkill, listSkills } from './plugins/skills.ts';
import { braveKey, checkBraveKey } from './plugins/web.ts';
import { PRESETS, type Models } from './providers/index.ts';
import { Throttle, TwoFactor } from './security.ts';
import { NAME, type Secrets } from './secrets.ts';
import { slackSetup } from './slack.ts';
import type { Bot, Store } from './store.ts';
import type { Tasks } from './tasks.ts';
import { EFFORTS, type AgentEvent, type Protocol, type StoredMessage } from './types.ts';

const COOKIE = 'vantage_login';
const LOGIN_DAYS = 30;
const MAX_BODY = 1_000_000;
const DEFAULT_CONTEXT_LIMIT = 160_000;

/** An error whose message is meant for the person using the app. */
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const HEADERS = {
  // Pictures only from here, so a reply cannot leak data by making the browser load an image from elsewhere.
  // Sound only from blobs the app made out of replies it fetched.
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
};

const WEB = join(import.meta.dirname, '../web');
const require = createRequire(import.meta.url);
/** Every file the browser may load. Anything not listed does not exist. */
const FILES: Record<string, string> = {
  '/': join(WEB, 'index.html'),
  ...Object.fromEntries(['app.js', 'faces.js', 'theme.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'fonts/vantage-sans.woff2', 'fonts/vantage-mono.woff2']
    .map((name) => [`/${name}`, join(WEB, name)])),
  '/vendor/marked.js': join(dirname(require.resolve('marked')), 'marked.esm.js'),
  '/vendor/purify.js': join(dirname(require.resolve('dompurify')), 'purify.es.mjs'),
};

/** A message without the bytes of its pictures, which the page loads by their address when it shows them. */
const light = (stored: StoredMessage): StoredMessage => (stored.message.role !== 'user' ? stored : {
  ...stored, message: { ...stored.message, content: stored.message.content.map((block) => (block.type === 'image' ? { ...block, data: '' } : block)) },
});

const sha256 = (text: string) => createHash('sha256').update(text).digest();

async function readBody(request: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, 'That is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  // A cross-site form cannot send this type without the browser asking us first, which we never allow.
  if (!request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Expected JSON.');
  const raw = await readBody(request, MAX_BODY);
  try {
    const body: unknown = JSON.parse(raw.toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Falls through to the error below.
  }
  throw new HttpError(400, 'Expected a JSON object.');
}

function text(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `"${key}" is required.`);
  return value.trim();
}

function optionalText(body: Record<string, unknown>, key: string): string | undefined {
  return body[key] === undefined ? undefined : text(body, key);
}

function oneOf<T extends string>(value: string, allowed: readonly T[], name: string): T {
  if (!(allowed as readonly string[]).includes(value)) throw new HttpError(400, `"${name}" must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/** A limit the user may set. Empty or zero means there is none. */
function limit(body: Record<string, unknown>, key: string): string | undefined {
  if (body[key] === undefined) return undefined;
  const value = Number(body[key] ?? 0);
  if (!Number.isInteger(value) || value < 0) throw new HttpError(400, 'A limit must be a whole number. Leave it empty for none.');
  return String(value);
}

/** Checks a mailbox's settings. A password left empty keeps the one saved before. */
function mailbox(body: Record<string, unknown>, saved: Account | undefined): Account {
  const port = (key: string, fallback: number) => {
    const value = body[key] === undefined || body[key] === '' ? fallback : Number(body[key]);
    if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new HttpError(400, `"${key}" must be a port number.`);
    return value;
  };
  const address = text(body, 'address');
  if (!/^[^\s@]+@[^\s@]+$/.test(address)) throw new HttpError(400, 'The address is an email address.');
  const password = optionalText(body, 'password') ?? saved?.password;
  if (!password) throw new HttpError(400, '"password" is required.');
  return {
    address, user: optionalText(body, 'user') ?? address, password,
    imapHost: text(body, 'imapHost'), imapPort: port('imapPort', 993), smtpHost: text(body, 'smtpHost'), smtpPort: port('smtpPort', 465),
  };
}

/** Checks a channel's settings. A secret left empty keeps the one saved before. */
function alertConfig(channel: Channel, body: Record<string, unknown>, saved: Channels[Channel]): Channels[Channel] {
  const kept = (key: string) => optionalText(body, key) ?? (saved as Record<string, string> | undefined)?.[key] ?? '';
  const pattern = (key: string, check: RegExp, problem: string) => {
    const value = text(body, key);
    if (!check.test(value)) throw new HttpError(400, problem);
    return value;
  };
  if (channel === 'webhook') {
    const url = kept('url');
    if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new HttpError(400, 'The address must start with https:// or http://.');
    return { url };
  }
  if (channel === 'sms') {
    const phone = /^\+[1-9]\d{6,14}$/;
    const token = kept('token');
    if (!token) throw new HttpError(400, '"token" is required.');
    return {
      sid: pattern('sid', /^AC[0-9a-f]{32}$/i, 'The Account SID starts with AC and has 32 more letters and digits.'),
      token,
      from: pattern('from', phone, 'Write the numbers with a + and the country code, such as +15551234567.'),
      to: pattern('to', phone, 'Write the numbers with a + and the country code, such as +15551234567.'),
    };
  }
  const port = Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new HttpError(400, 'The port is a number such as 465 or 587.');
  const email = /^[^\s@]+@[^\s@]+$/;
  return {
    host: text(body, 'host'), port, user: typeof body.user === 'string' ? body.user.trim() : '', password: kept('password'),
    from: pattern('from', email, 'The sender is an email address.'), to: pattern('to', email, 'The recipient is an email address.'),
  };
}

/** Checks a bot's settings. Fields left out stay as they are. */
function botChange(body: Record<string, unknown>, others: Bot[], models: Models): Partial<Omit<Bot, 'id' | 'createdAt'>> {
  const change: Partial<Omit<Bot, 'id' | 'createdAt'>> = {};
  if (body.name !== undefined) {
    const name = text(body, 'name');
    if (name.length > 40) throw new HttpError(400, 'Keep the name to 40 characters.');
    if (others.some((bot) => bot.name.toLowerCase() === name.toLowerCase())) throw new HttpError(400, 'Another bot has this name. Bots find each other by name, so pick another.');
    change.name = name;
  }
  if (body.persona !== undefined) change.persona = oneOf(text(body, 'persona'), Object.keys(PERSONAS) as Persona[], 'persona');
  if (body.instructions !== undefined) {
    if (typeof body.instructions !== 'string') throw new HttpError(400, '"instructions" is text.');
    change.instructions = body.instructions.trim().slice(0, 20_000);
  }
  if (body.mode !== undefined) change.mode = body.mode === null ? null : oneOf(String(body.mode), MODES, 'mode');
  if (body.model !== undefined) {
    const { connectionId, model } = (body.model ?? {}) as Record<string, unknown>;
    if (body.model !== null && (typeof connectionId !== 'string' || typeof model !== 'string' || !models.exists(connectionId))) {
      throw new HttpError(400, 'Pick a model that is connected, or none to let Vantage pick.');
    }
    change.model = body.model === null ? null : { connectionId: connectionId as string, model: model as string };
  }
  if (body.tools !== undefined) {
    const list = body.tools;
    if (list !== null && (!Array.isArray(list) || list.length > 200 || list.some((name) => typeof name !== 'string' || !/^[\w-]{1,64}$/.test(name)))) {
      throw new HttpError(400, '"tools" is a list of plugin and add-on names, or null for all of them.');
    }
    change.tools = list === null ? null : [...new Set(list as string[])];
  }
  return change;
}

export type Services = {
  config: Config; store: Store; models: Models; agent: Agent; agents: Agents; secrets: Secrets; browser: Browser;
  permissions: Permissions; tasks: Tasks; plugins: PluginHost; mcp: McpPlugin; notifier: Notifier;
};
type Route = (context: { params: string[]; body: Record<string, unknown>; request: IncomingMessage }) => unknown;

export function createHttpServer({ config, store, models, agent, agents, permissions, tasks, plugins, mcp, notifier, secrets, browser }: Services): Server {
  const accessHash = sha256(config.accessToken);
  // A new access token signs every browser out. The token is 256 random bits, so its hash gives nothing away.
  if (store.setting('access_token_hash') !== accessHash.toString('hex')) {
    store.db.exec('DELETE FROM logins');
    store.setSetting('access_token_hash', accessHash.toString('hex'));
  }
  // Every chat's snapshot reads them, also when the plugin did not start.
  prepareGoals(store);
  const twoFactor = new TwoFactor(store);
  // They stay when the token or the authenticator key changes: Settings, Account removes them.
  const passkeys = new Passkeys(store);
  const throttle = new Throttle();
  const streams = new Set<ServerResponse>();
  const tooMany = (wait: number) => new HttpError(429, `Too many tries. Try again in ${Math.ceil(wait / 60_000)} min.`);
  // Caddy sets this header afresh, dropping any the client sent, and nothing else can reach this port.
  const addressOf = (request: IncomingMessage) => String(request.headers['x-forwarded-for'] ?? request.socket.remoteAddress).split(',').at(-1)!.trim();

  /**
   * The page passkeys work on: VANTAGE_ORIGIN, or the address in the browser when it comes over loopback without Caddy,
   * which is an SSH tunnel. Browsers refuse passkeys on an IP address.
   */
  const passkeyOrigin = (request: IncomingMessage): string => {
    const tunnel = !request.headers['x-forwarded-for'] && /^(127\.|::1$|::ffff:127\.)/.test(request.socket.remoteAddress ?? '');
    const origin = URL.parse(tunnel ? `http://${request.headers.host}` : config.origin);
    if (!origin || /^[\d.]*$|^\[/.test(origin.hostname)) throw new HttpError(400, 'Passkeys need Vantage at a name, such as https://example.com, not at an IP address.');
    return origin.origin;
  };

  const loginHash = (request: IncomingMessage): string | undefined => {
    const value = request.headers.cookie?.split(/;\s*/).find((item) => item.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    return value && sha256(value).toString('hex');
  };
  const signedIn = (request: IncomingMessage): boolean => {
    const hash = loginHash(request);
    return !!hash && !!store.db.prepare('SELECT 1 FROM logins WHERE hash = ? AND expires_at > ?').get(hash, Date.now());
  };
  const cookie = (value: string, seconds: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${config.secureCookies ? '; Secure' : ''}`;

  const requireSession = (id: string) => {
    const session = store.session(id);
    if (!session) throw new HttpError(404, 'This chat no longer exists.');
    return session;
  };
  const requireBot = (id: string) => {
    const bot = store.bot(id);
    if (!bot) throw new HttpError(404, 'This bot no longer exists.');
    return bot;
  };

  /** What a chat should use. The model is remembered as the starting point for the next one. */
  const chosen = (body: Record<string, unknown>) => {
    const connectionId = optionalText(body, 'connectionId');
    const mode = optionalText(body, 'mode');
    const effort = optionalText(body, 'effort');
    // An agent may offer a single model without a name.
    const model = typeof body.model === 'string' ? body.model.trim() : undefined;
    const auto = typeof body.auto === 'boolean' ? body.auto : connectionId ? false : undefined;
    if (connectionId && !models.exists(connectionId)) throw new HttpError(400, 'That model connection no longer exists.');
    if (auto !== undefined) store.setSetting('auto_model', auto ? 'on' : 'off');
    if (connectionId) store.setSetting('last_connection', connectionId);
    if (connectionId && model !== undefined) store.setSetting('last_model', model);
    return { connectionId, model, auto, mode: mode && oneOf(mode, MODES, 'mode'), effort: effort ? oneOf(effort, EFFORTS, 'effort') : undefined };
  };

  const state = () => ({
    connections: store.connections(),
    agents: agents.states(),
    presets: PRESETS,
    personas: Object.keys(PERSONAS),
    bots: store.bots(),
    settings: {
      mode: MODES.find((mode) => mode === store.setting('mode')) ?? 'full',
      limitSteps: store.limit('steps') ?? null,
      limitTokens: store.limit('tokens') ?? null,
      effort: store.setting('effort') ?? 'high',
      reviewMemory: store.setting('review_memory') !== 'off',
      lastConnectionId: store.setting('last_connection'),
      lastModel: store.setting('last_model'),
      auto: store.setting('auto_model') !== 'off',
      twoStep: twoFactor.state !== 'off',
      recoveryCodes: twoFactor.recoveryLeft(),
      alerts: notifier.view(),
      voice: !!voiceSetup(store),
      speech: !!speechSetup(store),
      rules: permissions.rules(),
    },
  });

  const routes: [string, RegExp, Route][] = [
    ['GET', /^\/api\/state$/, state],

    ['POST', /^\/api\/sessions$/, ({ body }) => {
      const botId = optionalText(body, 'botId');
      if (botId) requireBot(botId);
      const { connectionId = '', model = '', auto, mode, effort } = chosen(body);
      if (auto === false && !connectionId) throw new HttpError(400, 'Pick a model first.');
      // With no model named, the chat starts on its bot's.
      const session = auto || connectionId ? store.createSession(auto ? '' : connectionId, auto ? '' : model, { auto, mode, effort, botId }) : store.startChat({ botId, mode, effort });
      agent.events.emit('sessions');
      return session;
    }],
    ['PATCH', /^\/api\/sessions\/([\w-]+)$/, ({ params: [id], body }) => {
      requireSession(id!);
      const { mode, ...change } = chosen(body);
      store.updateSession(id!, { ...change, title: optionalText(body, 'title') });
      if (mode) permissions.setMode(id!, mode);
      agent.events.emit('sessions');
    }],
    ['DELETE', /^\/api\/sessions\/([\w-]+)$/, ({ params: [id] }) => {
      agent.forget(id!);
      store.deleteSession(id!);
      permissions.events.emit('changed');
      tasks.events.emit('changed');
      agent.events.emit('sessions');
    }],
    ['POST', /^\/api\/sessions\/([\w-]+)\/messages$/, async ({ params: [id], body }) => {
      requireSession(id!);
      const paths = Array.isArray(body.files) ? body.files.map((path) => workspacePath(String(path))) : [];
      if (!paths.length) return agent.send(id!, text(body, 'text'));
      const files = await Promise.all(paths.slice(0, 20).map(async (path) => {
        const size = await fileSize(config.dataDir, path);
        if (size === undefined) throw new HttpError(400, `${path} is not in the workspace any more.`);
        const mediaType = pictureType(path);
        const image = mediaType && size <= MAX_PICTURE
          ? { type: 'image' as const, mediaType, path, data: (await readWorkspaceFile(config.dataDir, path)).toString('base64') } : undefined;
        return { path, size, image };
      }));
      agent.send(id!, typeof body.text === 'string' ? body.text.trim() : '', files);
    }],
    ['POST', /^\/api\/sessions\/([\w-]+)\/retry$/, ({ params: [id] }) => {
      requireSession(id!);
      agent.wake(id!, true);
    }],
    ['POST', /^\/api\/sessions\/([\w-]+)\/stop$/, ({ params: [id] }) => agent.stop(id!)],

    ['POST', /^\/api\/bots$/, ({ body }) => {
      const { name = text(body, 'name'), ...rest } = botChange(body, store.bots(), models);
      return store.addBot({ persona: 'blank', instructions: '', mode: null, model: null, tools: null, ...rest, name });
    }],
    ['PUT', /^\/api\/bots\/([\w-]+)$/, ({ params: [id], body }) => {
      requireBot(id!);
      return store.updateBot(id!, botChange(body, store.bots().filter((bot) => bot.id !== id), models));
    }],
    ['DELETE', /^\/api\/bots\/([\w-]+)$/, ({ params: [id] }) => {
      requireBot(id!);
      try {
        store.deleteBot(id!);
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
      agent.events.emit('sessions');
    }],

    ['POST', /^\/api\/approvals\/([\w.:-]+)$/, ({ params: [id], body }) => {
      const asked = permissions.waiting().find((approval) => approval.id === id);
      // A secret goes straight into the vault. The request only learns that it was saved.
      if (asked?.kind === 'secret' && typeof body.secret === 'string') secrets.save(asked.title, body.secret);
      const answer = asked?.kind === 'secret' && typeof body.secret === 'string' ? SAVED : text(body, 'answer');
      try {
        permissions.answer(id!, answer);
      } catch (error) {
        throw new HttpError(409, errorText(error));
      }
    }],
    ['POST', /^\/api\/tasks\/(\d+)\/stop$/, ({ params: [id] }) => tasks.stop(Number(id))],

    ['POST', /^\/api\/agents\/check$/, () => void agents.states().forEach(({ id }) => void agents.refresh(id))],
    ['POST', /^\/api\/agents\/(\w+)\/(check|install|login|input|cancel)$/, async ({ params: [id, action], body }) => {
      if (!agents.states().some((state) => state.id === id)) throw new HttpError(404, 'There is no such agent.');
      if (action === 'check') await agents.check(id!, true);
      else if (action === 'cancel') agents.stopJob(id!);
      else if (action === 'input') agents.typeInto(id!, text(body, 'text'));
      else agents.startJob(id!, action as 'install' | 'login');
    }],

    ['POST', /^\/api\/connections$/, async ({ body }) => {
      const preset = PRESETS.find((item) => item.id === body.preset);
      const baseUrl = preset?.baseUrl ?? text(body, 'baseUrl').replace(/\/+$/, '');
      if (!/^https?:$/.test(URL.parse(baseUrl)?.protocol ?? '')) throw new HttpError(400, 'The address must start with http:// or https://.');
      const limit = body.contextLimit === undefined ? DEFAULT_CONTEXT_LIMIT : Number(body.contextLimit);
      if (!Number.isInteger(limit) || limit < 2000) throw new HttpError(400, 'The context limit must be a whole number of at least 2000.');
      const connection = store.addConnection({
        label: preset?.label ?? new URL(baseUrl).host,
        protocol: preset?.protocol ?? oneOf<Protocol>(text(body, 'protocol'), ['anthropic', 'responses', 'chat'], 'protocol'),
        baseUrl,
        auth: 'key',
        contextLimit: limit,
      }, preset ? text(body, 'key') : (optionalText(body, 'key') ?? ''));
      try {
        return { connection, models: await models.list(connection.id) };
      } catch (error) {
        store.deleteConnection(connection.id);
        throw new HttpError(400, `Could not connect: ${errorText(error)}`);
      }
    }],
    ['GET', /^\/api\/connections\/([\w-]+)\/models$/, ({ params: [id] }) => models.list(id!)],
    ['DELETE', /^\/api\/connections\/([\w-]+)$/, async ({ params: [id] }) => {
      const revoked = store.connection(id!)?.auth === 'chatgpt' ? await models.chatgpt.revoke(id!) : true;
      store.deleteConnection(id!);
      return { revoked };
    }],
    ['POST', /^\/api\/chatgpt\/start$/, ({ body, request }) => {
      const port = Number(new URL(`http://${request.headers.host}`).port || 80);
      return { url: models.chatgpt.start(port, optionalText(body, 'connectionId')) };
    }],
    // For when the browser is not on the machine the tunnel ends at: paste the address it was sent to.
    ['POST', /^\/api\/chatgpt\/finish$/, ({ body }) => {
      const url = URL.parse(text(body, 'url'));
      if (!url) throw new HttpError(400, 'Paste the whole address, starting with http://127.0.0.1.');
      return models.chatgpt.finish(url.searchParams);
    }],

    ['PUT', /^\/api\/settings$/, ({ body }) => {
      if (body.rules !== undefined) {
        try {
          permissions.saveRules(body.rules);
        } catch (error) {
          throw new HttpError(400, errorText(error));
        }
      }
      const chosenPersona = optionalText(body, 'persona');
      const effort = optionalText(body, 'effort');
      const timezone = optionalText(body, 'timezone');
      const mode = optionalText(body, 'mode');
      const steps = limit(body, 'limitSteps');
      const tokens = limit(body, 'limitTokens');
      if (mode) store.setSetting('mode', oneOf(mode, MODES, 'mode'));
      if (steps !== undefined) store.setSetting('limit_steps', steps);
      if (tokens !== undefined) store.setSetting('limit_tokens', tokens);
      // The setup in the terminal picks the first bot's personality.
      if (chosenPersona) store.updateBot(store.bots()[0]!.id, { persona: oneOf(chosenPersona, Object.keys(PERSONAS) as Persona[], 'persona') });
      if (effort) store.setSetting('effort', oneOf(effort, EFFORTS, 'effort'));
      if (typeof body.reviewMemory === 'boolean') store.setSetting('review_memory', body.reviewMemory ? 'on' : 'off');
      if (timezone) store.setSetting('timezone', oneOf(timezone, [...Intl.supportedValuesOf('timeZone'), 'UTC'], 'timezone'));
    }],
    ['PUT', /^\/api\/alerts\/(\w+)$/, async ({ params: [name], body }) => {
      const channel = oneOf(name!, CHANNELS, 'channel');
      const saved = notifier.channels();
      // Tokens are never sent back, so one left empty keeps the saved one.
      const kept = (key: string, from?: object) => optionalText(body, key) ?? (from as Record<string, string> | undefined)?.[key] ?? '';
      let setup: Channels[Channel] | null = null;
      if (body.off !== true) {
        const chat = channel === 'telegram' ? telegramSetup(notifier.telegramApi, kept('token', saved.telegram), saved.telegram)
          : channel === 'slack' ? slackSetup(notifier.slackApi, kept('appToken', saved.slack), kept('botToken', saved.slack), saved.slack)
          : channel === 'discord' ? discordSetup(notifier.discordApi, kept('token', saved.discord), saved.discord)
          : undefined;
        setup = chat ? await chat.catch((error) => { throw new HttpError(400, errorText(error)); }) : alertConfig(channel, body, saved[channel]);
      }
      notifier.save(channel, setup);
      return notifier.view();
    }],
    ['POST', /^\/api\/alerts\/(\w+)\/test$/, async ({ params: [name] }) => {
      try {
        await notifier.test(oneOf(name!, CHANNELS, 'channel'));
      } catch (error) {
        throw new HttpError(400, `It did not arrive: ${errorText(error)}`);
      }
    }],
    ['GET', /^\/api\/plugins$/, () => ({ plugins: plugins.info(), servers: mcp.status(), mcp: mcp.config() })],
    ['PUT', /^\/api\/mcp$/, async ({ body }) => {
      try {
        await mcp.configure(typeof body.config === 'string' ? body.config : '');
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
      return mcp.status();
    }],
    ['GET', /^\/api\/tools$/, () => {
      const { password: _, ...account } = emailAccount(store) ?? ({} as Partial<Account>);
      return { search: { brave: !!braveKey(store) }, voice: voiceView(store), speech: speechView(store), captcha: captchaView(store), email: account.address ? account : null, addons: addonsView(mcp.config()), servers: mcp.status(), skills: listSkills(config.dataDir) };
    }],
    ['PUT', /^\/api\/tools\/voice$/, async ({ body }) => {
      if (body.off === true) return void store.setSecret('voice', '');
      await saveVoice(store, { url: optionalText(body, 'url'), key: optionalText(body, 'key'), model: optionalText(body, 'model') })
        .catch((error) => { throw new HttpError(400, errorText(error)); });
    }],
    ['PUT', /^\/api\/tools\/speech$/, async ({ body }) => {
      if (body.off === true) return void store.setSecret('speech', '');
      await saveSpeech(store, { url: optionalText(body, 'url'), key: optionalText(body, 'key'), model: optionalText(body, 'model'), voice: optionalText(body, 'voice') })
        .catch((error) => { throw new HttpError(400, errorText(error)); });
    }],
    ['PUT', /^\/api\/tools\/captcha$/, async ({ body }) => {
      if (body.off === true) return void store.setSecret('captcha', '');
      const balance = await saveCaptcha(store, { service: optionalText(body, 'service'), key: optionalText(body, 'key') })
        .catch((error) => { throw new HttpError(400, errorText(error)); });
      return { balance };
    }],
    ['PUT', /^\/api\/tools\/search$/, async ({ body }) => {
      if (body.off === true) return void store.setSecret('brave_search', '');
      const key = text(body, 'key');
      await checkBraveKey(key).catch((error) => { throw new HttpError(400, `The key did not work: ${errorText(error)}`); });
      store.setSecret('brave_search', key);
    }],
    ['PUT', /^\/api\/tools\/email$/, async ({ body }) => {
      if (body.off === true) return void store.setSecret('email', '');
      const account = mailbox(body, emailAccount(store));
      await checkAccount(account).catch((error) => { throw new HttpError(400, `Could not sign in. ${errorText(error)}`); });
      store.setSecret('email', JSON.stringify(account));
    }],
    ['PUT', /^\/api\/addons\/(\w+)$/, async ({ params: [id], body }) => {
      try {
        await mcp.configure(addAddon(mcp.config(), id!, body));
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
      return addonsView(mcp.config());
    }],
    ['POST', /^\/api\/connectors$/, async ({ body }) => {
      await mcp.configure(addConnector(mcp.config(), text(body, 'name').trim(), text(body, 'url').trim(), optionalText(body, 'clientId')?.trim(), optionalText(body, 'clientSecret')?.trim()));
    }],
    ['DELETE', /^\/api\/addons\/([\w-]+)$/, async ({ params: [id] }) => {
      await mcp.configure(removeAddon(mcp.config(), id!));
      return addonsView(mcp.config());
    }],
    ['DELETE', /^\/api\/skills\/([\w-]+)$/, ({ params: [name] }) => {
      try {
        deleteSkill(config.dataDir, name!);
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
    }],
    ['GET', /^\/api\/memories$/, () => listMemories(store)],
    ['DELETE', /^\/api\/memories\/(\d+)$/, ({ params: [id] }) => void forgetMemory(store, Number(id))],
    ['GET', /^\/api\/browser$/, () => browser.view()],
    ['POST', /^\/api\/browser\/take$/, () => browser.take()],
    ['POST', /^\/api\/browser\/return$/, () => browser.giveBack()],
    ['POST', /^\/api\/browser\/tab$/, ({ body }) => browser.select(text(body, 'id'))],
    ['POST', /^\/api\/browser\/navigate$/, ({ body }) => browser.navigate(text(body, 'url'))],
    ['POST', /^\/api\/browser\/(back|reload)$/, ({ params: [step] }) => browser.history(step === 'back' ? -1 : 0)],
    ['POST', /^\/api\/browser\/input$/, async ({ body }) => {
      const number = (key: string) => (typeof body[key] === 'number' && Number.isFinite(body[key]) ? body[key] : 0);
      const input: Input | undefined = body.type === 'click' ? { type: 'click', x: number('x'), y: number('y'), button: body.button === 'right' ? 'right' : 'left', count: Math.min(Math.max(number('count'), 1), 3) }
        : body.type === 'scroll' ? { type: 'scroll', x: number('x'), y: number('y'), dx: number('dx'), dy: number('dy') }
        : body.type === 'key' ? { type: 'key', key: text(body, 'key'), code: typeof body.code === 'string' ? body.code : '', modifiers: number('modifiers') & 15 }
        : body.type === 'text' && typeof body.text === 'string' ? { type: 'text', text: body.text.slice(0, 5000) } : undefined;
      if (!input) throw new HttpError(400, 'Unknown input.');
      try {
        await browser.input(input);
      } catch (error) {
        throw new HttpError(409, errorText(error));
      }
    }],
    ['GET', /^\/api\/secrets$/, () => secrets.names()],
    ['PUT', /^\/api\/secrets\/(\w+)$/, ({ params: [name], body }) => {
      if (!NAME.test(name!)) throw new HttpError(400, 'A name is capital letters, digits and _, starting with a letter, such as GITHUB_TOKEN.');
      secrets.save(name!, text(body, 'value'));
    }],
    ['DELETE', /^\/api\/secrets\/(\w+)$/, ({ params: [name] }) => void secrets.delete(name!)],
    ['GET', /^\/api\/routines$/, () => listRoutines(store)],
    ['DELETE', /^\/api\/routines\/(\d+)$/, ({ params: [id] }) => void deleteRoutine(store, Number(id))],
    ['PUT', /^\/api\/routines\/(\d+)$/, ({ params: [id], body }) => void pauseRoutine(store, Number(id), body.paused === true)],
    ['GET', /^\/api\/routines\/(\d+)\/key$/, ({ params: [id] }) => ({ key: hookKey(store, Number(id)) })],
    ['POST', /^\/api\/routines\/(\d+)\/run$/, async ({ params: [id] }) => {
      const { sessionId, ran } = await runNow(store, Number(id));
      if (ran) agent.wake(sessionId);
      return { ran };
    }],
    ['GET', /^\/api\/workflows$/, () => listWorkflows(store)],
    ['DELETE', /^\/api\/workflows\/(\d+)$/, ({ params: [id] }) => void deleteWorkflow(store, Number(id))],
    /** Runs in a chat, which decides what it may do without asking and where it asks. Waits for the last step. */
    ['POST', /^\/api\/workflows\/(\d+)\/run$/, async ({ params: [id], body }) => {
      const workflow = getWorkflow(store, Number(id));
      if (!workflow) throw new HttpError(404, 'This workflow no longer exists.');
      const sessionId = text(body, 'sessionId');
      requireSession(sessionId);
      try {
        return await runWorkflow(plugins, workflow, body.arguments ?? {}, { sessionId, signal: new AbortController().signal });
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
    }],
    ['GET', /^\/api\/usage$/, () => store.usageSince(Date.now() - 30 * 86_400_000)],

    ['GET', /^\/api\/passkeys$/, () => passkeys.list()],
    ['POST', /^\/api\/passkeys\/start$/, ({ body, request }) => {
      const origin = passkeyOrigin(request);
      const address = addressOf(request);
      const wait = Math.max(throttle.wait(address), throttle.wait('token'));
      if (wait) throw tooMany(wait);
      // A passkey outlives the cookie, so a stolen cookie alone must not be enough to add one.
      const off = twoFactor.state === 'off';
      const proof = text(body, 'code');
      if (!(off ? timingSafeEqual(sha256(proof), accessHash) : twoFactor.verify(proof))) {
        throttle.fail(address);
        throttle.fail('token');
        throw new HttpError(403, `The ${off ? 'access token' : 'code'} is not right.`);
      }
      return passkeys.creationOptions(origin);
    }],
    ['POST', /^\/api\/passkeys$/, ({ body, request }) => {
      const origin = passkeyOrigin(request);
      const name = text(body, 'name').slice(0, 60);
      try {
        passkeys.register(origin, name, body);
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
      notifier.alert({ kind: 'security', title: `A passkey was added: ${name}`, text: 'It signs in to Vantage. If it was not you, remove it under Settings, Account, then make a new access token, as the README says under "A new access token".' });
    }],
    ['DELETE', /^\/api\/passkeys\/([\w-]+)$/, ({ params: [id], request }) => {
      passkeys.remove(id!);
      // Whoever added it may still be signed in somewhere.
      store.db.prepare('DELETE FROM logins WHERE hash != ?').run(loginHash(request)!);
    }],
  ];

  /** One stream per open page. It starts with a full snapshot, so reconnecting needs no catching up. */
  function stream(request: IncomingMessage, response: ServerResponse, sessionId: string | null): void {
    response.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const send = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const onSession = (id: string, event: AgentEvent) => { if (id === sessionId) send('session', event.type === 'message' ? { ...event, message: light(event.message) } : event); };
    const onSessions = () => send('sessions', store.sessions().map((session) => ({ ...session, lastWords: store.lastWords(session.id) })));
    const onApprovals = () => send('approvals', permissions.waiting());
    const onTasks = () => send('tasks', tasks.running());
    const onAgents = () => send('agents', agents.states());
    for (const start of [onSessions, onApprovals, onTasks, onAgents]) start();
    if (sessionId) {
      const { partial, status, since } = agent.live(sessionId) ?? { partial: { text: '', thinking: '' }, status: { text: '' } };
      send('snapshot', { sessionId, messages: store.messages(sessionId).map(light), running: agent.isRunning(sessionId), partial, status, since, goal: goalOf(store, sessionId) ?? null });
      agent.events.on('session', onSession);
    }
    agent.events.on('sessions', onSessions);
    permissions.events.on('changed', onApprovals);
    tasks.events.on('changed', onTasks);
    agents.events.on('changed', onAgents);
    const heartbeat = setInterval(() => response.write(': \n\n'), 20_000);
    streams.add(response);
    response.on('close', () => {
      clearInterval(heartbeat);
      streams.delete(response);
      agent.events.off('session', onSession);
      agent.events.off('sessions', onSessions);
      permissions.events.off('changed', onApprovals);
      tasks.events.off('changed', onTasks);
      agents.events.off('changed', onAgents);
    });
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://vantage');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { ...HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
      response.end(JSON.stringify(body ?? {}));
    };

    if (url.pathname === '/healthz') {
      store.db.prepare('SELECT 1').get();
      return json(200, { ok: true });
    }
    const file = request.method === 'GET' ? FILES[url.pathname] : undefined;
    if (file) {
      const content = await readFile(file);
      // A font never changes under the same name, so it is fetched once. Everything else is checked on each load.
      const cache = file.endsWith('.woff2') ? 'public, max-age=31536000, immutable' : 'no-cache';
      response.writeHead(200, { ...HEADERS, 'content-type': TYPES[extname(file)] ?? TYPES['.js']!, 'cache-control': cache });
      return void response.end(content);
    }
    if (request.method === 'GET' && url.pathname === '/connectors/callback') {
      // Arrives from the app's sign-in page without our cookie. The one-time `state` inside is what vouches for it.
      // A page, not a redirect: a redirect that began on the app's site would reach Vantage without the cookie.
      let title = 'Connected';
      let note: string;
      try {
        note = `Vantage is signed in to ${await mcp.finishSignIn(url.searchParams)}. You can close this tab.`;
      } catch (error) {
        title = 'Not connected';
        note = errorText(error);
      }
      const escape = (value: string) => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      response.writeHead(200, { ...HEADERS, 'content-type': TYPES['.html']!, 'cache-control': 'no-store' });
      return void response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/style.css"><script src="/theme.js"></script><main class="login"><form><img src="/icon.svg" alt="" width="56" height="56"><h1>${title}</h1><p>${escape(note)}</p><a class="text-button" href="/">Open Vantage</a></form></main></html>`);
    }
    if (request.method === 'GET' && url.pathname === '/oauth/callback') {
      // Arrives from OpenAI's site without our cookie. The one-time `state` inside is what vouches for it.
      let outcome = 'connected';
      try {
        await models.chatgpt.finish(url.searchParams);
      } catch (error) {
        outcome = errorText(error);
      }
      response.writeHead(303, { ...HEADERS, location: `/#signin=${encodeURIComponent(outcome)}` });
      return void response.end();
    }
    const hook = request.method === 'POST' && /^\/hooks\/(\d+)$/.exec(url.pathname);
    if (hook) {
      // Called by other services, without our cookie. The routine's own key is what vouches for the call.
      const header = (name: string) => [request.headers[name]].flat()[0];
      try {
        const sessionId = receiveHook(store, Number(hook[1]), {
          authorization: header('authorization'), signature: header('x-hub-signature-256'),
          key: url.searchParams.get('key') ?? undefined, body: await readBody(request, MAX_HOOK_BODY),
        });
        if (sessionId) agent.wake(sessionId);
      } catch (error) {
        throw new HttpError((error as { status?: number }).status ?? 500, errorText(error));
      }
      return json(202, { accepted: true });
    }
    // The sign-in page asks for a code only where one is needed.
    if (request.method === 'GET' && url.pathname === '/api/login') return json(200, { twoStep: twoFactor.state !== 'off' });
    // The only place a browser gets signed in: with the token and a code, or with a passkey.
    const login = request.method === 'POST' && /^\/api\/login(\/passkey(\/start)?)?$/.exec(url.pathname);
    if (login) {
      const address = addressOf(request);
      // Someone with the token but not the code holds up the token, not passkeys.
      const wait = Math.max(throttle.wait(address), login[1] ? 0 : throttle.wait('token'));
      if (wait) throw tooMany(wait);
      if (login[2]) return json(200, passkeys.requestOptions(passkeyOrigin(request)));
      const body = await readJson(request);
      if (login[1]) {
        const origin = passkeyOrigin(request);
        try {
          passkeys.signIn(origin, body);
        } catch (error) {
          throttle.fail(address);
          throw new HttpError(401, errorText(error));
        }
      } else {
        if (twoFactor.state === 'unset') throw new HttpError(403, 'Two-step sign-in is not set up yet. On the server, run: as-vantage podman exec -it vantage node src/setup.ts --credentials');
        const tokenRight = timingSafeEqual(sha256(text(body, 'token')), accessHash);
        const off = twoFactor.state === 'off';
        if (!tokenRight || !(off || twoFactor.verify(text(body, 'code')))) {
          throttle.fail(address);
          if (tokenRight) {
            // Whoever this is has the token. Slow everyone down, and tell the owner.
            throttle.fail('token');
            notifier.alert({ kind: 'security', title: 'Someone used your access token with a wrong code.', text: `From ${address}. If it was not you, make a new access token, as the README says under "A new access token".` });
          }
          throw new HttpError(401, off ? 'The access token is not right.' : 'The access token or the code is not right.');
        }
        throttle.succeed('token');
      }
      throttle.succeed(address);
      const value = randomBytes(32).toString('base64url');
      store.db.prepare('DELETE FROM logins WHERE expires_at < ?').run(Date.now());
      store.db.prepare('INSERT INTO logins VALUES (?, ?)').run(sha256(value).toString('hex'), Date.now() + LOGIN_DAYS * 86_400_000);
      return json(200, {}, { 'set-cookie': cookie(value, LOGIN_DAYS * 86_400) });
    }

    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found.');
    if (!signedIn(request)) throw new HttpError(401, 'Sign in first.');
    const upload = request.method === 'POST' && /^\/api\/sessions\/([\w-]+)\/files$/.exec(url.pathname);
    if (upload) {
      // Raw bytes, which a cross-site form cannot send without the browser asking us first.
      if (request.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, 'Expected the file itself.');
      requireSession(upload[1]!);
      const name = decodeURIComponent(String(request.headers['x-file-name'] ?? 'file'));
      const path = await saveUpload(config.dataDir, name, await readBody(request, MAX_UPLOAD));
      return json(200, { path });
    }
    if (request.method === 'POST' && url.pathname === '/api/transcribe') {
      // Audio, which a cross-site form cannot send either.
      const type = String(request.headers['content-type'] ?? '');
      if (!type.startsWith('audio/')) throw new HttpError(415, 'Expected a recording.');
      try {
        return json(200, { text: await transcribe(store, await readBody(request, MAX_AUDIO), type) });
      } catch (error) {
        throw new HttpError(400, errorText(error));
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/speech') {
      const id = (await readJson(request)).messageId;
      if (!Number.isSafeInteger(id)) throw new HttpError(400, 'Say which reply to read, as messageId.');
      const audio = await speakMessage(store, id as number, 'mp3').catch((error) => { throw new HttpError(400, errorText(error)); });
      response.writeHead(200, { ...HEADERS, 'content-type': SPOKEN.mp3, 'content-length': String(audio.length), 'cache-control': 'private, no-store' });
      return void response.end(audio);
    }
    const download = request.method === 'GET' && /^\/api\/files\/(.+)$/.exec(url.pathname);
    if (download) {
      const path = workspacePath(decodeURIComponent(download[1]!));
      const size = await fileSize(config.dataDir, path);
      if (size === undefined) throw new HttpError(404, 'There is no such file in the workspace.');
      const picture = pictureType(path);
      const name = encodeURIComponent(path.split('/').at(-1)!);
      // Only pictures show in the page. Anything else downloads, so a file the bot made can never run as this site.
      response.writeHead(200, {
        ...HEADERS, 'content-type': picture ?? 'application/octet-stream', 'content-length': String(size), 'cache-control': 'private, no-cache',
        'content-disposition': `${picture ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`, 'content-security-policy': "default-src 'none'; sandbox",
      });
      return void streamWorkspaceFile(config.dataDir, path).pipe(response);
    }
    const shown = request.method === 'GET' && /^\/api\/pictures\/(\d+)\/(\d+)$/.exec(url.pathname);
    if (shown) {
      const picture = store.picture(Number(shown[1]), Number(shown[2]));
      if (!picture) throw new HttpError(404, 'This picture no longer exists.');
      response.writeHead(200, { ...HEADERS, 'content-type': picture.mediaType, 'content-length': String(picture.bytes.length), 'cache-control': 'private, no-cache', 'content-security-policy': "default-src 'none'; sandbox" });
      return void response.end(picture.bytes);
    }
    if (request.method === 'GET' && url.pathname === '/api/browser/stream') {
      response.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      const send = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const done = new AbortController();
      const onChanged = () => send('view', browser.view());
      browser.events.on('changed', onChanged);
      streams.add(response);
      response.on('close', () => {
        done.abort();
        streams.delete(response);
        browser.events.off('changed', onChanged);
      });
      onChanged();
      // Frames can come faster than a phone takes them. A frame still on its way is dropped, not queued.
      browser.watch(({ data }) => { if (response.writableLength < 1_000_000) send('frame', data); }, done.signal)
        .then(onChanged, (error) => send('failed', errorText(error)));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/events') {
      const sessionId = url.searchParams.get('session');
      return stream(request, response, sessionId && store.session(sessionId) ? sessionId : null);
    }
    const body = request.method === 'GET' ? {} : await readJson(request);
    if (url.pathname === '/api/logout') {
      store.db.prepare('DELETE FROM logins WHERE hash = ?').run(loginHash(request)!);
      return json(200, {}, { 'set-cookie': cookie('', 0) });
    }
    for (const [method, pattern, route] of routes) {
      const match = method === request.method && pattern.exec(url.pathname);
      if (match) return json(200, await route({ params: match.slice(1), body, request }));
    }
    throw new HttpError(404, 'Not found.');
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log('error', 'http.failed', { path: request.url?.split('?')[0], error: errorText(error) });
      if (response.headersSent) return void response.destroy();
      response.writeHead(status, { ...HEADERS, 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: errorText(error) }));
    });
  });
  // Event streams never finish by themselves and would hold up a shutdown.
  const close = server.close.bind(server);
  server.close = (callback) => {
    close(callback);
    streams.forEach((response) => response.end());
    return server;
  };
  return server;
}
