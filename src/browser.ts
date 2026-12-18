import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { errorText, log } from './log.ts';
import type { Plugin } from './plugins.ts';
import { launch } from './sandbox.ts';

/**
 * The one browser the bot and the user share. It keeps its profile on disk, so a login survives restarts. The bot
 * drives it through the browser add-on, and the user can watch it live and take control, such as to sign in, enter
 * a code or solve a puzzle, then hand it back. While the user holds it, the bot's browser tools wait their turn.
 */

// shortcut: anything in the container can reach this port, the bot's shell included, so it could read the browser's
// logins. Move Chromium to --remote-debugging-pipe behind a relay with a key if the shell must be kept out.
export const CDP_PORT = 9222;
export const CDP_ADDRESS = `http://127.0.0.1:${CDP_PORT}`;
const START_TIMEOUT_MS = 30_000;
const SCREENCAST = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 1280 };

type Handler = (params: any, sessionId?: string) => void;

/** One DevTools connection. Pages are reached through flattened sessions on it. */
class Cdp {
  #socket: WebSocket;
  #next = 1;
  #pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  #handlers = new Map<string, Set<Handler>>();
  closed: Promise<void>;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.id) {
        const waiting = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) waiting?.reject(new Error(message.error.message));
        else waiting?.resolve(message.result);
      } else for (const handler of this.#handlers.get(message.method) ?? []) handler(message.params, message.sessionId);
    };
    this.closed = new Promise((resolve) => {
      socket.onclose = () => {
        for (const { reject } of this.#pending.values()) reject(new Error('The browser closed.'));
        this.#pending.clear();
        resolve();
      };
    });
  }

  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolve(new Cdp(socket));
      socket.onerror = () => reject(new Error('Could not reach the browser.'));
    });
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.#next++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { resolve, reject });
    this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    return promise;
  }

  on(method: string, handler: Handler): void {
    if (!this.#handlers.has(method)) this.#handlers.set(method, new Set());
    this.#handlers.get(method)!.add(handler);
  }

  close(): void {
    this.#socket.close();
  }
}

export type Holder = 'bot' | 'user';
export type Tab = { id: string; url: string; title: string };
export type View = { running: boolean; holder: Holder; active: string | null; tabs: Tab[] };
export type Frame = { data: string };
export type Input =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; count?: number }
  | { type: 'scroll'; x: number; y: number; dx?: number; dy: number }
  | { type: 'key'; key: string; code?: string; modifiers?: number }
  | { type: 'text'; text: string };

/** Keys that need their Windows key code for pages to see them. Printable ones carry their own text. */
const KEYS: Record<string, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32,
};

export class Browser {
  readonly events = new EventEmitter<{ changed: []; frame: [Frame]; returned: [] }>().setMaxListeners(0);
  holder: Holder = 'bot';
  #dataDir: string;
  #executable: string;
  #process: ChildProcess | undefined;
  #cdp: Cdp | undefined;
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
    if (this.#cdp) return Promise.resolve();
    this.#starting ??= this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  async #start(): Promise<void> {
    if (this.#closed) throw new Error('Vantage is stopping.');
    const profile = join(this.#dataDir, 'home/mcp/browser-profile');
    // A lock left by a container that no longer exists would keep Chromium from opening the profile.
    const { file, args, env, cwd } = launch(this.#dataDir, 'mcp', ['sh', '-c', 'mkdir -p "$1" downloads && rm -f "$1"/Singleton* && shift && exec "$@"', 'sh', profile,
      this.#executable, '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--password-store=basic', '--window-size=1280,860', '--lang=en-US', `--user-data-dir=${profile}`,
      '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${CDP_PORT}`, ...(this.#userAgent ? [`--user-agent=${this.#userAgent}`] : []), 'about:blank']);
    const child = spawn(file, args, { env, cwd, stdio: 'ignore', detached: true });
    this.#process = child;
    child.on('exit', (code) => {
      if (this.#process !== child) return;
      this.#process = undefined;
      this.#cdp?.close();
      if (!this.#closed) log('warn', 'browser.exited', { code });
    });
    const deadline = Date.now() + START_TIMEOUT_MS;
    let url: string | undefined;
    while (!url) {
      if (!this.#process) throw new Error('The browser quit as it started.');
      if (Date.now() > deadline) throw new Error('The browser did not start in time.');
      url = await fetch(`${CDP_ADDRESS}/json/version`).then((response) => response.json()).then((info: any) => info.webSocketDebuggerUrl, () => undefined);
      if (!url) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const cdp = await Cdp.open(url);
    // Sites show more CAPTCHAs to a browser that calls itself HeadlessChrome. So it starts again as the Chrome it is.
    if (!this.#userAgent) {
      const { userAgent } = await cdp.send<{ userAgent: string }>('Browser.getVersion');
      this.#userAgent = userAgent.replace('HeadlessChrome/', 'Chrome/');
      if (this.#userAgent !== userAgent) {
        this.#process = undefined;
        const exited = new Promise((resolve) => child.once('exit', resolve));
        await cdp.send('Browser.close').catch(() => {});
        await exited;
        return this.#start();
      }
    }
    this.#cdp = cdp;
    void cdp.closed.then(() => {
      if (this.#cdp !== cdp) return;
      this.#cdp = undefined;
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
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    // Downloads land where the bot's shell and the user's download links reach them.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(this.#dataDir, 'workspace/downloads'), eventsEnabled: false }).catch(() => {});
    log('info', 'browser.started', {});
    this.events.emit('changed');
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
    const modifiers = event.modifiers ?? 0;
    // Ctrl or Cmd with a letter is a shortcut, not text.
    const text = event.key.length === 1 && !(modifiers & 6) ? event.key : event.key === 'Enter' ? '\r' : undefined;
    const keyCode = KEYS[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase().charCodeAt(0) : 0);
    const common = { key: event.key, code: event.code ?? '', modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...common, ...(text && { text, unmodifiedText: text }) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
  }

  async navigate(address: string): Promise<void> {
    if (this.holder !== 'user') throw new Error('Take control of the browser first.');
    const url = /^[a-z][\w+.-]*:/i.test(address) ? address : `https://${address}`;
    if (!/^https?:/i.test(url) && url !== 'about:blank') throw new Error('Only web addresses open here.');
    if (!this.#cast) throw new Error('The browser is not open.');
    await this.#cdp!.send('Page.navigate', { url }, this.#cast.sessionId);
  }

  async history(step: -1 | 0): Promise<void> {
    if (this.holder !== 'user') throw new Error('Take control of the browser first.');
    if (!this.#cast) throw new Error('The browser is not open.');
    await this.#cdp!.send(step ? 'Runtime.evaluate' : 'Page.reload', step ? { expression: 'history.back()' } : {}, this.#cast.sessionId);
  }

  /** Runs a script in the tab the bot is on, and returns what it gives back. */
  async evaluate(expression: string): Promise<unknown> {
    const cdp = this.#cdp;
    if (!cdp || !this.#active) throw new Error('No page is open in the browser.');
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: this.#active, flatten: true });
    try {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  }

  /** Asks Chromium to quit, so it writes its cookies to disk, and stops it if it does not. */
  async close(): Promise<void> {
    this.#closed = true;
    const child = this.#process;
    if (!child?.pid) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await this.#cdp?.send('Browser.close').catch(() => {});
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }, 5000);
    await exited;
    clearTimeout(timer);
  }
}

export const HANDOFF = 'Take over the browser';
export const DONE = 'Done';

/** Turns the bot's browser tools away while the user holds the browser, and lets the bot hand it to them. */
export const browserTools = (browser: Browser): Plugin => ({
  name: 'computer',
  setup({ permissions, agent, store, guard, setTools, onClose }) {
    const refused = new Set<string>();
    onClose(() => browser.close());
    guard(async (call, { sessionId }) => {
      if (!call.name.startsWith('browser__')) return undefined;
      if (browser.holder === 'user') {
        refused.add(sessionId);
        return 'The user has taken control of the browser. Leave it to them: end your turn, or carry on with something else. You will get a message here when they hand it back.';
      }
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
    setTools([{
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
