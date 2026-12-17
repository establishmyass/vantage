import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Vault } from '../src/vault.ts';
import { API_KEY, fakeModel, MASTER_KEY, openStore, tempDir } from './support.ts';

const TOKEN = 'access-token-that-is-long-enough-000000';

test('secrets are encrypted at rest and cannot be swapped between rows', () => {
  const vault = new Vault(MASTER_KEY);
  const sealed = vault.seal('a', 'hello');
  assert.equal(vault.open('a', sealed), 'hello');
  assert.throws(() => vault.open('b', sealed));
  assert.throws(() => new Vault(`${MASTER_KEY}x`).open('a', sealed));

  const dir = tempDir();
  const store = openStore(dir);
  store.addConnection({ label: 'x', protocol: 'chat', baseUrl: 'http://x', auth: 'key', contextLimit: 1 }, API_KEY);
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(!readFileSync(join(dir, 'vantage.db')).includes(API_KEY));
  store.db.close();
});

/** Runs the real program, the way the container does. */
async function boot(dataDir: string, port: number) {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], {
    env: { PATH: process.env.PATH, VANTAGE_DATA: dataDir, VANTAGE_PORT: String(port), VANTAGE_ACCESS_TOKEN: TOKEN, VANTAGE_MASTER_KEY: MASTER_KEY },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk) => { output += chunk; if (output.includes('"ready"')) resolve(); });
    child.on('exit', () => reject(new Error(`exited early: ${output}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { cookie, ...(method !== 'GET' && { 'content-type': 'application/json' }), ...headers },
      ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
    });
    return { status: response.status, headers: response.headers, body: (await response.text().then((text) => { try { return JSON.parse(text); } catch { return text; } })) as any };
  };
  return {
    call,
    logs: () => output,
    login: async () => {
      const { headers } = await call('POST', '/api/login', { token: TOKEN });
      cookie = headers.get('set-cookie')!.split(';')[0]!;
      return headers.get('set-cookie')!;
    },
    /** Reads the event stream until `until` is satisfied. */
    events: async (session: string, until: (text: string) => boolean) => {
      const controller = new AbortController();
      const response = await fetch(`${base}/api/events?session=${session}`, { headers: { cookie }, signal: controller.signal });
      let text = '';
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        if (until(text)) break;
      }
      controller.abort();
      return text;
    },
    stop: (signal: NodeJS.Signals) => {
      child.removeAllListeners('exit');
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.kill(signal);
      return exited;
    },
  };
}

test('the whole program: sign-in, chat over the event stream, kill, restart, resume', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const port = 18_787;
  const model = await fakeModel('chat', [{ text: 'Hello from the model.' }, { text: 'Thinking about', hang: true }, { text: 'Back again.' }]);
  let app = await boot(dataDir, port);

  assert.equal((await app.call('GET', '/healthz')).status, 200);
  const page = await app.call('GET', '/');
  assert.match(page.body, /<title>Vantage/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  for (const path of ['/app.js', '/style.css', '/vendor/marked.js', '/vendor/purify.js', '/icon-192.png', '/manifest.webmanifest']) {
    assert.equal((await app.call('GET', path)).status, 200, path);
  }
  for (const path of ['/../package.json', '/src/main.ts', '/vendor/../app.js/x', '/api/state', '/api/mcp', '/api/events']) {
    assert.ok([401, 404].includes((await app.call('GET', path)).status), path);
  }
  assert.equal((await app.call('POST', '/api/login', { token: `${TOKEN}x` })).status, 401);
  assert.match(await app.login(), /HttpOnly; SameSite=Strict/);
  assert.equal((await app.call('POST', '/api/sessions', {}, { 'content-type': 'text/plain' })).status, 415, 'a cross-site form cannot post');

  assert.equal((await app.call('POST', '/api/connections', { baseUrl: 'file:///etc/passwd', protocol: 'chat' })).status, 400);
  assert.equal((await app.call('POST', '/api/connections', { baseUrl: 'http://127.0.0.1:1/v1', protocol: 'chat' })).status, 400);
  const { connection, models } = (await app.call('POST', '/api/connections', { baseUrl: model.url, protocol: 'chat', key: API_KEY })).body;
  assert.deepEqual(models, ['test-model']);
  const state = (await app.call('GET', '/api/state')).body;
  assert.equal(state.connections.length, 1, 'a connection that failed is not kept');
  assert.ok(!JSON.stringify(state).includes(API_KEY));

  const session = (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'test-model' })).body;
  const heard = app.events(session.id, (text) => text.includes('"running":false}') && text.includes('"role":"assistant"'));
  assert.equal((await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Hi' })).status, 200);
  assert.match(await heard, /"type":"delta","delta":\{"type":"text","text":"Hello from the model\."/);

  const partial = app.events(session.id, (text) => text.includes('Thinking about'));
  await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Go on' });
  await partial;
  const late = await app.events(session.id, (text) => text.includes('"partial"'));
  assert.match(late, /"partial":\{"text":"Thinking about"/, 'a page opened mid-reply catches up');

  await app.stop('SIGKILL');
  app = await boot(dataDir, port);
  await app.login();
  assert.match(await app.events(session.id, (text) => text.includes('Back again.')), /Back again\./);
  for (const secret of [API_KEY, TOKEN, MASTER_KEY, 'Back again']) assert.ok(!app.logs().includes(secret), 'logs hold no secrets or messages');

  await app.call('POST', '/api/logout');
  assert.equal((await app.call('GET', '/api/state')).status, 401);
  assert.equal(await app.stop('SIGTERM'), 0);
  model.close();
});

test('it refuses to start without real secrets', async () => {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], {
    env: { PATH: process.env.PATH, VANTAGE_DATA: tempDir(), VANTAGE_ACCESS_TOKEN: 'short' }, stdio: 'ignore',
  });
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 1);
});
