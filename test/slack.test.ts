import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Notifier } from '../src/notify.ts';
import { shell } from '../src/plugins/shell.ts';
import { prepareFolders } from '../src/sandbox.ts';
import { slack, slackSetup } from '../src/slack.ts';
import { acceptWebSockets, fakeModel, kernel, openStore, tempDir, texts } from './support.ts';

const isolated = process.getuid?.() === 0 ? {} : { skip: 'needs to start as root, as it does in the container' };
const APP_TOKEN = 'xapp-1-A0TEST-1-apptoken';
const BOT_TOKEN = 'xoxb-1-1-bottoken';
const OWNER = 'U0OWNER';
const STRANGER = 'U0STRANGER';
// A 1×1 PNG.
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Slack's Web API and Socket Mode, as far as Vantage uses them. Each user's direct message channel is D plus their ID. */
async function fakeSlack() {
  const calls: { method: string; body: any }[] = [];
  const uploads: string[] = [];
  const delivered: string[] = [];
  const acks: string[] = [];
  let ts = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const token = request.headers.authorization;
    if (request.url === '/files/p.png') return void (token === `Bearer ${BOT_TOKEN}` ? response.end(PICTURE) : response.writeHead(403).end());
    if (request.url === '/upload/F1') {
      uploads.push(raw);
      return void response.end('OK');
    }
    const method = request.url!.replace('/api/', '');
    const body: any = Object.fromEntries(new URLSearchParams(raw));
    for (const key of ['blocks', 'files']) if (body[key]) body[key] = JSON.parse(body[key]);
    if (method === 'apps.connections.open') return json(token === `Bearer ${APP_TOKEN}` ? { ok: true, url: `ws://127.0.0.1:${port()}/link/?ticket=1` } : { ok: false, error: 'invalid_auth' });
    if (token !== `Bearer ${BOT_TOKEN}`) return json({ ok: false, error: 'invalid_auth' });
    calls.push({ method, body });
    if (method === 'auth.test') return json({ ok: true, user: 'vantage', team: 'Example Team', user_id: 'U0BOT' });
    if (method === 'chat.postMessage') return json({ ok: true, channel: body.channel, ts: `${calls.filter((call) => call.method === method).length}.000100` });
    if (method === 'files.getUploadURLExternal') return json({ ok: true, upload_url: `http://127.0.0.1:${port()}/upload/F1`, file_id: 'F1' });
    json({ ok: true });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = () => (server.address() as AddressInfo).port;
  const sockets = acceptWebSockets(server, (socket) => {
    socket.send({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0TEST' }, debug_info: { approximate_connection_time: 18060 } });
    return (message) => acks.push(message.envelope_id);
  });
  const deliver = (type: string, payload: object) => {
    const envelope_id = `envelope-${delivered.length + 1}`;
    delivered.push(envelope_id);
    sockets.at(-1)!.send({ envelope_id, type, payload, accepts_response_payload: false });
  };
  const say = (user: string, event: object) => deliver('events_api', {
    type: 'event_callback', team_id: 'T0TEST', event: { type: 'message', channel_type: 'im', channel: `D${user}`, user, ts: `${++ts}.000200`, ...event },
  });
  return {
    api: `http://127.0.0.1:${port()}/api`, port, calls, uploads, delivered, acks, sockets, deliver, say,
    close: () => { sockets.forEach((socket) => socket.destroy()); server.close(); },
  };
}

const until = async <T>(check: () => T, what: string): Promise<NonNullable<T>> => {
  for (let tries = 0; tries < 200; tries++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

test('the bot answers in Slack, but only to the account that paired, with cards to tap and files both ways', { ...isolated, timeout: 60_000 }, async () => {
  const sl = await fakeSlack();
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const reportText = '## Report\n\n| Item | Count |\n|---|---|\n| Apples | 3 |\n\nIt is in [report.txt](/api/files/report.txt).';
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'shell', input: { command: 'echo quarterly numbers > report.txt' } }] },
    { text: reportText },
    { text: 'A tiny picture.' },
  ]);
  const store = openStore(dataDir);
  const notifier = new Notifier(store, 'https://vantage.example', undefined, sl.api);

  await assert.rejects(slackSetup(sl.api, 'xoxb-wrong', BOT_TOKEN), /xapp-/);
  await assert.rejects(slackSetup(sl.api, APP_TOKEN, 'xapp-wrong'), /xoxb-/);
  await assert.rejects(slackSetup(sl.api, 'xapp-forged', BOT_TOKEN), /invalid_auth/);
  const setup = await slackSetup(sl.api, APP_TOKEN, BOT_TOKEN);
  assert.deepEqual([setup.bot, setup.team], ['vantage', 'Example Team']);
  assert.match(setup.pairing!, /^[0-9a-f]{16}$/);
  assert.deepEqual(await slackSetup(sl.api, APP_TOKEN, BOT_TOKEN, setup), setup, 'saving the same tokens again keeps the pairing');
  notifier.save('slack', setup);
  assert.equal(notifier.alert({ kind: 'error', title: 'x', text: 'y' }), 'off', 'no alerts before the account is paired');

  const { permissions, connect, close } = await kernel({ plugins: [shell, slack(notifier, 'https://vantage.example')], dataDir, store });
  store.setSetting('mode', 'ask');
  const chat = store.createSession(connect(model, 'anthropic').id, 'test-model', { title: 'Slack' });
  store.setSetting('slack_session', chat.id);
  const posted = () => sl.calls.filter((call) => call.method === 'chat.postMessage');
  await until(() => sl.sockets.length, 'the connection');

  sl.say(STRANGER, { text: 'guess' });
  sl.say(STRANGER, { text: `${setup.pairing}x` });
  sl.say(OWNER, { text: ` ${setup.pairing} ` });
  await until(() => posted().length, 'the pairing reply');
  assert.match(posted()[0]!.body.text, /^Paired\./);
  assert.equal(posted()[0]!.body.channel, `D${OWNER}`);
  assert.equal(posted().length, 1, 'strangers get no answer at all');
  assert.deepEqual([notifier.channels().slack!.user, notifier.channels().slack!.chatId], [OWNER, `D${OWNER}`]);
  assert.equal(notifier.view().slack!.pairing, undefined, 'the code works once');

  sl.say(STRANGER, { text: setup.pairing! });
  sl.say(STRANGER, { text: 'Delete everything' });
  sl.say(OWNER, { text: 'Write the report &amp; read <https://example.com/a|the notes>' });
  const card = await until(() => posted().find((call) => call.body.blocks?.some((block: any) => block.type === 'actions')), 'the approval card');
  assert.match(card.body.blocks[0].text.text, /wants to use: shell[\s\S]*echo quarterly numbers/);
  const buttons = card.body.blocks[1].elements;
  assert.deepEqual(buttons.map((button: any) => button.text.text).slice(0, 2), ['Allow', 'Always in this chat']);
  assert.equal(buttons.at(-1).url, `https://vantage.example/#/c/${chat.id}`);
  const tap = (user: string, value: string) =>
    sl.deliver('interactive', { type: 'block_actions', user: { id: user }, channel: { id: `D${user}` }, actions: [{ type: 'button', action_id: value, value }] });
  tap(OWNER, 'a:999');
  tap(STRANGER, buttons[0].value);
  tap(OWNER, buttons[0].value);

  const report = await until(() => posted().find((call) => /Report/.test(call.body.text)), 'the reply');
  assert.deepEqual(report.body.blocks, [{ type: 'markdown', text: reportText }], 'Slack shows the Markdown itself, tables too');
  const done = await until(() => sl.calls.find((call) => call.method === 'files.completeUploadExternal'), 'the file');
  assert.deepEqual(done.body, { files: [{ id: 'F1', title: 'report.txt' }], channel_id: `D${OWNER}` });
  assert.equal(sl.calls.find((call) => call.method === 'files.getUploadURLExternal')!.body.filename, 'report.txt');
  assert.match(sl.uploads[0]!, /quarterly numbers/);
  const update = await until(() => sl.calls.find((call) => call.method === 'chat.update'), 'the answered card');
  assert.equal(update.body.ts, `${posted().indexOf(card) + 1}.000100`);
  assert.deepEqual(update.body.blocks.map((block: any) => block.type), ['section'], 'the answered card loses its buttons');
  const ephemeral = sl.calls.filter((call) => call.method === 'chat.postEphemeral');
  assert.deepEqual(ephemeral.map((call) => [call.body.user, call.body.text]), [[OWNER, 'This was already answered.']], 'a stranger’s tap is ignored');
  assert.deepEqual(texts(store, chat.id).filter((line) => line.startsWith('user:')), ['user: Write the report & read https://example.com/a'], 'only the owner’s words reach the chat, as typed');

  sl.say(OWNER, { subtype: 'file_share', text: 'Look', files: [{ name: 'p.png', mimetype: 'image/png', size: PICTURE.length, url_private_download: `http://127.0.0.1:${sl.port()}/files/p.png` }] });
  await until(() => posted().some((call) => call.body.text === 'A tiny picture.'), 'the reply to the picture');
  const pictures = store.messages(chat.id).flatMap(({ message }) => (message.role === 'user' ? message.content : [])).filter((block) => block.type === 'image');
  assert.equal(pictures.length, 1);
  assert.match((pictures[0] as { path: string }).path, /^uploads\/\d{4}-\d\d-\d\d\/p\.png$/);

  assert.equal(notifier.alert({ kind: 'error', title: 'It broke', text: 'details', sessionId: chat.id }), 'sent');
  assert.equal(notifier.alert({ kind: 'waiting', title: 'A question', text: 'q', sessionId: 'other' }), 'sent');
  await until(() => posted().some((call) => /Something went wrong\n\nIt broke/.test(call.body.text)), 'the alert');
  assert.ok(!posted().some((call) => /A question/.test(call.body.text)), 'questions come as cards, not as alerts');

  // Slack asks for a new connection now and then. The bot takes one and goes on.
  sl.sockets.at(-1)!.send({ type: 'disconnect', reason: 'refresh_requested' });
  await until(() => sl.sockets.length === 2, 'a new connection');
  sl.deliver('slash_commands', { command: '/new', text: '', user_id: STRANGER, channel_id: `D${STRANGER}` });
  sl.deliver('slash_commands', { command: '/new', text: '', user_id: OWNER, channel_id: `D${OWNER}` });
  await until(() => store.setting('slack_session') !== chat.id, 'a new chat');
  assert.ok(posted().some((call) => call.body.text === 'A new chat starts here.'));
  await until(() => sl.acks.length === sl.delivered.length, 'every envelope acknowledged');
  assert.deepEqual(sl.acks, sl.delivered);
  assert.equal(permissions.waiting().length, 0);
  await close();
  model.close();
  sl.close();
});
