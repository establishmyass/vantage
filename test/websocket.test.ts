import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { accept, type Peer } from '../src/websocket.ts';

/** A frame as a client sends it: masked. */
function frame(opcode: number, fin: boolean, text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]), mask, payload.map((byte, i) => byte ^ mask[i & 3]!)]);
}

test('a WebSocket server end speaks to Node’s own client and to frames cut anywhere', async () => {
  const peers: Peer[] = [];
  const server = createServer().listen(0, '127.0.0.1');
  server.on('upgrade', (req, socket, head) => {
    const peer = accept(req, socket, head);
    if (!peer) return;
    peers.push(peer);
    peer.on('message', (text) => peer.send(`echo ${text}`));
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const client = new WebSocket(`ws://127.0.0.1:${port}/`);
  const received: string[] = [];
  client.onmessage = ({ data }) => received.push(String(data));
  await once(client, 'open');
  const messages = ['hi', 'é'.repeat(200), 'x'.repeat(100_000)];
  for (const message of messages) client.send(message);
  for (let tries = 0; received.length < messages.length && tries < 100; tries++) await sleep(20);
  assert.deepEqual(received, messages.map((message) => `echo ${message}`), 'short, 16-bit and 64-bit lengths');
  const closed = once(client, 'close');
  peers[0]!.close();
  assert.equal(((await closed)[0] as CloseEvent).code, 1000);

  const raw = connect(port, '127.0.0.1');
  raw.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  let reply = Buffer.alloc(0);
  raw.on('data', (chunk: Buffer) => { reply = Buffer.concat([reply, chunk]); });
  for (let tries = 0; !reply.includes('\r\n\r\n') && tries < 100; tries++) await sleep(20);
  assert.match(reply.toString(), /^HTTP\/1.1 101[^]*Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/, 'the accept key from RFC 6455');
  reply = Buffer.alloc(0);
  const bytes = Buffer.concat([frame(0x1, false, 'hel'), frame(0x9, true, 'ping'), frame(0x0, true, 'lo'), frame(0x8, true, '')]);
  for (let i = 0; i < bytes.length; i += 3) {
    raw.write(bytes.subarray(i, i + 3));
    await sleep(1);
  }
  await once(raw, 'close');
  assert.deepEqual([...reply.subarray(0, 6)], [0x8a, 4, ...Buffer.from('ping')], 'a ping in the middle of a message gets its pong');
  assert.deepEqual([...reply.subarray(6, 18)], [0x81, 10, ...Buffer.from('echo hello')], 'the two halves arrive as one message');
  assert.deepEqual([...reply.subarray(18)], [0x88, 2, 0x03, 0xe8], 'a close is answered with a close');

  const refused = request({ port, host: '127.0.0.1', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }).end();
  assert.equal(((await once(refused, 'response'))[0] as { statusCode: number }).statusCode, 400, 'no key, no WebSocket');
  server.close();
});
