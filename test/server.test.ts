import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodePng } from '../src/png.ts';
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
async function boot(dataDir: string, port: number, code: () => string = () => '', env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], {
    env: { PATH: process.env.PATH, VANTAGE_DATA: dataDir, VANTAGE_PORT: String(port), VANTAGE_ACCESS_TOKEN: TOKEN, VANTAGE_MASTER_KEY: MASTER_KEY, ...env },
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

test('each chat thinks as hard as the user picked, at a level its model has', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const levels = (id: string, ...supported_levels: string[]) => ({ id, effort: { supported_levels } });
  const model = await fakeModel('chat', [{ thinking: 'Hm.', text: 'One.' }, { text: 'Two.' }, { text: 'Three.' }, { text: 'Four.' }, { text: 'Five.' }],
    [levels('deep', 'low', 'high', 'max', 'unheard-of'), { id: 'plain' }]);
  const { code } = enroll(dataDir);
  const app = await boot(dataDir, 18_796, code);
  await app.login();
  const { connection, models } = (await app.call('POST', '/api/connections', { baseUrl: model.url, protocol: 'chat', key: API_KEY })).body;
  assert.deepEqual(models, [{ id: 'deep', efforts: ['low', 'high', 'max'] }, { id: 'plain', efforts: [] }]);
  const store = new Store(join(dataDir, 'private/vantage.db'), new Vault(MASTER_KEY));
  const start = async (body: object) => (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'deep', ...body })).body;
  const ask = async (id: string) => {
    const count = model.requests.length;
    await app.call('POST', `/api/sessions/${id}/messages`, { text: 'Go' });
    while (model.requests.length === count || store.session(id)!.running) await new Promise((resolve) => setTimeout(resolve, 20));
    return model.requests[count];
  };

  const chat = await start({ effort: 'max' });
  assert.equal(chat.effort, 'max');
  assert.equal((await ask(chat.id)).reasoning_effort, 'max');
  assert.equal((await app.call('PATCH', `/api/sessions/${chat.id}`, { effort: 'low' })).status, 200);
  const next = await ask(chat.id);
  assert.equal(next.reasoning_effort, 'low', 'a change counts from the next request');
  assert.equal(next.messages.find((message: { role: string }) => message.role === 'assistant').reasoning_content, 'Hm.', 'reasoning goes back also from a turn without a tool call');
  assert.equal((await app.call('PATCH', `/api/sessions/${chat.id}`, { effort: 'huge' })).status, 400);

  const usual = await start({});
  assert.equal(usual.effort, null);
  await app.call('PUT', '/api/settings', { effort: 'medium' });
  assert.equal((await ask(usual.id)).reasoning_effort, 'high', 'the setting, at the nearest level this model has');
  await app.call('PUT', '/api/settings', { effort: 'max' });
  assert.equal((await ask(usual.id)).reasoning_effort, 'max');
  assert.ok(!('reasoning_effort' in await ask((await start({ model: 'plain', effort: 'low' })).id)), 'a model that lists no levels is not sent one');
  store.db.close();
  await app.stop('SIGTERM');
  model.close();
});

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
  for (const path of ['/app.js', '/faces.js', '/style.css', '/vendor/marked.js', '/vendor/purify.js', '/icon-192.png', '/manifest.webmanifest']) {
    assert.equal((await app.call('GET', path)).status, 200, path);
  }
  for (const path of ['/../package.json', '/src/main.ts', '/vendor/../app.js/x', '/api/state', '/api/mcp', '/api/events', '/api/browser', '/api/browser/stream', '/api/pictures/1/0']) {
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
  assert.deepEqual(models, [{ id: 'test-model', efforts: [] }]);
  const state = (await app.call('GET', '/api/state')).body;
  assert.equal(state.connections.length, 1, 'a connection that failed is not kept');
  assert.ok(!JSON.stringify(state).includes(API_KEY));

  const session = (await app.call('POST', '/api/sessions', { connectionId: connection.id, model: 'test-model' })).body;
  const shared = new Store(join(dataDir, 'private/vantage.db'), new Vault(MASTER_KEY));
  shared.db.exec(`INSERT INTO workflows (name, description, params, steps, created_at) VALUES ('tidy', 'Lists routines', '[{"name":"who","description":"For whom"}]', '[{"tool":"routine_list","input":{}}]', 0)`);
  const album = shared.createSession(connection.id, 'test-model').id;
  const dot = encodePng({ width: 1, height: 1, data: new Uint8Array(3) }).toString('base64');
  const picture = { mediaType: 'image/png', data: dot };
  const kept = shared.append(album, { role: 'user', content: [{ type: 'image', path: 'uploads/dot.png', ...picture }, { type: 'tool_result', callId: 'c', text: 'Picture', isError: false, images: [picture] }] }).id;
  shared.db.close();
  const opened = await app.events(album, (text) => text.includes('uploads/dot.png'));
  assert.ok(opened.includes('"images"') && !opened.includes(dot), 'a chat opens without the bytes of its pictures');
  const shown = await app.call('GET', `/api/pictures/${kept}/0`);
  assert.deepEqual([shown.status, shown.headers.get('content-type'), shown.headers.get('content-length')], [200, 'image/png', String(Buffer.from(dot, 'base64').length)]);
  assert.match(shown.headers.get('content-security-policy')!, /sandbox/);
  for (const path of [`${kept}/1`, '99999/0', '1/x']) assert.equal((await app.call('GET', `/api/pictures/${path}`)).status, 404, path);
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

test('a chat shows the last thing said in it as one plain line', () => {
  const store = openStore();
  const connection = store.addConnection({ label: 'x', protocol: 'chat', baseUrl: 'http://x', auth: 'key', contextLimit: 1 }, API_KEY);
  const { id } = store.createSession(connection.id, 'm');
  assert.equal(store.lastWords(id), '');
  store.append(id, { role: 'user', content: [{ type: 'text', text: 'Check the\n\nbackups' }] });
  assert.equal(store.lastWords(id), 'Check the backups');
  store.append(id, { role: 'assistant', content: [{ type: 'text', text: '**All 3** ran, see my_log.txt.' }], native: { connectionId: connection.id, content: [] } });
  store.append(id, { role: 'user', content: [{ type: 'tool_result', callId: 'a', text: 'ok', isError: false }] });
  store.append(id, { role: 'notice', kind: 'error', text: 'The model is away.' });
  assert.equal(store.lastWords(id), 'All 3 ran, see my_log.txt.', 'results and notices are not what anyone said');
  store.db.close();
});

test('two-step sign-in can be turned off on the server, and on again', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const { code } = enroll(dataDir);
  const app = await boot(dataDir, 18_795);
  const signIn = (body: object) => app.call('POST', '/api/login', body, { 'x-forwarded-for': '203.0.113.1' });
  const asks = async () => (await app.call('GET', '/api/login')).body.twoStep;
  assert.equal(await asks(), true);
  assert.equal((await signIn({ token: TOKEN })).status, 400, 'the token alone is not enough while it is on');

  const setup = (flag: string) => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../src/setup.ts'), flag], {
      env: { PATH: process.env.PATH, VANTAGE_DATA: dataDir, VANTAGE_ACCESS_TOKEN: TOKEN, VANTAGE_MASTER_KEY: MASTER_KEY }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('exit', () => resolve(output));
  });
  assert.match(await setup('--no-2fa'), /Two-step sign-in is off/);
  assert.equal(await asks(), false);
  assert.equal((await signIn({ token: `${TOKEN}x` })).status, 401);
  const signedIn = await signIn({ token: TOKEN });
  assert.equal(signedIn.status, 200);
  const cookie = { cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!, host: 'localhost' };
  assert.equal((await app.call('GET', '/api/state', undefined, cookie)).body.settings.twoStep, false);

  // An update runs this one, and must leave the choice alone.
  assert.match(await setup('--credentials'), /Two-step sign-in is off/);
  assert.equal(await asks(), false);

  enroll(dataDir);
  assert.equal(await asks(), true);
  assert.equal((await app.call('GET', '/api/state', undefined, cookie)).status, 401, 'turning it on signs every browser out');
  assert.equal((await signIn({ token: TOKEN, code: code() })).status, 401, 'the old key is gone');
  assert.equal(await app.stop('SIGTERM'), 0);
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

/** A passkey on a made-up device: a P-256 key, and the bytes the browser and the device would send for `origin`. */
function device(origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const raw = randomBytes(16);
  const id = raw.toString('base64url');
  let count = 0;
  const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();
  const authData = (flags: number, counter: number, after = Buffer.alloc(0)) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(counter);
    return Buffer.concat([sha256(new URL(origin).hostname), Buffer.from([flags]), bytes, after]);
  };
  const clientData = (type: string, challenge: string, at: string) => Buffer.from(JSON.stringify({ type, challenge, origin: at, crossOrigin: false }));
  return {
    id,
    create: (challenge: string) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(raw.length);
      // Flags: user present, user verified, and a new credential follows. The device model is all zeros, as with "none".
      const made = authData(0x45, 0, Buffer.concat([Buffer.alloc(16), length, raw]));
      return {
        clientData: clientData('webauthn.create', challenge, origin).toString('base64url'), authenticatorData: made.toString('base64url'),
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), algorithm: -7,
      };
    },
    get: (challenge: string, { at = origin, flags = 0x05, key = privateKey as KeyObject, counter = ++count } = {}) => {
      const data = clientData('webauthn.get', challenge, at);
      const auth = authData(flags, counter);
      const signature = sign('sha256', Buffer.concat([auth, sha256(data)]), key);
      return { id, clientData: data.toString('base64url'), authenticatorData: auth.toString('base64url'), signature: signature.toString('base64url') };
    },
  };
}

test('a passkey signs in instead of the token and code, and nothing else gets in that way', { timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const origin = 'https://vantage.example.com';
  const { code, recovery } = enroll(dataDir);
  const port = 18_791;
  const app = await boot(dataDir, port, code, { VANTAGE_ORIGIN: origin });
  // Each call comes through Caddy from an address of its own, so only the throttle's own steps add up.
  let visitor = 0;
  const via = (address = `198.51.100.${++visitor}`) => ({ 'x-forwarded-for': address });
  const challenge = async (address?: string) => (await app.call('POST', '/api/login/passkey/start', {}, via(address))).body.challenge as string;
  const signIn = (body: unknown, address?: string) => app.call('POST', '/api/login/passkey', body, via(address));
  const phone = device(origin);

  assert.equal((await app.call('POST', '/api/passkeys/start', { code: recovery[0] }, via())).status, 401, 'only a signed-in browser adds one');
  assert.equal((await app.call('POST', '/api/passkeys', { name: 'Phone', ...phone.create('made-up') }, via())).status, 401);
  assert.equal((await signIn(phone.get(await challenge()))).status, 401, 'none saved yet');

  await app.login();
  assert.equal((await app.call('POST', '/api/passkeys/start', { code: '000000' }, via())).status, 403, 'a stolen cookie alone cannot add one');
  const options = (await app.call('POST', '/api/passkeys/start', { code: recovery[1] }, via())).body;
  assert.equal(options.rp.id, 'vantage.example.com');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.attestation, 'none');
  const made = phone.create(options.challenge);
  assert.equal((await app.call('POST', '/api/passkeys', { name: 'Phone', ...made }, via())).status, 200);
  assert.equal((await app.call('POST', '/api/passkeys', { name: 'Phone again', ...made }, via())).status, 400, 'its challenge worked once');
  const [saved] = (await app.call('GET', '/api/passkeys')).body;
  assert.equal(saved.name, 'Phone');
  assert.equal(saved.id, phone.id, 'the ID is the one inside what the device signed');

  const first = await signIn(phone.get(await challenge()));
  assert.equal(first.status, 200);
  const cookie = first.headers.get('set-cookie')!.split(';')[0]!;
  assert.match(first.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict; Max-Age=\d+; Secure/);
  assert.equal((await app.call('GET', '/api/state', undefined, { cookie })).status, 200, 'the cookie it set works');

  const refused = async (body: unknown, why: RegExp, message: string) => {
    const { status, headers, body: answer } = await signIn(body);
    assert.equal(status, 401, message);
    assert.equal(headers.get('set-cookie'), null, message);
    assert.match(answer.error, why, message);
  };
  await refused(phone.get(await challenge(), { at: 'https://evil.example.com' }), /another site/, 'a page elsewhere');
  await refused(phone.get(randomBytes(32).toString('base64url')), /expired or was already used/, 'a challenge Vantage never gave');
  const once = await challenge();
  assert.equal((await signIn(phone.get(once))).status, 200);
  await refused(phone.get(once), /expired or was already used/, 'a challenge used before');
  await refused(device(origin).get(await challenge()), /does not know this passkey/, 'a passkey never added');
  await refused(phone.get(await challenge(), { flags: 0x01 }), /check that it was you/, 'a device that did not verify the user');
  await refused(phone.get(await challenge(), { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }), /did not work/, 'a bad signature');
  await refused(phone.get(await challenge(), { counter: 1 }), /copied/, 'a count that does not go up');
  await refused({ ...phone.get(await challenge()), signature: undefined }, /"signature" is missing/, 'no signature at all');

  for (let i = 0; i < 5; i++) assert.equal((await signIn(device(origin).get(await challenge()), '203.0.113.50')).status, 401);
  assert.equal((await signIn(phone.get(await challenge()), '203.0.113.50')).status, 429, 'an address that keeps failing waits, even with a real passkey');
  assert.equal((await app.call('POST', '/api/login/passkey/start', {}, via('203.0.113.50'))).status, 429);
  assert.equal((await signIn(phone.get(await challenge()))).status, 200, 'other addresses are not held up');

  // Over an SSH tunnel there is no Caddy, and the page is wherever the browser says it is, as long as that is a name.
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/login/passkey/start`, { method: 'POST' })).status, 400, 'not on an IP address');
  assert.equal((await (await fetch(`http://localhost:${port}/api/login/passkey/start`, { method: 'POST' })).json() as { rpId: string }).rpId, 'localhost');

  assert.equal((await app.call('DELETE', `/api/passkeys/${phone.id}`)).status, 200);
  assert.equal((await app.call('GET', '/api/state', undefined, { cookie })).status, 401, 'removing one signs out the other browsers');
  assert.equal((await app.call('GET', '/api/state')).status, 200, 'but not this one');
  await refused(phone.get(await challenge()), /does not know this passkey/, 'a removed passkey');
  assert.equal(await app.stop('SIGTERM'), 0);
});

/** Chromium with a passkey device of its own (DevTools' virtual authenticator), and a way to run code in its page. */
async function chromium() {
  const home = tempDir();
  const child = spawn('/usr/bin/chromium', [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', `--user-data-dir=${home}/profile`,
    '--remote-debugging-port=0', '--host-resolver-rules=MAP vantage.localhost 127.0.0.1', 'about:blank',
  ], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise<string>((resolve) => {
    let text = '';
    child.stderr.on('data', (chunk) => { text += chunk; const found = /ws:\/\/\S+/.exec(text); if (found) resolve(found[0]); });
  });
  const socket = new WebSocket(url);
  await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
  const waiting = new Map<number, (message: any) => void>();
  let next = 0;
  socket.addEventListener('message', ({ data }) => { const message = JSON.parse(String(data)); waiting.get(message.id)?.(message); });
  const send = (method: string, params = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    const id = ++next;
    waiting.set(id, (message) => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method: string, params = {}) => send(method, params, sessionId);
  await page('WebAuthn.enable');
  await page('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  const run = async (expression: string) => {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  return {
    run,
    goto: (address: string) => page('Page.navigate', { url: address }),
    until: async (expression: string) => {
      for (let tries = 0; !(await run(expression).catch(() => false)); tries++) {
        assert.ok(tries < 100, `timed out waiting for ${expression}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    close: () => { socket.close(); child.kill(); },
  };
}

test('in a real browser: add a passkey under Settings, sign out, and sign in with it', { skip: !existsSync('/usr/bin/chromium') || process.getuid?.() !== 0, timeout: 60_000 }, async () => {
  const dataDir = tempDir();
  const { code } = enroll(dataDir);
  const port = 18_792;
  const app = await boot(dataDir, port, code);
  const browser = await chromium();
  const click = (selector: string, label: string) => browser.until(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent === ${JSON.stringify(label)} && !node.disabled);
    button?.click();
    return !!button;
  })()`);
  const type = (placeholder: string, value: string) => browser.run(`document.querySelector('#pane input[placeholder=${JSON.stringify(placeholder)}]').value = ${JSON.stringify(value)}`);

  await browser.goto(`http://127.0.0.1:${port}/`);
  await browser.until(`!document.getElementById('login').hidden`);
  assert.equal(await browser.run(`document.getElementById('passkey').hidden`), true, 'no passkeys on an IP address');

  // Through an SSH tunnel, at a name instead.
  await browser.goto(`http://vantage.localhost:${port}/`);
  await browser.until(`!document.getElementById('login').hidden && !document.getElementById('passkey').hidden`);
  await browser.run(`document.getElementById('token').value = ${JSON.stringify(TOKEN)}; document.getElementById('code').value = ${JSON.stringify(code())}`);
  await click('#login-form button', 'Sign in');
  await browser.until(`!document.getElementById('app').hidden`);
  await click('#open-settings', 'Settings');
  await click('#tabs button', 'Account');
  await browser.until(`!!document.querySelector('#pane input[placeholder="My phone"]')`);
  await type('My phone', 'Laptop');
  await type('123456', code());
  await click('#pane button', 'Add a passkey');
  await browser.until(`document.getElementById('pane').textContent.includes('Laptop')`);
  assert.equal(await browser.run(`document.querySelector('#pane .error:not(:empty)')?.textContent ?? ''`), '');

  await click('#pane button', 'Sign out');
  await browser.until(`!document.getElementById('login').hidden`);
  await click('#login-form button', 'Sign in with a passkey');
  await browser.until(`!document.getElementById('app').hidden`);
  assert.equal(await browser.run(`document.querySelector('#login .error').textContent`), '');
  const [saved] = await browser.run(`fetch('/api/passkeys').then((response) => response.json())`);
  assert.equal(saved.name, 'Laptop');
  assert.ok(saved.usedAt, 'it was the passkey that signed in');
  browser.close();
  assert.equal(await app.stop('SIGTERM'), 0);
});

test('it refuses to start without real secrets', async () => {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], {
    env: { PATH: process.env.PATH, VANTAGE_DATA: tempDir(), VANTAGE_ACCESS_TOKEN: 'short' }, stdio: 'ignore',
  });
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 1);
});
