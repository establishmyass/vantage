import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Notifier } from '../src/notify.ts';
import { openStore } from './support.ts';

/** Just enough of a mail server to take one message. */
function mailServer() {
  const mails: string[] = [];
  const server = createServer((socket) => {
    let buffer = '';
    let data: string[] | undefined;
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data && line === '.') { mails.push(data.join('\n')); data = undefined; socket.write('250 queued\r\n'); }
        else if (data) data.push(line);
        else if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN/i.test(line)) { mails.push(Buffer.from(line.split(' ')[2]!, 'base64').toString()); socket.write('235 ok\r\n'); }
        else if (/^DATA/i.test(line)) { data = []; socket.write('354 go on\r\n'); }
        else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  }).listen(0);
  return { mails, port: () => (server.address() as AddressInfo).port, close: () => server.close() };
}

test('alerts go out by email and text message, and a burst sends one', async () => {
  const smtp = mailServer();
  const notifier = new Notifier(openStore(), 'https://vantage.example');
  notifier.save('email', { host: '127.0.0.1', port: smtp.port(), user: 'me', password: 'mail-password', from: 'bot@example.com', to: 'me@example.com' });
  await notifier.test('email');
  assert.equal(smtp.mails[0], '\0me\0mail-password');
  assert.match(smtp.mails[1]!, /Subject: Vantage: Waiting for you/);
  assert.match(smtp.mails[1]!, /Alerts from Vantage reach you here\./);
  assert.deepEqual(notifier.view().email, { host: '127.0.0.1', port: smtp.port(), user: 'me', from: 'bot@example.com', to: 'me@example.com' });

  notifier.save('email', null);
  notifier.save('sms', { sid: `AC${'0'.repeat(32)}`, token: 'twilio-token', from: '+15550000000', to: '+15551111111' });
  const sent: { url: string; init: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response('{}', { status: 201 }); }) as typeof fetch;
  try {
    for (let i = 0; i < 3; i++) notifier.alert({ kind: 'waiting', title: 'Run the migration?', text: 'psql …', sessionId: 's1' });
    notifier.alert({ kind: 'error', title: 'A chat stopped with an error.', text: 'boom', sessionId: 's1' });
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 2, 'one per kind and chat in two minutes');
  assert.equal(sent[0]!.url, `https://api.twilio.com/2010-04-01/Accounts/AC${'0'.repeat(32)}/Messages.json`);
  assert.equal((sent[0]!.init.headers as Record<string, string>).authorization, `Basic ${Buffer.from(`AC${'0'.repeat(32)}:twilio-token`).toString('base64')}`);
  const body = sent[0]!.init.body as URLSearchParams;
  assert.equal(body.get('To'), '+15551111111');
  assert.equal(body.get('Body'), 'Vantage: Waiting for you: Run the migration?\nhttps://vantage.example/#/c/s1');
  assert.ok(!JSON.stringify(notifier.view()).includes('twilio-token'));
  smtp.close();
});
