import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import type { Duplex } from 'node:stream';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Agent, type Timing } from '../src/agent.ts';
import { Agents } from '../src/agents.ts';
import { Bridge } from '../src/bridge.ts';
import { Permissions } from '../src/permissions.ts';
import { PluginHost, type Plugin } from '../src/plugins.ts';
import { Models } from '../src/providers/index.ts';
import { Secrets } from '../src/secrets.ts';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import type { Protocol, Tool } from '../src/types.ts';
import { Vault } from '../src/vault.ts';

export const MASTER_KEY = 'test-master-key-that-is-long-enough-00';
export const API_KEY = 'sk-test-plaintext-marker';

type Call = { name: string; input?: unknown; rawInput?: string };
export type Scripted = {
  text?: string; thinking?: string; calls?: Call[]; tokens?: number;
  stop?: 'refusal' | 'length'; status?: number; code?: string; cutShort?: boolean; hang?: boolean;
};

/** A model server that speaks one of the three wire formats, plays back scripted replies, and keeps every request. */
export async function fakeModel(protocol: Protocol, script: (Scripted | ((body: any) => Scripted))[], models: object[] = [{ id: 'test-model', type: 'model' }]) {
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.setHeader('content-type', 'application/json');
      return void response.end(JSON.stringify({ data: models, has_more: false }));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (request.url?.includes('count_tokens')) return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
    requests.push(body);
    const next = script.shift() ?? { text: 'script finished' };
    play(protocol, response, typeof next === 'function' ? next(body) : next, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    script,
    url: `http://127.0.0.1:${port}${protocol === 'anthropic' ? '' : '/v1'}`,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

function play(protocol: Protocol, response: ServerResponse, reply: Scripted, turn: number): void {
  if (reply.status) {
    response.writeHead(reply.status, { 'content-type': 'application/json' });
    return void response.end(JSON.stringify({ type: 'error', error: { type: 'test', code: reply.code, message: `scripted ${reply.status}` } }));
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const calls = (reply.calls ?? []).map((call, index) => ({ id: `call_${turn}_${index}`, name: call.name, json: call.rawInput ?? JSON.stringify(call.input ?? {}) }));
  const send = (data: any) => response.write(`${data.type ? `event: ${data.type}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
  const done = () => { if (reply.cutShort) response.destroy(); else if (!reply.hang) finish(); };
  let finish = () => {};

  if (protocol === 'anthropic') {
    const usage = { input_tokens: reply.tokens ?? 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    send({ type: 'message_start', message: { id: `msg_${turn}`, type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage } });
    let index = 0;
    const block = (start: object, ...deltas: object[]) => {
      send({ type: 'content_block_start', index, content_block: start });
      deltas.forEach((delta) => send({ type: 'content_block_delta', index, delta }));
      send({ type: 'content_block_stop', index: index++ });
    };
    if (reply.thinking !== undefined) {
      block({ type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: reply.thinking }, { type: 'signature_delta', signature: `signed-${turn}` });
    }
    if (reply.text) block({ type: 'text', text: '' }, { type: 'text_delta', text: reply.text });
    calls.forEach((call) => block({ type: 'tool_use', id: call.id, name: call.name, input: {} }, { type: 'input_json_delta', partial_json: call.json }));
    const stop_reason = reply.stop === 'refusal' ? 'refusal' : reply.stop === 'length' ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn';
    finish = () => {
      send({ type: 'message_delta', delta: { stop_reason, stop_sequence: null, stop_details: null }, usage });
      send({ type: 'message_stop' });
      response.end();
    };
  } else if (protocol === 'responses') {
    const items: any[] = [];
    if (reply.thinking !== undefined) items.push({ type: 'reasoning', id: `rs_${turn}`, summary: [], encrypted_content: `signed-${turn}` });
    if (reply.text) {
      send({ type: 'response.output_text.delta', delta: reply.text });
      items.push({ type: 'message', id: `msg_${turn}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] });
    }
    calls.forEach((call) => items.push({ type: 'function_call', id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: call.json, status: 'completed' }));
    items.forEach((item, output_index) => send({ type: 'response.output_item.done', output_index, item }));
    const incomplete_details = reply.stop ? { reason: reply.stop === 'refusal' ? 'content_filter' : 'max_output_tokens' } : null;
    finish = () => {
      send({
        type: reply.stop ? 'response.incomplete' : 'response.completed',
        response: { id: `resp_${turn}`, status: reply.stop ? 'incomplete' : 'completed', incomplete_details, output: [], usage: { input_tokens: reply.tokens ?? 10, output_tokens: 5, total_tokens: (reply.tokens ?? 10) + 5 } },
      });
      response.end();
    };
  } else {
    const chunk = (delta: object, finish_reason: string | null = null) => send({ choices: [{ index: 0, delta, finish_reason }] });
    if (reply.thinking !== undefined) chunk({ reasoning_content: reply.thinking });
    if (reply.text) chunk({ role: 'assistant', content: reply.text });
    calls.forEach((call, index) => {
      // Arguments arrive in pieces, and some vendors attach a signature that has to come back.
      const half = Math.ceil(call.json.length / 2);
      chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: call.json.slice(0, half) }, extra_content: { signature: `signed-${turn}` } }] });
      chunk({ tool_calls: [{ index, function: { arguments: call.json.slice(half) } }] });
    });
    finish = () => {
      chunk({}, reply.stop === 'refusal' ? 'content_filter' : reply.stop === 'length' ? 'length' : calls.length ? 'tool_calls' : 'stop');
      send({ choices: [], usage: { prompt_tokens: reply.tokens ?? 10, completion_tokens: 5 } });
      response.write('data: [DONE]\n\n');
      response.end();
    };
  }
  // Let what was written so far reach the client before ending or cutting the connection.
  setTimeout(done, 5);
}

/**
 * A speech service with OpenAI's audio API. It hears `heard` in any recording, and reads text aloud as its format's
 * first bytes followed by the text itself. A voice named `nope` fails the way Kokoro-FastAPI does.
 */
export async function fakeSpeech(heard = 'What is on my calendar?') {
  const requests: { path: string; auth?: string; body: any }[] = [];
  const server = createServer(async (request, response) => {
    const raw = await readBody(request);
    const speaking = request.url!.endsWith('/audio/speech');
    const body = speaking ? JSON.parse(raw) : {};
    requests.push({ path: request.url!, auth: request.headers.authorization, body });
    if (!speaking) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: heard }));
    if (body.voice === 'nope') return void response.writeHead(400, { 'content-type': 'application/json' }).end('{"detail":{"error":"validation_error","message":"Voice nope not found"}}');
    const opus = body.response_format === 'opus';
    response.writeHead(200, { 'content-type': opus ? 'audio/ogg' : 'audio/mpeg' }).end(`${opus ? 'OggS' : 'ID3'} ${body.input}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    spoken: () => requests.filter((request) => request.path.endsWith('/audio/speech')).map((request) => request.body),
    close: () => server.close(),
  };
}

export const tempDir = () => mkdtempSync(join(tmpdir(), 'vantage-test-'));

export function openStore(dir = tempDir()): Store {
  return new Store(join(dir, 'vantage.db'), new Vault(MASTER_KEY));
}

export type Kernel = Awaited<ReturnType<typeof kernel>>;

export async function kernel({ tools = [], plugins = [], store = openStore(), dataDir = tempDir(), timing = {}, agentSpecs }: {
  tools?: Tool[]; plugins?: (Plugin | ((host: PluginHost) => Plugin))[]; store?: Store; dataDir?: string; timing?: Partial<Timing>; agentSpecs?: ConstructorParameters<typeof Agents>[2];
} = {}) {
  const agents = new Agents(dataDir, store, agentSpecs);
  const models = new Models(store, { agents });
  const permissions = new Permissions(store);
  const tasks = new Tasks(store);
  const secrets = new Secrets(store);
  const host = new PluginHost(permissions, secrets);
  const agent = new Agent({ store, models, plugins: host, permissions, tasks, agents, bridge: new Bridge() }, { retryMs: [1], silenceMs: 60_000, ...timing });
  const services = { dataDir, store, models, agent, permissions, tasks, secrets };
  await host.load({ name: 'test-tools', setup: ({ setTools }) => setTools(tools) }, services, true);
  for (const plugin of plugins) await host.load(typeof plugin === 'function' ? plugin(host) : plugin, services, true);
  return {
    store, models, host, agent, agents, permissions, tasks, services, secrets,
    connect: (model: { url: string }, protocol: Protocol, contextLimit = 100_000, label = 'Test') =>
      store.addConnection({ label, protocol, baseUrl: model.url, auth: 'key', contextLimit }, API_KEY),
    close: async () => { tasks.close(); await agent.close(); await host.close(); store.db.close(); },
  };
}

/** A chat's messages as short lines, without the parts Vantage adds. */
export const texts = (store: Store, sessionId: string): string[] => store.messages(sessionId).map(({ message }) =>
  message.role === 'notice' ? `${message.kind}!` : message.content.filter((block) => block.type !== 'context').map((block) =>
    block.type === 'text' ? `${message.role}: ${block.text}` : block.type === 'tool_call' ? `call ${block.name}` : block.type === 'image' ? `picture ${block.path}` : `result ${block.text}`).join(' | '));

export const echo = (log: string[] = []): Tool => ({
  name: 'echo',
  description: 'Say it back',
  safe: true,
  input: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'string' } } },
  run: async ({ value }: { value: string }) => { log.push(value); return `echo: ${value}`; },
});

export const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

/** Stands in for the solving services, and lets every other request through. */
export function fakeSolver(t: TestContext, answer: (method: string, body: any) => object | Response) {
  const real = globalThis.fetch;
  const requests: { method: string; body: any }[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const match = String(url).match(/^https:\/\/api\.(?:2captcha|capsolver|anti-captcha)\.com\/(\w+)$/);
    if (!match) return real(url, init);
    const body = JSON.parse(String(init?.body));
    requests.push({ method: match[1]!, body });
    const reply = answer(match[1]!, body);
    return reply instanceof Response ? reply : Response.json(reply);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return requests;
}

export type TestSocket = { url: string; send(data: unknown): void; close(code: number): void; destroy(): void; closedWith?: number };

/**
 * Just enough of RFC 6455 for the fake chat servers: the handshake, unfragmented frames, pings and closing. Each
 * message is JSON. `open` gets every new socket and returns what to do with the messages that come in on it.
 */
export function acceptWebSockets(server: Server, open: (socket: TestSocket) => (message: any) => void): TestSocket[] {
  const sockets: TestSocket[] = [];
  server.on('upgrade', (request: IncomingMessage, raw: Duplex) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    raw.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    raw.on('error', () => {});
    const frame = (opcode: number, payload: Buffer) => {
      const size = payload.length < 126 ? 0 : payload.length < 65_536 ? 2 : 8;
      const head = Buffer.alloc(2 + size);
      head[0] = 0x80 | opcode;
      head[1] = size === 0 ? payload.length : size === 2 ? 126 : 127;
      if (size === 2) head.writeUInt16BE(payload.length, 2);
      if (size === 8) head.writeBigUInt64BE(BigInt(payload.length), 2);
      return Buffer.concat([head, payload]);
    };
    const socket: TestSocket = {
      url: request.url!,
      send: (data) => raw.write(frame(1, Buffer.from(JSON.stringify(data)))),
      close: (code) => raw.end(frame(8, Buffer.from([code >> 8, code & 255]))),
      destroy: () => raw.destroy(),
    };
    sockets.push(socket);
    const receive = open(socket);
    let buffer = Buffer.alloc(0);
    raw.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = buffer[1]! & 0x7f;
        let at = 2;
        if (length === 126) [length, at] = [buffer.length >= 4 ? buffer.readUInt16BE(2) : Infinity, 4];
        else if (length === 127) [length, at] = [buffer.length >= 10 ? Number(buffer.readBigUInt64BE(2)) : Infinity, 10];
        const mask = buffer[1]! & 0x80 ? buffer.subarray(at, at + 4) : undefined;
        if (mask) at += 4;
        if (buffer.length < at + length) return;
        const payload = Buffer.from(buffer.subarray(at, at + length));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
        const opcode = buffer[0]! & 0x0f;
        buffer = buffer.subarray(at + length);
        if (opcode === 1) receive(JSON.parse(payload.toString()));
        if (opcode === 9) raw.write(frame(10, payload));
        if (opcode === 8) {
          socket.closedWith = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          raw.end(frame(8, payload.subarray(0, 2)));
        }
      }
    });
  });
  return sockets;
}
