import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ADDONS } from '../src/addons.ts';
import { Browser, browserTools } from '../src/browser.ts';
import { McpPlugin } from '../src/plugins/mcp.ts';
import { launch, prepareFolders, run, USERS } from '../src/sandbox.ts';
import { kernel, tempDir } from './support.ts';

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
  assert.deepEqual(listening().filter(({ port, uid }) => port === 9222 || uid === USERS.mcp), [], 'Chromium listens on no port, 9222 included');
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
  assert.deepEqual(listening().filter(({ port, uid }) => port === 9222 || uid === USERS.mcp), []);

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
