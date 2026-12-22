import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Notifier, telegramSetup } from '../src/notify.ts';
import { shell } from '../src/plugins/shell.ts';
import { prepareFolders } from '../src/sandbox.ts';
import { telegram, telegramHtml } from '../src/telegram.ts';
import { fakeModel, fakeSpeech, kernel, openStore, tempDir } from './support.ts';

const isolated = process.getuid?.() === 0 ? {} : { skip: 'needs to start as root, as it does in the container' };
const TOKEN = '123456789:AAHtestTOKENtestTOKENtestTOKENtest';
const OWNER = 42;
const STRANGER = 999;
// A 1×1 PNG.
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Telegram's Bot API, as far as Vantage uses it. Updates wait in `inbox` until the bot polls for them. */
async function fakeTelegram() {
  const inbox: object[] = [];
  const calls: { method: string; body: any }[] = [];
  let id = 0;
  let messageId = 100;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    if (request.url === `/file/bot${TOKEN}/photos/p.png`) return void response.end(PICTURE);
    if (request.url === `/file/bot${TOKEN}/voice/v.ogg`) return void response.end('OggS');
    const method = request.url!.replace(`/bot${TOKEN}/`, '');
    const ok = (result: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    if (method === request.url) return void response.writeHead(401).end(JSON.stringify({ ok: false, description: 'Unauthorized' }));
    const body = request.headers['content-type']?.startsWith('multipart/') ? { multipart: raw.toString('latin1') } : JSON.parse(raw.toString() || '{}');
    if (method !== 'getUpdates') calls.push({ method, body });
    if (method === 'getMe') return ok({ username: 'vantage_test_bot' });
    if (method === 'getFile') return ok({ file_path: body.file_id === 'voice' ? 'voice/v.ogg' : 'photos/p.png' });
    if (method === 'sendMessage') return ok({ message_id: ++messageId, chat: { id: body.chat_id, type: 'private' } });
    if (method === 'getUpdates') {
      for (let tries = 0; tries < 10 && !inbox.length; tries++) await new Promise((resolve) => setTimeout(resolve, 30));
      return ok(inbox.splice(0).map((update) => ({ update_id: ++id, ...update })));
    }
    ok(true);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const say = (chat: number, message: object) => inbox.push({ message: { message_id: ++messageId, chat: { id: chat, type: 'private' }, ...message } });
  return { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, inbox, say, close: () => server.close() };
}

const until = async (check: () => unknown, what: string) => {
  for (let tries = 0; tries < 200; tries++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

test('the bot answers in Telegram, but only to the account that paired, with cards to tap and files both ways', { ...isolated, timeout: 60_000 }, async () => {
  const tg = await fakeTelegram();
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'shell', input: { command: 'echo quarterly numbers > report.txt' } }] },
    { text: '## Report\n\n**Done.** It is in [report.txt](/api/files/report.txt) & <ready>.' },
    { text: 'A tiny picture.' },
    { text: 'Nothing today.' },
  ]);
  const store = openStore(dataDir);
  const notifier = new Notifier(store, 'https://vantage.example', tg.api);

  await assert.rejects(telegramSetup(tg.api, 'not-a-token'), /123456789:AAH/);
  const setup = await telegramSetup(tg.api, TOKEN);
  assert.equal(setup.bot, 'vantage_test_bot');
  assert.equal(await telegramSetup(tg.api, TOKEN, setup), setup, 'saving the same token again keeps the pairing');
  notifier.save('telegram', setup);
  assert.equal(notifier.alert({ kind: 'error', title: 'x', text: 'y' }), 'off', 'no alerts before the account is paired');

  const { permissions, connect, close } = await kernel({ plugins: [shell, telegram(notifier, 'https://vantage.example')], dataDir, store });
  store.setSetting('mode', 'ask');
  const chat = store.createSession(connect(model, 'anthropic').id, 'test-model', { title: 'Telegram' });
  store.setSetting('telegram_session', chat.id);
  const sent = (to: number) => tg.calls.filter((call) => call.method === 'sendMessage' && call.body.chat_id === to);

  tg.say(STRANGER, { text: '/start guess' });
  tg.say(STRANGER, { text: `/start ${setup.pairing}x` });
  tg.say(OWNER, { text: `/start ${setup.pairing}` });
  await until(() => sent(OWNER).length, 'the pairing reply');
  assert.match(sent(OWNER)[0]!.body.text, /^Paired\./);
  assert.equal(sent(STRANGER).length, 0, 'strangers get no answer at all');
  assert.equal(notifier.channels().telegram!.chatId, OWNER);
  assert.equal(notifier.view().telegram!.pairing, undefined, 'the code works once');

  tg.say(STRANGER, { text: `/start ${setup.pairing}` });
  tg.say(STRANGER, { text: 'Delete everything' });
  tg.say(OWNER, { text: 'Write the report' });
  const card = await until(() => sent(OWNER).find((call) => call.body.reply_markup?.inline_keyboard?.length), 'the approval card') as { body: any };
  assert.match(card.body.text, /wants to use: shell[\s\S]*echo quarterly numbers/);
  const buttons = card.body.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((button: any) => button.text).slice(0, 2), ['Allow', 'Always in this chat']);
  assert.equal(buttons.at(-1).url, `https://vantage.example/#/c/${chat.id}`);
  tg.inbox.push({ callback_query: { id: 'q1', data: 'a:999', message: { message_id: 1, chat: { id: OWNER, type: 'private' } } } });
  tg.inbox.push({ callback_query: { id: 'q2', data: buttons[0].callback_data, message: { message_id: 1, chat: { id: STRANGER, type: 'private' } } } });
  tg.inbox.push({ callback_query: { id: 'q3', data: buttons[0].callback_data, message: { message_id: 1, chat: { id: OWNER, type: 'private' } } } });

  const report = await until(() => sent(OWNER).find((call) => /Done/.test(call.body.text)), 'the reply') as { body: any };
  assert.equal(report.body.parse_mode, 'HTML');
  assert.equal(report.body.text, '<b>Report</b>\n\n<b>Done.</b> It is in [report.txt](/api/files/report.txt) &amp; &lt;ready&gt;.');
  const file = await until(() => tg.calls.find((call) => call.method === 'sendDocument'), 'the file') as { body: any };
  assert.match(file.body.multipart, /filename="report.txt"[\s\S]*quarterly numbers/);
  const answers = tg.calls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.body.text);
  assert.deepEqual(answers, ['This was already answered.', 'Allow'], 'a stranger’s tap is ignored');
  assert.ok(tg.calls.some((call) => call.method === 'editMessageReplyMarkup'), 'the answered card loses its buttons');
  assert.ok(tg.calls.some((call) => call.method === 'sendChatAction'), 'it shows that it is typing');
  assert.equal(store.messages(chat.id).filter(({ message }) => message.role === 'user').length, 2, 'only the owner’s words reach the chat');

  tg.say(OWNER, { caption: 'Look', photo: [{ file_id: 'small' }, { file_id: 'big' }] });
  await until(() => sent(OWNER).some((call) => call.body.text === 'A tiny picture.'), 'the reply to the picture');
  const pictures = store.messages(chat.id).flatMap(({ message }) => (message.role === 'user' ? message.content : [])).filter((block) => block.type === 'image');
  assert.equal(pictures.length, 1);
  assert.match((pictures[0] as { path: string }).path, /^uploads\/\d{4}-\d\d-\d\d\/telegram-\d+\.jpg$/);

  const long = permissions.question({ sessionId: chat.id, signal: AbortSignal.timeout(10_000), source: 'Vantage', title: 'Long', detail: 'x'.repeat(3100), options: ['Fine'] });
  await until(() => sent(OWNER).some((call) => /x\n\nThis is cut here\. Read the other 100 characters in Vantage/.test(call.body.text)), 'a long question that says it is cut');
  permissions.answer(permissions.waiting()[0]!.id, 'Fine');
  await long;

  assert.equal(notifier.alert({ kind: 'error', title: 'It broke', text: 'details', sessionId: chat.id }), 'sent');
  assert.equal(notifier.alert({ kind: 'waiting', title: 'A question', text: 'q', sessionId: 'other' }), 'sent');
  await until(() => sent(OWNER).some((call) => /Something went wrong\n\nIt broke/.test(call.body.text)), 'the alert');
  assert.ok(!sent(OWNER).some((call) => /A question/.test(call.body.text)), 'questions come as cards, not as alerts');

  tg.say(OWNER, { voice: { file_id: 'voice', mime_type: 'audio/ogg' } });
  await until(() => sent(OWNER).some((call) => /Speech to text is not set up/.test(call.body.text)), 'the advice to set up voice');
  const speech = await fakeSpeech('What is on my calendar?');
  store.setSecret('voice', JSON.stringify({ url: speech.url, key: '', model: 'whisper' }));
  store.setSecret('speech', JSON.stringify({ url: speech.url, key: '', model: 'kokoro', voice: 'af_heart' }));
  tg.say(OWNER, { voice: { file_id: 'voice', mime_type: 'audio/ogg' } });
  const note = await until(() => tg.calls.find((call) => call.method === 'sendVoice'), 'the voice note back') as (typeof tg.calls)[number];
  assert.ok(store.messages(chat.id).some(({ message }) => message.role === 'user' && message.content.some((block) => block.type === 'text' && block.text === 'What is on my calendar?')));
  assert.ok(tg.calls.indexOf(sent(OWNER).find((call) => call.body.text === 'Nothing today.')!) < tg.calls.indexOf(note), 'the text comes first');
  assert.match(note.body.multipart, new RegExp(`name="chat_id"\r\n\r\n${OWNER}\r\n`));
  assert.match(note.body.multipart, /name="voice"; filename="reply\.ogg"\r\nContent-Type: audio\/ogg\r\n\r\nOggS Nothing today\./);
  assert.deepEqual(speech.spoken(), [{ model: 'kokoro', voice: 'af_heart', input: 'Nothing today.', response_format: 'opus' }]);
  assert.equal(tg.calls.filter((call) => call.method === 'sendVoice').length, 1, 'written messages get written answers');
  speech.close();

  tg.say(OWNER, { text: '/new' });
  await until(() => store.setting('telegram_session') !== chat.id, 'a new chat');
  assert.equal(permissions.waiting().length, 0);
  await close();
  model.close();
  tg.close();
});

test('Markdown turns into the HTML Telegram shows, with everything else escaped', () => {
  assert.equal(telegramHtml('# Plan\n**Go** with `a<b` & [docs](https://example.com/?a=1&b=2)\n```js\nif (a < b) x();\n```'),
    '<b>Plan</b>\n<b>Go</b> with <code>a&lt;b</code> &amp; <a href="https://example.com/?a=1&amp;b=2">docs</a>\n<pre>if (a &lt; b) x();\n</pre>');
});
