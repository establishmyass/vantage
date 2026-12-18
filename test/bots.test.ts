import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Agent } from '../src/agent.ts';
import { Browser } from '../src/browser.ts';
import type { Config } from '../src/config.ts';
import { Notifier } from '../src/notify.ts';
import { PERSONAS } from '../src/persona.ts';
import { bots, MAX_ASKS } from '../src/plugins/bots.ts';
import { control } from '../src/plugins/control.ts';
import { McpPlugin } from '../src/plugins/mcp.ts';
import { listMemories, memory, MIGRATIONS as MEMORY_MIGRATIONS, recall, saveMemory } from '../src/plugins/memory.ts';
import { createHttpServer } from '../src/server.ts';
import { MIGRATIONS, type Store } from '../src/store.ts';
import { echo, fakeModel, kernel, openStore, tempDir, texts, type Kernel } from './support.ts';

const BOT = { persona: 'blank', instructions: '', mode: null, model: null, tools: null } as const;

/** Waits until no chat is running, including chats that other chats woke on the way. */
async function settle(store: Store, agent: Agent): Promise<void> {
  for (let busy = true; busy;) {
    busy = false;
    for (const { id } of store.sessions()) {
      if (!agent.isRunning(id)) continue;
      busy = true;
      await agent.idle(id);
    }
  }
}

const tool = (system: Kernel, sessionId: string, name: string, input: Record<string, unknown>) =>
  system.host.run({ type: 'tool_call', id: 'call', name, input }, { sessionId, signal: new AbortController().signal });

test('the one bot from before carries over its settings, chats and notes, and a new install starts with one', async () => {
  const dir = tempDir();
  const old = new DatabaseSync(join(dir, 'vantage.db'));
  old.exec('CREATE TABLE migrations (component TEXT PRIMARY KEY, applied INTEGER NOT NULL) STRICT');
  for (const sql of [...MIGRATIONS.slice(0, 3), MEMORY_MIGRATIONS[0]!]) old.exec(sql);
  old.exec(`
    INSERT INTO migrations VALUES ('main', 3), ('memory', 1);
    INSERT INTO connections VALUES ('c1', 'Old', 'chat', 'http://127.0.0.1:1', 'key', x'00', 1000, 0);
    INSERT INTO settings VALUES ('persona', 'amadeus'), ('instructions', 'Be brief.'), ('auto_model', 'off'), ('last_connection', 'c1'), ('last_model', 'm1');
    INSERT INTO sessions (id, title, connection_id, model, updated_at) VALUES ('s1', 'Old chat', 'c1', 'm1', 0);
    INSERT INTO memories (kind, content, created_at) VALUES ('profile', 'The user is called Okabe', 0), ('fact', 'The lab is upstairs', 0), ('lesson', 'Gone', 0);
    DELETE FROM memories WHERE id = 3;
  `);
  old.close();

  const { store, close } = await kernel({ store: openStore(dir), plugins: [memory] });
  const [bot, ...more] = store.bots();
  assert.deepEqual(more, []);
  assert.deepEqual({ ...bot!, id: '', createdAt: 0 },
    { id: '', name: 'Amadeus', persona: 'amadeus', instructions: 'Be brief.', mode: null, model: { connectionId: 'c1', model: 'm1' }, tools: null, createdAt: 0 });
  assert.equal(store.session('s1')!.botId, bot!.id, 'every chat belongs to it');
  assert.deepEqual(listMemories(store).map(({ content, botId }) => [content, botId]), [['The lab is upstairs', bot!.id], ['The user is called Okabe', null]],
    'its facts are its own, and notes about the user are shared');
  assert.equal(saveMemory(store, 'fact', 'New', [], bot!.id), 4, 'the number of a forgotten note is not given out again');
  await close();

  const fresh = openStore();
  assert.deepEqual(fresh.bots().map(({ name, persona, model }) => [name, persona, model]), [['Vantage', 'blank', null]]);
  fresh.db.close();
});

test('each bot brings its own character, instructions and tools to its chats', async () => {
  const model = await fakeModel('anthropic', [{ text: 'Bonjour.' }, { calls: [{ name: 'echo', input: { value: 'x' } }] }, { text: 'Trains.' }]);
  const ran: string[] = [];
  const { store, agent, connect, close } = await kernel({ tools: [echo(ran)], plugins: [control, memory] });
  const connection = connect(model, 'anthropic').id;
  const ann = store.updateBot(store.bots()[0]!.id, { name: 'Ann', instructions: 'Answer in French.' });
  const ben = store.addBot({ ...BOT, name: 'Ben', persona: 'amadeus', instructions: 'Only talk about trains.\nNever about planes.', tools: ['memory'] });
  const annChat = store.createSession(connection, 'test-model');
  const benChat = store.createSession(connection, 'test-model', { botId: ben.id });
  assert.equal(annChat.botId, ann.id, 'a chat goes to the first bot unless it names another');
  for (const chat of [annChat, benChat]) {
    agent.send(chat.id, 'Hi');
    await agent.idle(chat.id);
  }

  const [toAnn, toBen] = model.requests.map((body) => ({ system: body.system[0].text as string, tools: body.tools.map((spec: any) => spec.name) as string[] }));
  assert.ok(toAnn!.system.startsWith(PERSONAS.blank) && toAnn!.system.includes('You are Ann') && toAnn!.system.endsWith('Answer in French.'));
  assert.ok(toAnn!.system.includes('- Ben: Only talk about trains.\n'), 'it knows who else it can ask, by the first line of their instructions');
  assert.ok(toBen!.system.startsWith(PERSONAS.amadeus) && toBen!.system.includes('You are Ben') && toBen!.system.endsWith('Never about planes.'));
  assert.ok(toAnn!.tools.includes('echo') && toAnn!.tools.includes('memory_save'));
  assert.ok(!toBen!.tools.includes('echo') && toBen!.tools.includes('memory_save') && toBen!.tools.includes('ask_user'), 'its own plugins, and the loop’s own tools');
  assert.deepEqual(model.requests[2].tools, model.requests[1].tools, 'the prefix stays as it was');
  assert.deepEqual(ran, [], 'a tool the bot does not have does not run, even when asked for');
  assert.match(texts(store, benChat.id)[2]!, /no tool named "echo"/);
  model.close();
  await close();
});

test('notes about the user are shared, and each bot keeps its facts and lessons to itself', async () => {
  const system = await kernel({ plugins: [memory] });
  const { store, close } = system;
  const ann = store.bots()[0]!;
  const ben = store.addBot({ ...BOT, name: 'Ben' });
  const annChat = store.startChat();
  const benChat = store.startChat({ botId: ben.id });
  await tool(system, annChat.id, 'memory_save', { kind: 'profile', content: 'The user is called Okabe' });
  const saved = await tool(system, annChat.id, 'memory_save', { kind: 'fact', content: 'The lab key is under the mat' });
  const annFact = Number(/#(\d+)/.exec(saved.text)![1]);

  assert.match(recall(store, annChat.id, 'Where is the lab key?')!.text, /under the mat/);
  const benSees = recall(store, benChat.id, 'Where is the lab key?')!.text;
  assert.match(benSees, /Okabe/);
  assert.doesNotMatch(benSees, /under the mat/);
  assert.equal((await tool(system, benChat.id, 'memory_search', { query: 'lab key' })).text, 'Nothing found.');
  assert.equal((await tool(system, benChat.id, 'memory_forget', { id: annFact })).isError, true, 'nor can it forget them');
  await tool(system, benChat.id, 'memory_save', { kind: 'fact', content: 'The lab key is under the mat' });
  assert.deepEqual(listMemories(store).map(({ botId }) => botId), [ben.id, ann.id, null], 'the same words make a note of its own');
  await close();
});

test('a chat’s own permissions come first, then its bot’s, then the setting for everything', async () => {
  const { store, permissions, close } = await kernel();
  store.setSetting('mode', 'auto');
  const ben = store.addBot({ ...BOT, name: 'Ben', mode: 'ask' });
  const plain = store.startChat();
  const benChat = store.startChat({ botId: ben.id });
  const own = store.startChat({ botId: ben.id, mode: 'full' });
  assert.deepEqual([plain, benChat, own].map(({ id }) => permissions.mode(id)), ['auto', 'ask', 'full']);
  store.updateBot(ben.id, { mode: null });
  assert.equal(permissions.mode(benChat.id), 'auto');
  await close();
});

test('a bot hands a task to another, in a chat of its own, and the answer wakes the chat that asked', async () => {
  // Whether the answer arrives during the asking turn or after it, the asking bot replies to it once.
  const annModel = await fakeModel('anthropic', Array(3).fill((body: any) => {
    const last = JSON.stringify(body.messages.at(-1));
    return last.includes('answered') ? { text: 'Ben says 42.' }
      : last.includes('tool_result') ? { text: 'Ben is on it.' }
      : { calls: [{ name: 'bot_ask', input: { bot: 'ben', task: 'What is 6 times 7?' } }] };
  }));
  const benModel = await fakeModel('chat', [{ text: '42' }]);
  const { store, agent, connect, close } = await kernel({ plugins: [bots] });
  const ann = store.updateBot(store.bots()[0]!.id, { name: 'Ann', model: { connectionId: connect(annModel, 'anthropic').id, model: 'test-model' } });
  const ben = store.addBot({ ...BOT, name: 'Ben', model: { connectionId: connect(benModel, 'chat', 100_000, 'Other').id, model: 'test-model' } });
  const chat = store.startChat({ mode: 'ask' });
  assert.deepEqual([chat.botId, chat.connectionId, chat.auto], [ann.id, ann.model!.connectionId, false], 'a chat starts on its bot’s model');

  agent.send(chat.id, 'Ask Ben');
  await settle(store, agent);
  const asked = store.sessions().find((session) => session.botId === ben.id)!;
  assert.deepEqual([asked.title, asked.connectionId, asked.mode], ['Ann: What is 6 times 7?', ben.model!.connectionId, 'ask'],
    'on Ben’s model, and no freer than the chat that asked');
  assert.match(JSON.stringify(benModel.requests[0]), /Ann, another of your user's bots, hands you this task[\s\S]*What is 6 times 7\?/);
  assert.equal(texts(store, asked.id).at(-1), 'assistant: 42');
  assert.ok(annModel.requests.some((body) => /Ben answered[\s\S]*42/.test(JSON.stringify(body.messages.at(-1)))));
  assert.equal(texts(store, chat.id).at(-1), 'assistant: Ben says 42.');
  assert.equal(store.messages(chat.id).filter(({ message }) => message.role === 'user' && message.content.some((block) => block.type === 'context' && block.label === 'Answer from a bot')).length, 1);

  agent.send(asked.id, 'And 7 times 7?');
  await settle(store, agent);
  assert.equal(texts(store, chat.id).at(-1), 'assistant: Ben says 42.', 'the answer goes back once, and talking to Ben later stays with Ben');
  annModel.close();
  benModel.close();
  await close();
});

test('bots that keep handing a task to each other are stopped after a few steps', async () => {
  // Each bot passes on any task it gets, and is done once it hears back.
  const model = await fakeModel('anthropic', Array(40).fill((body: any) => {
    const last = JSON.stringify(body.messages.at(-1));
    if (last.includes('answered')) return { text: 'Heard back.' };
    if (last.includes('tool_result')) return { text: 'Waiting.' };
    const other = JSON.stringify(body.system).includes('You are Ann') ? 'Ben' : 'Ann';
    return { calls: [{ name: 'bot_ask', input: { bot: other, task: 'Pass this on.' } }] };
  }));
  const { store, agent, connect, close } = await kernel({ plugins: [bots] });
  const own = { connectionId: connect(model, 'anthropic').id, model: 'test-model' };
  store.updateBot(store.bots()[0]!.id, { name: 'Ann', model: own });
  store.addBot({ ...BOT, name: 'Ben', model: own });
  const chat = store.startChat();
  agent.send(chat.id, 'Start');
  await settle(store, agent);

  const chats = store.sessions();
  assert.equal(chats.length, 4, 'the chat that started it and three steps down the line');
  const last = chats.find((session) => texts(store, session.id).some((line) => line.includes('the limit')));
  assert.ok(last, 'the last in line was told to do it itself');
  const answers = store.messages(chat.id).flatMap(({ message }) => (message.role === 'user' ? message.content : []))
    .flatMap((block) => (block.type === 'context' && block.label === 'Answer from a bot' ? [block.text] : []));
  assert.equal(answers.length, 1);
  assert.match(answers[0]!, /Heard back\./, 'a bot answers only after the bot it asked has answered it');
  assert.equal(texts(store, chat.id).at(-1), 'assistant: Heard back.');
  model.close();
  await close();
});

test('a bot that asks again every time it hears back is stopped after a few asks', async () => {
  // Each ask is worded differently, so the check for a bot repeating itself does not catch it first.
  let round = 0;
  const model = await fakeModel('anthropic', Array(60).fill((body: any) => {
    if (!JSON.stringify(body.system).includes('You are Ann')) return { text: 'Done.' };
    return JSON.stringify(body.messages.at(-1)).includes('tool_result') ? { text: 'Waiting.' } : { calls: [{ name: 'bot_ask', input: { bot: 'Ben', task: `Once more, round ${++round}.` } }] };
  }));
  const { store, agent, connect, close } = await kernel({ plugins: [bots] });
  const own = { connectionId: connect(model, 'anthropic').id, model: 'test-model' };
  store.updateBot(store.bots()[0]!.id, { name: 'Ann', model: own });
  store.addBot({ ...BOT, name: 'Ben', model: own });
  const chat = store.startChat();
  agent.send(chat.id, 'Start');
  await settle(store, agent);

  assert.equal(store.sessions().length, 1 + MAX_ASKS, 'the chat that asked and one chat per ask');
  assert.ok(texts(store, chat.id).some((line) => line.includes(`${MAX_ASKS} times in the last hour`)), 'the next ask was refused with the reason');
  model.close();
  await close();
});

test('deleting a bot keeps its chats and what it learned, and the last bot stays', async () => {
  const system = await kernel({ plugins: [memory] });
  const { store, close } = system;
  const [ann] = store.bots();
  assert.throws(() => store.deleteBot(ann!.id), /at least one bot/);
  const connection = store.addConnection({ label: 'x', protocol: 'chat', baseUrl: 'http://127.0.0.1:1', auth: 'key', contextLimit: 1000 }, 'key');
  const ben = store.addBot({ ...BOT, name: 'Ben', model: { connectionId: connection.id, model: 'm' } });
  const benChat = store.startChat({ botId: ben.id });
  await tool(system, benChat.id, 'memory_save', { kind: 'lesson', content: 'Trains run late on Sundays' });
  store.deleteConnection(connection.id);
  assert.equal(store.bot(ben.id)!.model, null, 'a removed model goes back to the automatic choice');

  store.deleteBot(ben.id);
  assert.deepEqual(store.bots().map(({ id }) => id), [ann!.id]);
  assert.equal(store.session(benChat.id)!.botId, ann!.id, 'its chats go on with the first bot');
  assert.deepEqual(listMemories(store).map(({ content, botId }) => [content, botId]), [['Trains run late on Sundays', null]], 'its notes are shared');
  assert.match(recall(store, store.startChat().id, 'trains on Sunday')!.text, /late on Sundays/);
  await close();
});

test('the app adds, changes and deletes bots, and starts chats with them', async () => {
  const system = await kernel();
  const { store, close } = system;
  const dataDir = tempDir();
  const server = createHttpServer({
    ...system, plugins: system.host, config: { dataDir, accessToken: 'a'.repeat(40), secureCookies: false } as Config,
    mcp: new McpPlugin(), notifier: new Notifier(store, ''), browser: new Browser(dataDir),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  store.db.prepare('INSERT INTO logins VALUES (?, ?)').run(createHash('sha256').update('signed-in').digest('hex'), Date.now() + 60_000);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, {
      method, headers: { cookie: 'vantage_login=signed-in', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const first = store.bots()[0]!;

  for (const wrong of [{}, { name: 'vantage' }, { name: 'Ben', persona: 'pirate' }, { name: 'Ben', tools: ['../etc'] }, { name: 'Ben', tools: 'all' },
    { name: 'Ben', mode: 'wild' }, { name: 'Ben', model: { connectionId: 'gone', model: 'x' } }, { name: 'B'.repeat(41) }]) {
    assert.equal((await call('POST', '/bots', wrong)).status, 400, JSON.stringify(wrong));
  }
  const ben = (await call('POST', '/bots', { name: 'Ben', persona: 'amadeus', instructions: ' Trains. ', mode: 'ask', tools: ['web', 'web'] })).body;
  assert.deepEqual([ben.persona, ben.instructions, ben.mode, ben.model, ben.tools], ['amadeus', 'Trains.', 'ask', null, ['web']]);
  assert.equal((await call('PUT', `/bots/${ben.id}`, { name: 'Ben', mode: null, tools: null })).status, 200, 'it may keep its own name');
  assert.deepEqual((await call('GET', '/state')).body.bots.map(({ name, mode, tools }: any) => [name, mode, tools]), [['Vantage', null, null], ['Ben', null, null]]);

  assert.equal((await call('POST', '/sessions', { botId: 'gone' })).status, 404);
  const chat = (await call('POST', '/sessions', { botId: ben.id })).body;
  assert.deepEqual([chat.botId, chat.auto], [ben.id, true], 'with no model named, it starts on the bot’s, which is the automatic choice');

  assert.equal((await call('PUT', '/settings', { persona: 'amadeus' })).status, 200);
  assert.equal(store.bot(first.id)!.persona, 'amadeus', 'the setup in the terminal still picks the personality');
  assert.equal((await call('DELETE', `/bots/${ben.id}`)).status, 200);
  assert.equal(store.session(chat.id)!.botId, first.id);
  const last = await call('DELETE', `/bots/${first.id}`);
  assert.deepEqual([last.status, last.body.error], [400, 'There has to be at least one bot. Add another before you delete this one.']);
  server.close();
  await close();
});
