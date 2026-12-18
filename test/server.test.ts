import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { stepAt, totp, TwoFactor } from '../src/security.ts';
import { Store } from '../src/store.ts';
import { Vault } from '../src/vault.ts';
import { API_KEY, fakeModel, fakeSpeech, MASTER_KEY, openStore, readBody, tempDir } from './support.ts';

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

/** Sets up two-step sign-in, the way `setup.ts` does while the program runs. */
function enroll(dataDir: string) {
  mkdirSync(join(dataDir, 'private'), { recursive: true });
  const store = new Store(join(dataDir, 'private/vantage.db'), new Vault(MASTER_KEY));
  const enrollment = new TwoFactor(store).enroll('test');
  store.db.close();
  let used = 0;
  // Each code works once, so every sign-in takes the next one.
  return { ...enrollment, code: () => totp(enrollment.secret, stepAt(Date.now()) + used++) };
}

/** Runs the real program, the way the container does. */
async function boot(dataDir: string, port: number, code: () => string = () => '') {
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
      const { headers } = await call('POST', '/api/login', { token: TOKEN, code: code() });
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
  const { code } = enroll(dataDir);
  let app = await boot(dataDir, port, code);

  assert.equal((await app.call('GET', '/healthz')).status, 200);
  const page = await app.call('GET', '/');
  assert.match(page.body, /<title>Vantage/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  for (const path of ['/app.js', '/style.css', '/vendor/marked.js', '/vendor/purify.js', '/icon-192.png', '/manifest.webmanifest']) {
    assert.equal((await app.call('GET', path)).status, 200, path);
  }
  for (const path of ['/../package.json', '/src/main.ts', '/vendor/../app.js/x', '/api/state', '/api/mcp', '/api/events', '/api/browser', '/api/browser/stream']) {
    assert.ok([401, 404].includes((await app.call('GET', path)).status), path);
  }
  assert.equal((await app.call('POST', '/api/browser/take')).status, 401);
  assert.equal((await app.call('POST', '/api/transcribe', {}, { 'content-type': 'audio/webm' })).status, 401);
  const forged = await app.call('GET', '/connectors/callback?state=forged&code=x&error_description=%3Cscript%3Ealert(1)%3C/script%3E');
  assert.equal(forged.status, 200, 'an app’s sign-in comes back without our cookie');
  assert.match(forged.body, /Not connected[\s\S]*not one Vantage started/);
  assert.doesNotMatch(forged.body, /<script>alert/);
  assert.equal((await app.call('POST', '/api/login', { token: `${TOKEN}x` })).status, 401);
  assert.match(await app.login(), /HttpOnly; SameSite=Strict/);
  assert.equal((await app.call('POST', '/api/sessions', {}, { 'content-type': 'text/plain' })).status, 415, 'a cross-site form cannot post');
  assert.equal((await app.call('POST', '/api/transcribe', {}, { 'content-type': 'text/plain' })).status, 415, 'nor send a recording');

  assert.equal((await app.call('POST', '/api/connections', { baseUrl: 'file:///etc/passwd', protocol: 'chat' })).status, 400);
  assert.equal((await app.call('POST', '/api/connections', { baseUrl: 'http://127.0.0.1:1/v1', protocol: 'chat' })).status, 400);
  const { connection, models } = (await app.call('POST', '/api/connections', { baseUrl: model.url, protocol: 'chat', key: API_KEY })).body;
  assert.deepEqual(models, ['test-model']);
  const state = (await app.call('GET', '/api/state')).body;
  assert.equal(state.connections.length, 1, 'a connection that failed is not kept');
  assert.ok(!JSON.stringify(state).includes(API_KEY));

  const session = (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'test-model' })).body;
  const shared = new Store(join(dataDir, 'private/vantage.db'), new Vault(MASTER_KEY));
  shared.db.exec(`INSERT INTO workflows (name, description, params, steps, created_at) VALUES ('tidy', 'Lists routines', '[{"name":"who","description":"For whom"}]', '[{"tool":"routine_list","input":{}}]', 0)`);
  shared.db.close();
  assert.deepEqual((await app.call('GET', '/api/workflows')).body.map((workflow: { name: string }) => workflow.name), ['tidy']);
  assert.equal((await app.call('POST', '/api/workflows/9/run', { sessionId: session.id })).status, 404);
  assert.match((await app.call('POST', '/api/workflows/1/run', { sessionId: session.id })).body.error, /Missing: who/);
  assert.deepEqual((await app.call('POST', '/api/workflows/1/run', { sessionId: session.id, arguments: { who: 'me' } })).body, { ok: true, text: 'Step 1 of 1, routine_list:\nThere are no routines.' });
  await app.call('DELETE', '/api/workflows/1');
  assert.deepEqual((await app.call('GET', '/api/workflows')).body, []);
  const heard = app.events(session.id, (text) => text.includes('"running":false}') && text.includes('"role":"assistant"'));
  assert.equal((await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Hi' })).status, 200);
  assert.match(await heard, /"type":"delta","delta":\{"type":"text","text":"Hello from the model\."/);

  const partial = app.events(session.id, (text) => text.includes('Thinking about'));
  await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Go on' });
  await partial;
  const late = await app.events(session.id, (text) => text.includes('"partial"'));
  assert.match(late, /"partial":\{"text":"Thinking about"/, 'a page opened mid-reply catches up');

  await app.stop('SIGKILL');
  app = await boot(dataDir, port, code);
  await app.login();
  assert.match(await app.events(session.id, (text) => text.includes('Back again.')), /Back again\./);
  for (const secret of [API_KEY, TOKEN, MASTER_KEY, 'Back again']) assert.ok(!app.logs().includes(secret), 'logs hold no secrets or messages');

  await app.call('POST', '/api/logout');
  assert.equal((await app.call('GET', '/api/state')).status, 401);
  assert.equal(await app.stop('SIGTERM'), 0);
  model.close();
});

test('signing in takes the token and a code, guessing slows down, and alerts go out', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const alerts: any[] = [];
  const receiver = createServer(async (request, response) => { alerts.push(JSON.parse(await readBody(request))); response.end(); }).listen(0);
  const arrived = async (kind: string) => {
    for (let tries = 0; !alerts.some((alert) => alert.kind === kind); tries++) {
      assert.ok(tries < 100, `no ${kind} alert`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return alerts.find((alert) => alert.kind === kind);
  };
  const model = await fakeModel('chat', [
    { calls: [{ name: 'ask_user', input: { question: 'Buy the domain?', details: '', options: ['Yes', 'No'] } }] },
    { status: 400 },
  ]);
  const app = await boot(dataDir, 18_788);
  const from = (address: string, token: string, code: string) => app.call('POST', '/api/login', { token, code }, { 'x-forwarded-for': address });

  assert.equal((await from('203.0.113.1', TOKEN, '000000')).status, 403, 'nobody gets in before two-step sign-in is set up');
  const { code, recovery } = enroll(dataDir);
  for (let i = 0; i < 5; i++) assert.equal((await from('203.0.113.1', `${TOKEN}x`, '000000')).status, 401);
  assert.equal((await from('203.0.113.1', TOKEN, '000000')).status, 429, 'an address that keeps guessing waits, even with the right answer');
  const signedIn = await from('203.0.113.2', TOKEN, code());
  assert.equal(signedIn.status, 200, 'other addresses are not held up');
  const cookie = { cookie: signedIn.headers.get('set-cookie')!.split(';')[0]! };

  const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook/secret-path`;
  assert.equal((await app.call('PUT', '/api/alerts/webhook', { url }, cookie)).status, 200);
  const { settings } = (await app.call('GET', '/api/state', undefined, cookie)).body;
  assert.equal(settings.alerts.webhook.url, `${new URL(url).origin}/…`, 'the path, which often holds a key, stays on the server');
  assert.equal(settings.recoveryCodes, 10);
  assert.equal((await app.call('POST', '/api/alerts/webhook/test', {}, cookie)).status, 200);
  assert.equal((await arrived('waiting')).title, 'Test');
  alerts.length = 0;

  assert.equal((await from('203.0.113.3', TOKEN, recovery[0]!)).status, 200, 'a recovery code stands in for the app');
  assert.equal((await from('203.0.113.3', TOKEN, recovery[0]!)).status, 401, 'once');
  assert.match((await arrived('security')).text, /203\.0\.113\.3/);
  for (let i = 4; i < 8; i++) assert.equal((await from(`203.0.113.${i}`, TOKEN, '123456')).status, 401);
  assert.equal((await from('203.0.113.9', TOKEN, '000000')).status, 429, 'with the token but not the code, every address waits');

  const { connection } = (await app.call('POST', '/api/connections', { baseUrl: model.url, protocol: 'chat', key: API_KEY }, cookie)).body;
  const chat = async () => {
    const session = (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'test-model' }, cookie)).body;
    await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Go' }, cookie);
    return session.id;
  };
  const asking = await chat();
  const waiting = await arrived('waiting');
  assert.match(waiting.title, /asks: Buy the domain\?/);
  assert.equal(waiting.sessionId, asking);
  await chat();
  assert.match((await arrived('error')).message, /scripted 400/);

  assert.equal(await app.stop('SIGTERM'), 0);
  receiver.close();
  model.close();
});

test('a reply is read aloud for a signed-in browser, and made into sound only once', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const model = await fakeModel('chat', [{ text: '**Done.** The notes are in [notes.md](/api/files/notes.md).\n\n```\nls\n```' }]);
  const speech = await fakeSpeech();
  const { code } = enroll(dataDir);
  const app = await boot(dataDir, 18_793, code);
  assert.equal((await app.call('POST', '/api/speech', { messageId: 1 })).status, 401);
  await app.login();

  const { connection } = (await app.call('POST', '/api/connections', { baseUrl: model.url, protocol: 'chat', key: API_KEY })).body;
  const session = (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'test-model' })).body;
  const heard = app.events(session.id, (text) => text.includes('"running":false}') && text.includes('"role":"assistant"'));
  await app.call('POST', `/api/sessions/${session.id}/messages`, { text: 'Hi' });
  const reply = Number(/"message":\{"id":(\d+),"at":\d+,"message":\{"role":"assistant"/.exec(await heard)![1]);
  assert.match((await app.call('POST', '/api/speech', { messageId: reply })).body.error, /not set up/);

  assert.equal((await app.call('PUT', '/api/tools/speech', { url: speech.url, model: 'kokoro', voice: 'af_heart' })).status, 200);
  assert.equal((await app.call('GET', '/api/state')).body.settings.speech, true);
  assert.equal((await app.call('GET', '/api/tools')).body.speech.voice, 'af_heart');
  for (let i = 0; i < 2; i++) {
    const audio = await app.call('POST', '/api/speech', { messageId: reply });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
    assert.equal(audio.body, 'ID3 Done. The notes are in notes.md.');
  }
  assert.equal(speech.spoken().length, 2, 'one try on saving and one for the reply, which plays again from what was kept');
  assert.match((await app.call('POST', '/api/speech', { messageId: reply - 1 })).body.error, /no such reply/, 'only the bot’s replies');
  assert.equal((await app.call('POST', '/api/speech', { messageId: '1; DROP TABLE speech' })).status, 400);

  assert.equal(await app.stop('SIGTERM'), 0);
  model.close();
  speech.close();
});

test('it refuses to start without real secrets', async () => {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], {
    env: { PATH: process.env.PATH, VANTAGE_DATA: tempDir(), VANTAGE_ACCESS_TOKEN: 'short' }, stdio: 'ignore',
  });
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 1);
});
