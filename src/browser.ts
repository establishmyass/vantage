import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Duplex, Readable, Writable } from 'node:stream';
import { errorText, log } from './log.ts';
import type { Plugin } from './plugins.ts';
import { press } from './keys.ts';
import { launch, moveHome } from './sandbox.ts';
import { screenTools } from './screen.ts';
import { accept, type Peer } from './websocket.ts';

/**
 * The one browser the bot and the user share. It keeps its profile on disk, so a login survives restarts. The bot
 * drives it through the browser add-on, and the user can watch it live and take control, such as to sign in, enter
 * a code or solve a puzzle, then hand it back. While the user holds it, the bot's browser tools wait their turn.
 *
 * Chromium speaks DevTools only over a pipe that the kernel holds, never on a port. The add-on reaches it through
 * the kernel, at a private address that only the MCP servers' user can read.
 */

/** Where an MCP server's settings name the shared browser. Vantage puts in the private address as the server starts. */
export const BROWSER_ENDPOINT = '{{browser}}';
const START_TIMEOUT_MS = 30_000;
const SCREENCAST = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 };
/** What the add-on may not do while the user holds the browser: type, click, or move a page elsewhere. */
const USER_ONLY = /^(Input\.|Page\.(navigate|reload)|Target\.createTarget$)/;

type Handler = (params: any, sessionId?: string) => void;

/** The kernel's side of DevTools. Pages are reached through flattened sessions on it. */
class Cdp {
  #write: (message: object) => void;
  #next = 1;
  #pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  #handlers = new Map<string, Set<Handler>>();
  #ended = Promise.withResolvers<void>();
  #done = false;
  closed = this.#ended.promise;

  constructor(write: (message: object) => void) {
    this.#write = write;
  }

  receive(message: any): void {
    if (message.id) {
      const waiting = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      if (message.error) waiting?.reject(new Error(message.error.message));
      else waiting?.resolve(message.result);
    } else for (const handler of this.#handlers.get(message.method) ?? []) handler(message.params, message.sessionId);
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.#done) return Promise.reject(new Error('The browser closed.'));
    const id = this.#next++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { resolve, reject });
    this.#write({ id, method, params, ...(sessionId && { sessionId }) });
    return promise;
  }

  /** Returns how to stop listening. */
  on(method: string, handler: Handler): () => void {
    if (!this.#handlers.has(method)) this.#handlers.set(method, new Set());
    this.#handlers.get(method)!.add(handler);
    return () => { this.#handlers.get(method)!.delete(handler); };
  }

  close(): void {
    if (this.#done) return;
    this.#done = true;
    for (const { reject } of this.#pending.values()) reject(new Error('The browser closed.'));
    this.#pending.clear();
    this.#ended.resolve();
  }
}

/** Who speaks on the pipe. An add-on's connection works in a session of its own on the browser, its `root`. */
type Client = { deliver: (message: any) => void; root?: string };

/**
 * Chromium's one DevTools pipe, shared: NUL-delimited JSON, commands on fd 3 and replies on fd 4. Each client's
 * message ids are rewritten so replies find their way back. An add-on's connection gets a browser session of its
 * own, which acts like a connection to itself, so its events and the sessions it opens go to it alone. The rest,
 * the root's own events among them, are the kernel's.
 */
class Pipe {
  readonly kernel: Cdp;
  #self: Client;
  #out: Writable;
  #next = 1;
  #pending = new Map<number, { client: Client; id: unknown }>();
  /** Who opened each session, the kernel's own included. */
  #owners = new Map<string, Client>();
  /** The tab each session is on. */
  #targets = new Map<string, string>();
  #peers = new Set<Peer>();
  #userHolds: () => boolean;
  #onFront: (targetId: string) => void;

  constructor(out: Writable, input: Readable, userHolds: () => boolean, onFront: (targetId: string) => void) {
    this.#out = out;
    this.#userHolds = userHolds;
    this.#onFront = onFront;
    this.#self = { deliver: (message) => this.kernel.receive(message) };
    this.kernel = new Cdp((message) => this.#send(this.#self, message));
    let parts: Buffer[] = [];
    input.on('data', (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end !== -1; start = end + 1, end = chunk.indexOf(0, start)) {
        parts.push(chunk.subarray(start, end));
        const text = Buffer.concat(parts).toString();
        parts = [];
        try {
          this.#receive(JSON.parse(text));
        } catch (error) {
          log('warn', 'browser.bad_message', { error: errorText(error) });
        }
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    });
    input.on('close', () => this.close());
    input.on('error', () => this.close());
    out.on('error', () => this.close());
  }

  #send(client: Client, message: any): void {
    const id = this.#next++;
    this.#pending.set(id, { client, id: message.id });
    this.#out.write(`${JSON.stringify({ ...message, id, sessionId: message.sessionId ?? client.root })}\0`);
  }

  #receive(message: any): void {
    if (message.id !== undefined) {
      const waiting = this.#pending.get(message.id);
      if (!waiting) return;
      this.#pending.delete(message.id);
      return this.#deliver(waiting.client, { ...message, id: waiting.id });
    }
    const client = message.sessionId === undefined ? this.#self : this.#owners.get(message.sessionId);
    // A session is announced to its parent before anything else arrives on it, so an unknown one belonged to a client that left.
    if (!client) return;
    if (message.method === 'Target.attachedToTarget') {
      this.#owners.set(message.params.sessionId, client);
      this.#targets.set(message.params.sessionId, message.params.targetInfo.targetId);
    }
    if (message.method === 'Target.detachedFromTarget') {
      this.#owners.delete(message.params.sessionId);
      this.#targets.delete(message.params.sessionId);
    }
    this.#deliver(client, message);
  }

  #deliver(client: Client, message: any): void {
    if (client.root && message.sessionId === client.root) delete message.sessionId;
    client.deliver(message);
  }

  /** Lets an add-on's connection in, working in `root`, a session on the browser the kernel opened for it. */
  join(peer: Peer, root: string): void {
    const client: Client = { deliver: (message) => peer.send(JSON.stringify(message)), root };
    this.#owners.set(root, client);
    this.#peers.add(peer);
    peer.on('message', (text) => {
      let message: any;
      try {
        message = JSON.parse(text);
      } catch {
        return peer.close(1007);
      }
      if (typeof message?.id !== 'number' || typeof message.method !== 'string') return peer.close(1007);
      const fail = (text: string) => client.deliver({ id: message.id, error: { code: -32000, message: text }, ...(message.sessionId && { sessionId: message.sessionId }) });
      if (message.sessionId !== undefined && this.#owners.get(message.sessionId) !== client) return fail('Session with given id not found.');
      if (this.#userHolds() && USER_ONLY.test(message.method)) return fail('The user has taken control of the browser. Wait until they hand it back.');
      // The add-on switches tabs this way, and Chromium tells nobody.
      if (message.method === 'Page.bringToFront') this.#onFront(this.#targets.get(message.sessionId) ?? '');
      this.#send(client, message);
    });
    peer.on('close', () => {
      this.#peers.delete(peer);
      for (const [sessionId, owner] of this.#owners) {
        if (owner !== client) continue;
        this.#owners.delete(sessionId);
        this.#targets.delete(sessionId);
      }
      // Closing its session closes every page session it opened, as a closed connection would.
      void this.kernel.send('Target.detachFromTarget', { sessionId: root }).catch(() => {});
    });
  }

  close(): void {
    this.kernel.close();
    for (const peer of this.#peers) peer.close(1001);
    this.#out.destroy();
  }
}

export type Holder = 'bot' | 'user';
export type Tab = { id: string; url: string; title: string };
export type View = { running: boolean; holder: Holder; active: string | null; tabs: Tab[] };
export type Frame = { data: string };
/** The tab in front, for as long as something works on it. What it listens for ends with the work. */
export type Page = {
  id: string;
  send: <T = any>(method: string, params?: object) => Promise<T>;
  on: (method: string, handler: (params: any) => void) => void;
};
export type Input =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; count?: number }
  | { type: 'scroll'; x: number; y: number; dx?: number; dy: number }
  | { type: 'key'; key: string; code?: string; modifiers?: number }
  | { type: 'text'; text: string };

/** The full form of an address someone typed. Only the web opens, not files or the browser's own pages. */
export function webAddress(address: string): string {
  const url = /^[a-z][\w+.-]*:/i.test(address) ? address : `https://${address}`;
  if (!/^https?:/i.test(url) && url !== 'about:blank') throw new Error('Only web addresses open here.');
  return url;
}

export class Browser {
  readonly events = new EventEmitter<{ changed: []; frame: [Frame]; returned: [] }>().setMaxListeners(0);
  holder: Holder = 'bot';
  /** How often the user took it, so work that began before can tell even after they gave it back. */
  takeovers = 0;
  #dataDir: string;
  #executable: string;
  #process: ChildProcess | undefined;
  #cdp: Cdp | undefined;
  #pipe: Pipe | undefined;
  #endpoint: Promise<string> | undefined;
  #server: Server | undefined;
  #starting: Promise<void> | undefined;
  #tabs = new Map<string, Tab>();
  #active: string | null = null;
  #cast: { targetId: string; sessionId: string; width: number; height: number } | undefined;
  #watchers = 0;
  #recasting = Promise.resolve();
  #closed = false;
  #userAgent: string | undefined;

  constructor(dataDir: string, executable = '/usr/bin/chromium') {
    this.#dataDir = dataDir;
    this.#executable = executable;
  }

  view(): View {
    return { running: !!this.#cdp, holder: this.holder, active: this.#active, tabs: [...this.#tabs.values()] };
  }

  /** Starts the browser if it is not running. Safe to call from many places at once. */
  ensure(): Promise<void> {
    if (this.#cdp && !this.#starting) return Promise.resolve();
    this.#starting ??= this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  async #start(): Promise<void> {
    if (this.#closed) throw new Error('Vantage is stopping.');
    // Before it had a user of its own, the browser ran as the MCP servers' user and kept its profile there.
    moveHome(this.#dataDir, 'mcp', 'browser-profile', 'browser', 'profile');
    const profile = join(this.#dataDir, 'home/browser/profile');
    // A lock left by a container that no longer exists would keep Chromium from opening the profile.
    const { file, args, env, cwd } = launch(this.#dataDir, 'browser', ['sh', '-c', 'mkdir -p "$1" downloads && rm -f "$1"/Singleton* && shift && exec "$@"', 'sh', profile,
      this.#executable, '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--password-store=basic', '--window-size=1280,860', '--lang=en-US', `--user-data-dir=${profile}`,
      '--remote-debugging-pipe', ...(this.#userAgent ? [`--user-agent=${this.#userAgent}`] : []), 'about:blank']);
    // DevTools goes over fds 3 and 4. setpriv and sh pass them on as they exec.
    const child = spawn(file, args, { env, cwd, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
    const pipe = new Pipe(child.stdio[3] as Writable, child.stdio[4] as Readable, () => this.holder === 'user', (targetId) => {
      if (!this.#tabs.has(targetId) || targetId === this.#active) return;
      this.#show(targetId);
      this.events.emit('changed');
    });
    const cdp = pipe.kernel;
    this.#process = child;
    this.#pipe = pipe;
    this.#cdp = cdp;
    child.on('exit', (code) => {
      pipe.close();
      if (this.#process !== child) return;
      this.#process = undefined;
      if (!this.#closed) log('warn', 'browser.exited', { code });
    });
    void cdp.closed.then(() => {
      if (this.#cdp !== cdp) return;
      this.#cdp = undefined;
      this.#pipe = undefined;
      this.#cast = undefined;
      this.#tabs.clear();
      this.#active = null;
      this.events.emit('changed');
    });
    const track = ({ targetInfo: info }: { targetInfo: { targetId: string; type: string; url: string; title: string } }) => {
      if (info.type !== 'page') return;
      const known = this.#tabs.get(info.targetId);
      this.#tabs.set(info.targetId, { id: info.targetId, url: info.url, title: info.title });
      // The tab the bot just opened or moved on is the one worth watching.
      if (!known || known.url !== info.url) this.#show(info.targetId);
      this.events.emit('changed');
    };
    cdp.on('Target.targetCreated', track);
    cdp.on('Target.targetInfoChanged', track);
    cdp.on('Target.targetDestroyed', ({ targetId }) => {
      this.#tabs.delete(targetId);
      if (this.#active === targetId) this.#show([...this.#tabs.keys()].at(-1) ?? null);
      this.events.emit('changed');
    });
    cdp.on('Page.screencastFrame', ({ data, metadata, sessionId: frameId }, sessionId) => {
      if (!this.#cast || sessionId !== this.#cast.sessionId) return;
      this.#cast.width = metadata.deviceWidth;
      this.#cast.height = metadata.deviceHeight;
      void cdp.send('Page.screencastFrameAck', { sessionId: frameId }, sessionId).catch(() => {});
      this.events.emit('frame', { data });
    });
    // A page that moves to another site gets a new renderer, and the frames stop with the old one.
    cdp.on('Page.frameNavigated', ({ frame }, sessionId) => {
      if (frame.parentId || sessionId !== this.#cast?.sessionId) return;
      void cdp.send('Page.startScreencast', SCREENCAST, sessionId).catch(() => {});
    });
    // Titles arrive after the address, and Chromium does not always say when.
    cdp.on('Page.loadEventFired', (_, sessionId) => {
      const cast = this.#cast;
      if (!cast || sessionId !== cast.sessionId) return;
      void cdp.send('Target.getTargetInfo', { targetId: cast.targetId }).then(({ targetInfo }) => track({ targetInfo }), () => {});
    });
    // Chromium reads the pipe once it is up, so the first answer says it started.
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      kill(child);
    }, START_TIMEOUT_MS);
    try {
      await cdp.send('Target.setDiscoverTargets', { discover: true });
    } catch {
      throw new Error(late ? 'The browser did not start in time.' : 'The browser quit as it started.');
    } finally {
      clearTimeout(timer);
    }
    // Sites show more CAPTCHAs to a browser that calls itself HeadlessChrome. So it starts again as the Chrome it is.
    if (!this.#userAgent) {
      const { userAgent } = await cdp.send<{ userAgent: string }>('Browser.getVersion');
      this.#userAgent = userAgent.replace('HeadlessChrome/', 'Chrome/');
      if (this.#userAgent !== userAgent) {
        this.#process = undefined;
        this.#cdp = undefined;
        this.#pipe = undefined;
        this.#tabs.clear();
        this.#active = null;
        const exited = new Promise((resolve) => child.once('exit', resolve));
        await cdp.send('Browser.close').catch(() => {});
        await exited;
        return this.#start();
      }
    }
    // Downloads land where the bot's shell and the user's download links reach them.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(this.#dataDir, 'workspace/downloads'), eventsEnabled: false }).catch(() => {});
    log('info', 'browser.started', {});
    this.events.emit('changed');
  }

  /** The private address the browser add-on joins at, the same for as long as Vantage runs. */
  endpoint(): Promise<string> {
    this.#endpoint ??= this.#listen();
    return this.#endpoint;
  }

  async #listen(): Promise<string> {
    if (this.#closed) throw new Error('Vantage is stopping.');
    const path = `/${randomBytes(32).toString('base64url')}`;
    const server = createServer((_, response) => response.writeHead(404).end());
    server.on('upgrade', (request, socket, head) => void this.#join(request, socket, head, path));
    this.#server = server;
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  }

  /** A connection to the address. Only one that knows the path gets in, and only once the browser runs. */
  async #join(request: IncomingMessage, socket: Duplex, head: Buffer, path: string): Promise<void> {
    socket.on('error', () => socket.destroy());
    const given = Buffer.from(request.url ?? '');
    if (given.length !== path.length || !timingSafeEqual(given, Buffer.from(path))) return void socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    try {
      await this.ensure();
      const pipe = this.#pipe!;
      const { sessionId } = await pipe.kernel.send<{ sessionId: string }>('Target.attachToBrowserTarget');
      const peer = socket.destroyed ? undefined : accept(request, socket, head);
      if (peer) pipe.join(peer, sessionId);
      else void pipe.kernel.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    } catch (error) {
      log('warn', 'browser.join_failed', { error: errorText(error) });
      socket.destroy();
    }
  }

  /** Switches what viewers see. Frames only flow while someone watches. */
  #show(targetId: string | null): void {
    this.#active = targetId;
    void this.#recast().catch((error) => log('warn', 'browser.cast_failed', { error: errorText(error) }));
  }

  /** One switch at a time, or two could attach to the same page. */
  #recast(): Promise<void> {
    this.#recasting = this.#recasting.then(() => this.#recastNow(), () => this.#recastNow());
    return this.#recasting;
  }

  async #recastNow(): Promise<void> {
    const cdp = this.#cdp;
    if (!cdp) return;
    const want = this.#watchers > 0 ? this.#active : null;
    if (this.#cast?.targetId === want) return;
    if (this.#cast) {
      const { sessionId } = this.#cast;
      this.#cast = undefined;
      await cdp.send('Page.stopScreencast', {}, sessionId).catch(() => {});
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
    if (!want) return;
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: want, flatten: true });
    this.#cast = { targetId: want, sessionId, width: 1280, height: 860 };
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.startScreencast', SCREENCAST, sessionId);
  }

  /** Streams frames to `onFrame` until `signal` ends. Starts the browser if needed. */
  async watch(onFrame: (frame: Frame) => void, signal: AbortSignal): Promise<void> {
    await this.ensure();
    if (signal.aborted) return;
    this.#watchers++;
    this.events.on('frame', onFrame);
    signal.addEventListener('abort', () => {
      this.#watchers--;
      this.events.off('frame', onFrame);
      void this.#recast().catch(() => {});
    }, { once: true });
    if (!this.#active) this.#active = [...this.#tabs.keys()].at(-1) ?? null;
    if (!this.#active) await this.#cdp!.send('Target.createTarget', { url: 'about:blank' });
    await this.#recast();
  }

  select(targetId: string): void {
    if (!this.#tabs.has(targetId)) throw new Error('That tab is closed.');
    this.#show(targetId);
    void this.#cdp?.send('Target.activateTarget', { targetId }).catch(() => {});
    this.events.emit('changed');
  }

  take(): void {
    this.takeovers++;
    this.holder = 'user';
    this.events.emit('changed');
  }

  giveBack(): void {
    if (this.holder === 'bot') return;
    this.holder = 'bot';
    this.events.emit('changed');
    this.events.emit('returned');
  }

  /** What the user does in the live view. Only while they hold the browser, so the two never fight over a page. */
  async input(event: Input): Promise<void> {
    if (this.holder !== 'user') throw new Error('Take control of the browser first.');
    const cdp = this.#cdp;
    const cast = this.#cast;
    if (!cdp || !cast) throw new Error('The browser is not open.');
    const send = (method: string, params: object) => cdp.send(method, params, cast.sessionId);
    if (event.type === 'click' || event.type === 'scroll') {
      const x = Math.round(Math.min(Math.max(event.x, 0), 1) * cast.width);
      const y = Math.round(Math.min(Math.max(event.y, 0), 1) * cast.height);
      if (event.type === 'scroll') return void await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: event.dx ?? 0, deltaY: event.dy });
      const button = event.button ?? 'left';
      const clickCount = event.count ?? 1;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
      return void await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
    }
    if (event.type === 'text') return void await send('Input.insertText', { text: event.text });
    for (const stroke of press(event.key, event.modifiers, event.code)) await send('Input.dispatchKeyEvent', stroke);
  }

  async navigate(address: string): Promise<void> {
    if (this.holder !== 'user') throw new Error('Take control of the browser first.');
    const url = webAddress(address);
    if (!this.#cast) throw new Error('The browser is not open.');
    await this.#cdp!.send('Page.navigate', { url }, this.#cast.sessionId);
  }

  async history(step: -1 | 0): Promise<void> {
    if (this.holder !== 'user') throw new Error('Take control of the browser first.');
    if (!this.#cast) throw new Error('The browser is not open.');
    await this.#cdp!.send(step ? 'Runtime.evaluate' : 'Page.reload', step ? { expression: 'history.back()' } : {}, this.#cast.sessionId);
  }

  /** Works on the tab in front over a DevTools session of its own. */
  async page<T>(work: (page: Page) => Promise<T>): Promise<T> {
    const cdp = this.#cdp;
    const id = this.#active;
    if (!cdp || !id) throw new Error('No page is open in the browser.');
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: id, flatten: true });
    const stops: (() => void)[] = [];
    try {
      return await work({
        id,
        send: (method, params) => cdp.send(method, params, sessionId),
        on: (method, handler) => void stops.push(cdp.on(method, (params, from) => { if (from === sessionId) handler(params); })),
      });
    } finally {
      stops.forEach((stop) => stop());
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  }

  /** Runs a script in the tab the bot is on, and returns what it gives back. */
  evaluate(expression: string): Promise<unknown> {
    return this.page(async ({ send }) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    });
  }

  /** Asks Chromium to quit, so it writes its cookies to disk, and stops it if it does not. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#server?.close();
    const child = this.#process;
    if (!child?.pid) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await this.#cdp?.send('Browser.close').catch(() => {});
    const timer = setTimeout(() => kill(child), 5000);
    await exited;
    clearTimeout(timer);
  }
}

function kill(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

export const HANDOFF = 'Take over the browser';
export const DONE = 'Done';

/** Sight of the browser and hands on it, both turned away while the user holds it, and a way for the bot to hand it to them. */
export const browserTools = (browser: Browser): Plugin => ({
  name: 'computer',
  setup({ permissions, agent, store, guard, setTools, onClose }) {
    const refused = new Set<string>();
    onClose(() => browser.close());
    /** What to tell a chat that wants the browser while the user has it. It hears when they are done. */
    const held = (sessionId: string) => {
      refused.add(sessionId);
      return 'The user has taken control of the browser. Leave it to them: end your turn, or carry on with something else. You will get a message here when they hand it back.';
    };
    guard(async (call, { sessionId }) => {
      if (!/^(browser__|screen_)/.test(call.name)) return undefined;
      if (browser.holder === 'user') return held(sessionId);
      return browser.ensure().then(() => undefined, (error) => `The browser did not start: ${errorText(error)}`);
    });
    browser.events.on('returned', () => {
      for (const approval of permissions.waiting()) if (approval.title === HANDOFF) permissions.answer(approval.id, DONE);
      for (const sessionId of refused) {
        store.enqueue(sessionId, 'The user handed the browser back. The page may have changed, so take a new snapshot before you go on.', 'Browser');
        agent.wake(sessionId);
      }
      refused.clear();
    });
    setTools([...screenTools(browser, held), {
      name: 'browser_handoff',
      safe: true,
      chatOnly: true,
      description: 'Hand the browser to the user for a step only they can do: a passkey, a code that only reaches their phone, a CAPTCHA that browser_captcha could not solve, a payment or an identity check. Sign in yourself first when you can, with their saved secrets and codes. They watch the page live, do the step, and hand it back. Leave the browser on the page where the step is, and say exactly what to do.',
      input: {
        type: 'object', additionalProperties: false, required: ['reason'],
        properties: { reason: { type: 'string', minLength: 1, description: 'What the user should do, such as "Sign in to your bank, then hand the browser back."' } },
      },
      async run({ reason }: { reason: string }, { sessionId, signal, source, callId }) {
        browser.take();
        const answer = await permissions.question({ sessionId, signal, source: source ?? 'Vantage', title: HANDOFF, detail: reason, options: [DONE], id: callId });
        browser.giveBack();
        return `The user is done${answer === DONE ? '' : ` and says: ${answer}`}. The page may have changed, so take a new snapshot before you go on.`;
      },
    }]);
  },
});
