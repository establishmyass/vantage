import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { discord, discordSetup } from '../src/discord.ts';
import { Notifier } from '../src/notify.ts';
import { shell } from '../src/plugins/shell.ts';
import { prepareFolders } from '../src/sandbox.ts';
import { acceptWebSockets, fakeModel, fakeSpeech, kernel, openStore, tempDir, texts, type TestSocket } from './support.ts';

const isolated = process.getuid?.() === 0 ? {} : { skip: 'needs to start as root, as it does in the container' };
const TOKEN = 'MTAwMDAwMDAwMDAwMDAwOTAw.GabcDE.test-token-test-token-test-token';
const OWNER = '1001';
const STRANGER = '1002';
// A 1×1 PNG.
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Discord's REST API and Gateway, as far as Vantage uses them. Each user's direct message channel is dm- plus their ID. */
async function fakeDiscord() {
  const calls: { method: string; path: string; body: any; at: number }[] = [];
  const received: any[] = [];
  const state = { seq: 0, acking: true };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = (status: number, body: object) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (request.url === '/cdn/p.png') return void response.end(PICTURE);
    if (request.url === '/cdn/voice.ogg') return void response.end('OggS');
    if (request.headers.authorization !== `Bot ${TOKEN}`) return json(401, { message: '401: Unauthorized', code: 0 });
    const path = request.url!.replace('/api/v10', '');
    const body = request.headers['content-type']?.startsWith('multipart/') ? { multipart: raw.toString('latin1') } : raw.length ? JSON.parse(raw.toString()) : undefined;
    calls.push({ method: request.method!, path, body, at: Date.now() });
    if (path === '/applications/@me') return json(200, { id: '900', name: 'Vantage app', bot: { id: '900', username: 'vantage' } });
    if (path === '/gateway/bot') return json(200, { url: `ws://127.0.0.1:${port()}/gateway`, shards: 1 });
    if (request.method === 'POST' && path.endsWith('/messages')) return json(200, { id: `m${calls.length}` });
    if (path.endsWith('/typing') || path.endsWith('/callback')) return void response.writeHead(204).end();
    json(200, {});
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = () => (server.address() as AddressInfo).port;
  const dispatch = (t: string, d: object, socket: TestSocket = sockets.at(-1)!) => socket.send({ op: 0, t, s: ++state.seq, d });
  const sockets = acceptWebSockets(server, (socket) => {
    socket.send({ op: 10, d: { heartbeat_interval: 100 }, s: null, t: null });
    return (message) => {
      received.push(message);
      if (message.op === 1 && state.acking) socket.send({ op: 11, d: null });
      if (message.op === 2) dispatch('READY', { v: 10, session_id: 'session-1', resume_gateway_url: `ws://127.0.0.1:${port()}/resume`, user: { id: '900', bot: true } }, socket);
      if (message.op === 6) dispatch('RESUMED', {}, socket);
    };
  });
  let id = 0;
  const say = (user: string, message: object) =>
    dispatch('MESSAGE_CREATE', { id: `u${++id}`, channel_id: `dm-${user}`, author: { id: user, username: `user${user}` }, content: '', attachments: [], ...message });
  const tap = (user: string, customId: string) =>
    dispatch('INTERACTION_CREATE', { id: `i${++id}`, token: `token-${id}`, type: 3, channel_id: `dm-${user}`, user: { id: user }, data: { custom_id: customId, component_type: 2 } });
  return {
    api: `http://127.0.0.1:${port()}/api/v10`, port, calls, received, state, sockets, dispatch, say, tap,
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

test('the bot answers in Discord, but only to the account that paired, with cards to tap and files both ways', { ...isolated, timeout: 60_000 }, async () => {
  const dc = await fakeDiscord();
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'shell', input: { command: 'echo quarterly numbers > report.txt' } }] },
    { text: '## Report\n\n| Item | Count |\n|---|---|\n| Apples | 3 |\n\nIt is in [report.txt](/api/files/report.txt) @everyone.' },
    { text: 'A tiny picture.' },
    { text: 'Nothing today.' },
  ]);
  const store = openStore(dataDir);
  const notifier = new Notifier(store, 'https://vantage.example', undefined, undefined, dc.api);

  await assert.rejects(discordSetup(dc.api, 'not-a-token'), /two dots/);
  await assert.rejects(discordSetup(dc.api, 'a.b.c'), /401: Unauthorized/);
  const setup = await discordSetup(dc.api, TOKEN);
  assert.deepEqual([setup.bot, setup.app], ['vantage', '900']);
  assert.match(setup.pairing!, /^[0-9a-f]{16}$/);
  assert.equal(await discordSetup(dc.api, TOKEN, setup), setup, 'saving the same token again keeps the pairing');
  notifier.save('discord', setup);
  assert.equal(notifier.alert({ kind: 'error', title: 'x', text: 'y' }), 'off', 'no alerts before the account is paired');

  const { permissions, connect, close } = await kernel({ plugins: [shell, discord(notifier, 'https://vantage.example')], dataDir, store });
  store.setSetting('mode', 'ask');
  const chat = store.createSession(connect(model, 'anthropic').id, 'test-model', { title: 'Discord' });
  store.setSetting('discord_session', chat.id);
  const posted = (user = OWNER) => dc.calls.filter((call) => call.method === 'POST' && call.path === `/channels/dm-${user}/messages`);

  const identify = await until(() => dc.received.find((message) => message.op === 2), 'the identify');
  assert.equal(identify.d.token, TOKEN);
  assert.equal(identify.d.intents, (1 << 12) | (1 << 15), 'direct messages and their text');
  assert.equal(dc.sockets[0]!.url, '/gateway/?v=10&encoding=json');
  await until(() => dc.received.some((message) => message.op === 1), 'a heartbeat');

  dc.say(STRANGER, { content: 'guess' });
  dc.say(STRANGER, { content: `${setup.pairing}x` });
  dc.say(OWNER, { content: setup.pairing });
  await until(() => posted().length, 'the pairing reply');
  assert.match(posted()[0]!.body.content, /^Paired\./);
  assert.equal(posted(STRANGER).length, 0, 'strangers get no answer at all');
  assert.deepEqual([notifier.channels().discord!.user, notifier.channels().discord!.chatId], [OWNER, `dm-${OWNER}`]);
  assert.equal(notifier.view().discord!.pairing, undefined, 'the code works once');

  dc.say(STRANGER, { content: setup.pairing });
  dc.say(STRANGER, { content: 'Delete everything' });
  dc.say(OWNER, { content: 'Write the report', guild_id: '5', channel_id: 'general' });
  dc.say(OWNER, { content: 'Write the report' });
  const card = await until(() => posted().find((call) => call.body.components?.length), 'the approval card');
  assert.match(card.body.content, /wants to use: shell[\s\S]*echo quarterly numbers/);
  const buttons = card.body.components.flatMap((row: any) => row.components);
  assert.deepEqual(buttons.map((button: any) => button.label).slice(0, 2), ['Allow', 'Always in this chat']);
  assert.deepEqual(buttons.at(-1), { type: 2, label: 'Open in Vantage', style: 5, url: `https://vantage.example/#/c/${chat.id}` });
  const tapped = Date.now();
  dc.tap(OWNER, 'a:999');
  dc.tap(STRANGER, buttons[0].custom_id);
  dc.tap(OWNER, buttons[0].custom_id);

  const report = await until(() => posted().find((call) => /Report/.test(call.body.content)), 'the reply');
  assert.equal(report.body.content, '## Report\n\n```\nItem    Count\nApples  3\n```\n\nIt is in [report.txt](/api/files/report.txt) @everyone.', 'a table comes as aligned columns');
  assert.deepEqual(report.body.allowed_mentions, { parse: [] }, 'nobody gets pinged');
  const file = await until(() => posted().find((call) => call.body.multipart), 'the file');
  assert.match(file.body.multipart, /name="payload_json"[\s\S]*"filename":"report.txt"/);
  assert.match(file.body.multipart, /name="files\[0\]"; filename="report.txt"[\s\S]*quarterly numbers/);
  const answers = dc.calls.filter((call) => call.path.endsWith('/callback'));
  assert.deepEqual(answers.map((call) => [call.body.type, call.body.data.content, call.body.data.flags]), [[4, 'This was already answered.', 64], [4, 'Allow', 64]], 'a stranger’s tap is ignored');
  assert.ok(answers.every((call) => call.at - tapped < 3000), 'each tap is answered within three seconds');
  assert.ok(dc.calls.some((call) => call.method === 'PATCH' && call.path === `/channels/dm-${OWNER}/messages/m${dc.calls.indexOf(card) + 1}` && call.body.components.length === 0), 'the answered card loses its buttons');
  assert.ok(dc.calls.some((call) => call.path === `/channels/dm-${OWNER}/typing`), 'it shows that it is typing');
  assert.deepEqual(texts(store, chat.id).filter((line) => line.startsWith('user:')), ['user: Write the report'], 'only the owner’s direct messages reach the chat');

  dc.say(OWNER, { content: 'Look', attachments: [{ id: '7', filename: 'p.png', size: PICTURE.length, content_type: 'image/png', url: `http://127.0.0.1:${dc.port()}/cdn/p.png` }] });
  await until(() => posted().some((call) => call.body.content === 'A tiny picture.'), 'the reply to the picture');
  const pictures = store.messages(chat.id).flatMap(({ message }) => (message.role === 'user' ? message.content : [])).filter((block) => block.type === 'image');
  assert.match((pictures[0] as { path: string }).path, /^uploads\/\d{4}-\d\d-\d\d\/p\.png$/);
  dc.say(OWNER, { flags: 1 << 13, attachments: [{ id: '8', filename: 'voice-message.ogg', size: 4, content_type: 'audio/ogg', url: `http://127.0.0.1:${dc.port()}/cdn/voice.ogg` }] });
  await until(() => posted().some((call) => /Speech to text is not set up/.test(call.body.content)), 'a voice message taken as speech');
  const speech = await fakeSpeech();
  store.setSecret('voice', JSON.stringify({ url: speech.url, key: '', model: 'whisper' }));
  store.setSecret('speech', JSON.stringify({ url: speech.url, key: '', model: 'kokoro', voice: 'af_heart' }));
  dc.say(OWNER, { flags: 1 << 13, attachments: [{ id: '9', filename: 'voice-message.ogg', size: 4, content_type: 'audio/ogg', url: `http://127.0.0.1:${dc.port()}/cdn/voice.ogg` }] });
  const spoken = await until(() => posted().find((call) => /filename="reply\.mp3"/.test(call.body.multipart ?? '')), 'the spoken reply, as a file');
  assert.match(spoken.body.multipart, /ID3 Nothing today\./);
  assert.ok(posted().findIndex((call) => call.body.content === 'Nothing today.') < posted().indexOf(spoken), 'the text comes first');
  speech.close();

  assert.equal(notifier.alert({ kind: 'error', title: 'It broke', text: 'details', sessionId: chat.id }), 'sent');
  await until(() => posted().some((call) => /Something went wrong\n\nIt broke/.test(call.body.content)), 'the alert');

  // Asked to reconnect, and when heartbeats go unanswered, the bot resumes the session where it left off.
  dc.sockets.at(-1)!.send({ op: 7, d: null });
  await until(() => dc.received.some((message) => message.op === 6), 'the resume');
  assert.equal(dc.sockets.at(-2)!.closedWith, 4000, 'closed in a way that keeps the session');
  assert.equal(dc.sockets.at(-1)!.url, '/resume/?v=10&encoding=json');
  const resume = dc.received.find((message) => message.op === 6);
  assert.deepEqual(resume.d, { token: TOKEN, session_id: 'session-1', seq: resume.d.seq });
  assert.ok(resume.d.seq > 10);
  dc.state.acking = false;
  await until(() => dc.received.filter((message) => message.op === 6).length === 2, 'a resume after silence');
  dc.state.acking = true;
  assert.equal(dc.received.filter((message) => message.op === 2).length, 1, 'one identify the whole time');

  dc.say(OWNER, { content: '/new' });
  await until(() => store.setting('discord_session') !== chat.id, 'a new chat');
  assert.equal(permissions.waiting().length, 0);
  await close();
  model.close();
  dc.close();
});
