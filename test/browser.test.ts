import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ADDONS } from '../src/addons.ts';
import { Browser, browserTools } from '../src/browser.ts';
import { captchaTools } from '../src/captcha.ts';
import { McpPlugin } from '../src/plugins/mcp.ts';
import { launch, prepareFolders, run, USERS } from '../src/sandbox.ts';
import { fakeSolver, kernel, tempDir } from './support.ts';

// Needs the real browser, which only the production image has.
const real = { skip: !existsSync('/usr/bin/chromium') || process.getuid?.() !== 0 };

const PAGE = `<!doctype html><title>Form</title><style>body{margin:0}input,button{position:fixed;left:0;width:100%;height:50%;font-size:40px}input{top:0}button{top:50%}</style>
<input id="q"><button onclick="fetch('/sent?v='+encodeURIComponent(q.value))">Send</button>`;

const until = async (check: () => unknown, what: string) => {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

/** Ports something listens on, and as which user. */
const listening = () => ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((file) => readFileSync(file, 'utf8').trim().split('\n').slice(1))
  .map((line) => line.trim().split(/\s+/)).filter((fields) => fields[3] === '0A')
  .map((fields) => ({ port: parseInt(fields[1]!.split(':').at(-1)!, 16), uid: Number(fields[7]) }));

/** Every process's arguments, by process id. */
const processes = () => readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
  try {
    return [{ pid: Number(pid), args: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0') }];
  } catch {
    return [];
  }
});

/** Whether a WebSocket at `url` lets us in. */
const opens = (url: string) => new Promise<boolean>((resolve) => {
  const socket = new WebSocket(url);
  socket.onopen = () => { socket.close(); resolve(true); };
  socket.onerror = () => resolve(false);
});

test('the user watches the shared browser, takes control, types, and the login outlives a restart; the bot drives the same browser', real, async () => {
  const sent: string[] = [];
  const cookies: string[] = [];
  const site = createServer((request, response) => {
    cookies.push(request.headers.cookie ?? '');
    if (request.url?.startsWith('/sent')) sent.push(new URL(request.url, 'http://x').searchParams.get('v')!);
    if (request.url === '/login') response.setHeader('set-cookie', 'session=signed-in; Max-Age=86400; Path=/');
    response.setHeader('content-type', 'text/html');
    response.end(PAGE);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => site.once('listening', resolve));
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);

  const browser = new Browser(dataDir);
  const frames: string[] = [];
  const watching = new AbortController();
  await browser.watch(({ data }) => frames.push(data), watching.signal);
  assert.equal(browser.view().running, true);
  assert.deepEqual(listening().filter(({ port, uid }) => port === 9222 || uid === USERS.browser), [], 'Chromium listens on no port, 9222 included');
  // A process may end between the listing and the read.
  const owners = readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--remote-debugging-pipe')) return [];
      return [Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1])];
    } catch {
      return [];
    }
  });
  assert.ok(owners.length > 0 && owners.every((uid) => uid === USERS.browser), 'Chromium runs as a user of its own, apart from the MCP servers');
  await assert.rejects(browser.navigate(`${base}/login`), /Take control/, 'the user acts only while holding the browser');
  browser.take();
  await browser.navigate(`${base}/login`);
  await until(() => browser.view().tabs.some((tab) => tab.title === 'Form') && frames.length, 'the page to show');
  await browser.input({ type: 'click', x: 0.5, y: 0.25 });
  for (const key of 'hello') await browser.input({ type: 'key', key });
  await browser.input({ type: 'text', text: ' world' });
  await browser.input({ type: 'click', x: 0.5, y: 0.75 });
  await until(() => sent.length, 'the form to send');
  assert.deepEqual(sent, ['hello world']);
  watching.abort();
  await browser.close();

  const again = new Browser(dataDir);
  const second = new AbortController();
  await until(async () => again.watch(() => {}, second.signal).then(() => true, () => false), 'the browser to start again');
  again.take();
  cookies.length = 0;
  await again.navigate(`${base}/after`);
  await until(() => cookies.length, 'the page to load');
  assert.match(cookies[0]!, /session=signed-in/, 'the login survived the restart');

  const endpoint = await again.endpoint();
  const token = endpoint.split('/').at(-1)!;
  assert.match(token, /^[\w-]{43}$/);
  assert.equal(await opens(endpoint.replace(token, '')), false, 'no way in without the token');
  assert.equal(await opens(endpoint.replace(token, token.replace(/.$/, (last) => (last === 'A' ? 'B' : 'A')))), false, 'nor with a wrong one');
  const direct = new WebSocket(endpoint);
  await once(direct, 'open');
  const replies = new Map<number, any>();
  direct.onmessage = ({ data }) => { const message = JSON.parse(String(data)); if (message.id) replies.set(message.id, message); };
  const ask = async (message: { id: number; method: string; params?: object; sessionId?: string }) => {
    direct.send(JSON.stringify(message));
    await until(() => replies.has(message.id), message.method);
    return replies.get(message.id);
  };
  assert.match((await ask({ id: 1, method: 'Browser.getVersion' })).result.product, /Chrome/, 'the token lets the add-on in');
  assert.match((await ask({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 1 } })).error.message, /taken control/, 'no input while the user holds the browser');
  assert.match((await ask({ id: 3, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'the-kernels' })).error.message, /not found/, 'only its own sessions');
  // Left on, this would hold every new tab until it said go. Leaving has to undo it, as closing a real connection does.
  assert.ok((await ask({ id: 4, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } })).result);
  direct.close();

  again.giveBack();
  const mcp = new McpPlugin('', again);
  const { host, close } = await kernel({ plugins: [browserTools(again), mcp], dataDir });
  await mcp.configure(JSON.stringify({ mcpServers: { browser: ADDONS.browser!.config({}) } }));
  const call = (name: string, input: object) => host.run({ type: 'tool_call', id: 'c', name, input: input as Record<string, unknown> }, { sessionId: 's', signal: AbortSignal.timeout(60_000) });
  const opened = await call('browser__browser_navigate', { url: `${base}/bot` });
  assert.ok(!opened.isError, opened.text);
  const page = (await call('browser__browser_snapshot', {})).text;
  assert.match(page, /button "Send"/, 'the bot reads the page');
  await until(() => again.view().tabs.some((tab) => tab.url === `${base}/bot`), 'the viewer to see the bot’s tab');
  assert.match(cookies.at(-1)!, /session=signed-in/, 'the bot works in the signed-in profile');
  const typed = await call('browser__browser_type', { target: page.match(/textbox \[ref=(\w+)\]/)![1], text: 'from the bot' });
  assert.ok(!typed.isError, typed.text);
  assert.ok(!(await call('browser__browser_click', { target: page.match(/button "Send" \[ref=(\w+)\]/)![1] })).isError);
  await until(() => sent.includes('from the bot'), 'the bot’s form to send');
  const tab = await call('browser__browser_tabs', { action: 'new', url: `${base}/tab` });
  assert.match(tab.text, /Page Title: Form/, 'a new tab loads');
  await until(() => again.view().tabs.some((item) => item.url === `${base}/tab`), 'the viewer to see the new tab');

  const addon = processes().find(({ args }) => args.some((arg) => arg.endsWith('@playwright/mcp/cli.js')))!;
  assert.ok(addon, 'the add-on runs');
  assert.ok(!addon.args.includes('--cdp-endpoint'), 'it found the browser through its environment');
  assert.deepEqual(processes().filter(({ args }) => args.some((arg) => arg.includes(token))), [], 'no process shows the token in its arguments');
  const peek = await run(launch(dataDir, 'agent', ['cat', `/proc/${addon.pid}/environ`]), { signal: AbortSignal.timeout(10_000) });
  assert.ok(peek.code !== 0 && !peek.output.includes(token), 'the shell cannot read the add-on’s environment');
  assert.deepEqual(listening().filter(({ port, uid }) => port === 9222 || uid === USERS.browser), []);

  const chromium = processes().find(({ args }) => args.includes('--remote-debugging-pipe') && !args.some((arg) => arg.startsWith('--type=')))!;
  process.kill(chromium.pid, 'SIGKILL');
  await until(() => !again.view().running, 'the browser to be gone');
  const reopened = await call('browser__browser_navigate', { url: `${base}/back` });
  assert.ok(!reopened.isError, reopened.text);
  assert.match((await call('browser__browser_snapshot', {})).text, /button "Send"/, 'the bot drives the browser again after it was killed');
  assert.equal(again.view().running, true);
  again.take();
  assert.match((await call('browser__browser_snapshot', {})).text, /taken control/);
  second.abort();
  await close();
  await again.close();
  site.close();
});

const PAGES: Record<string, string> = {
  '/login': `<!doctype html><title>Sign in</title><form><div class="g-recaptcha" data-sitekey="6Lc-test-sitekey" data-callback="onSolved"></div>
<textarea id="g-recaptcha-response" name="g-recaptcha-response" style="display:none"></textarea></form>
<script>function onSolved(token) { fetch('/solved?token=' + encodeURIComponent(token)); }</script>`,
  '/turnstile': `<!doctype html><title>Check</title><form><div class="cf-turnstile" data-sitekey="0x4AAAAAAAtest" data-action="login" data-callback="done">
<input type="hidden" name="cf-turnstile-response"></div></form><script>function done(token) { window.solved = token; }</script>`,
  '/v3': `<!doctype html><title>Quiet</title><script src="/recaptcha/api.js?render=6Lv3-test-sitekey"></script>`,
  '/recaptcha/api.js': `window.grecaptcha = { execute: () => Promise.resolve('from the page') };`,
};

test('in the real browser, the bot reads as ordinary Chrome and a solved CAPTCHA lands in the page and its callback', real, async (t) => {
  const agents: string[] = [];
  const solved: string[] = [];
  const site = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, 'http://x');
    agents.push(request.headers['user-agent'] ?? '');
    if (pathname === '/solved') solved.push(searchParams.get('token')!);
    response.setHeader('content-type', pathname.endsWith('.js') ? 'text/javascript' : 'text/html');
    response.end(PAGES[pathname] ?? '');
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => site.once('listening', resolve));
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  let type = '';
  const requests = fakeSolver(t, (method, { task }) => {
    if (method === 'createTask') return (type = task.type) && { errorId: 0, taskId: 'task-1' };
    return { errorId: 0, status: 'ready', solution: type.includes('Turnstile') ? { token: 'turnstile-answer' } : { gRecaptchaResponse: 'recaptcha-answer' } };
  });
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const browser = new Browser(dataDir);
  const watching = new AbortController();
  await browser.watch(() => {}, watching.signal);
  const open = async (path: string) => {
    browser.take();
    await browser.navigate(`${base}${path}`);
    await until(() => browser.view().tabs.some((tab) => tab.url === `${base}${path}`) && browser.evaluate('document.readyState').then((state) => state === 'complete', () => false), path);
    browser.giveBack();
  };
  const { host, store, close } = await kernel({ plugins: [captchaTools(browser, { pollMs: 10, timeoutMs: 10_000 })], dataDir });
  store.setSecret('captcha', JSON.stringify({ service: '2captcha', key: 'solver-key' }));
  const run = () => host.run({ type: 'tool_call', id: 'c', name: 'browser_captcha', input: {} }, { sessionId: 's', signal: AbortSignal.timeout(30_000) });

  await open('/login');
  assert.match(agents.at(-1)!, /^Mozilla\/5\.0 .* Chrome\/\d+[\d.]* Safari\/537\.36$/);
  assert.doesNotMatch(agents.join('\n'), /Headless/, 'sites see ordinary Chrome');
  assert.doesNotMatch(String(await browser.evaluate('navigator.userAgent')), /Headless/);
  const result = await run();
  assert.equal(result.text, '2Captcha solved the reCAPTCHA. It put the answer in its field and ran onSolved. Take a new snapshot to see where the page is now.');
  assert.deepEqual(requests[0], { method: 'createTask', body: { clientKey: 'solver-key', task: { type: 'RecaptchaV2TaskProxyless', websiteURL: `${base}/login`, websiteKey: '6Lc-test-sitekey' } } });
  await until(() => solved.length, 'the callback to report');
  assert.deepEqual(solved, ['recaptcha-answer']);
  assert.equal(await browser.evaluate('document.querySelector("[name=g-recaptcha-response]").value'), 'recaptcha-answer');

  store.setSecret('captcha', JSON.stringify({ service: 'capsolver', key: 'solver-key' }));
  await open('/turnstile');
  assert.match((await run()).text, /CapSolver solved the Cloudflare Turnstile\. It put the answer in its field and ran done\./);
  assert.deepEqual(requests.at(-2)!.body.task, { type: 'AntiTurnstileTaskProxyLess', websiteURL: `${base}/turnstile`, websiteKey: '0x4AAAAAAAtest', metadata: { action: 'login' } });
  assert.deepEqual(await browser.evaluate('[window.solved, document.querySelector("[name=cf-turnstile-response]").value]'), ['turnstile-answer', 'turnstile-answer']);

  await open('/v3');
  assert.match((await run()).text, /solved the reCAPTCHA v3\. The page gets the answer the next time it checks/);
  assert.equal(requests.at(-2)!.body.task.type, 'ReCaptchaV3TaskProxyLess');
  assert.equal(await browser.evaluate('grecaptcha.execute("6Lv3-test-sitekey", { action: "submit" })'), 'recaptcha-answer', 'the page’s own check gets the answer');

  watching.abort();
  await close();
  await browser.close();
  site.close();
});
