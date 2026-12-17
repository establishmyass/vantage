import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { control } from '../src/plugins/control.ts';
import { delegate } from '../src/plugins/delegate.ts';
import { Repeats } from '../src/repeats.ts';
import type { AgentEvent, Tool } from '../src/types.ts';
import { asked } from './permissions.test.ts';
import { echo, fakeModel, kernel, openStore, texts } from './support.ts';

const call = (value: string) => ({ calls: [{ name: 'echo', input: { value } }] });

test('only going round in circles counts as repeating', () => {
  const repeats = new Repeats();
  const feed = (steps: string) => [...steps].map((step) => repeats.add(step)).at(-1);
  assert.equal(feed('abcdefgh'), 1);
  assert.equal(feed('xxx'), 3);
  assert.equal(feed('e1t1e2t1e3t1'), 1, 'the same test after different edits is progress');
  assert.equal(feed('abababab'), 4);
  assert.equal(feed('pqrpqrpqr'), 3);
  repeats.reset();
  assert.equal(repeats.count(), 0);
});

test('a run has no step limit, and one that goes in circles is nudged and then asks', async () => {
  const model = await fakeModel('anthropic', [
    ...Array.from({ length: 200 }, (_, step) => call(`step ${step}`)),
    ...Array.from({ length: 6 }, () => call('stuck')),
    { text: 'Found another way.' },
  ]);
  const { store, agent, permissions, connect, close } = await kernel({ tools: [{ ...echo(), safe: true }] });
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  agent.send(session.id, 'Work');
  const [question] = await asked(permissions);
  assert.equal(model.requests.length, 206);
  assert.match(question!.title, /repeated the same step 6 times/);
  assert.doesNotMatch(JSON.stringify(model.requests[202].messages), /same calls several times/);
  assert.match(JSON.stringify(model.requests[203].messages), /same calls several times/, 'told after the third time');
  permissions.answer(question!.id, 'Keep going');
  await agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: Found another way.');
  model.close();
  await close();
});

test('limits exist only when the user sets them', async () => {
  const model = await fakeModel('anthropic', [call('1'), call('2'), call('3'), { text: 'Done.' }]);
  const { store, agent, permissions, connect, close } = await kernel({ tools: [{ ...echo(), safe: true }] });
  store.setSetting('limit_steps', '2');
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  agent.send(session.id, 'Work');
  const [question] = await asked(permissions);
  assert.match(question!.title, /2 steps, which is the limit you set/);
  permissions.answer(question!.id, 'Stop');
  await agent.idle(session.id);
  assert.equal(model.requests.length, 2);
  assert.equal(texts(store, session.id).at(-1), 'stopped!');
  model.close();
  await close();
});

test('an outage is waited out in view, and a silent connection is dropped and tried again', async () => {
  const model = await fakeModel('chat', [...Array.from({ length: 12 }, () => ({ status: 503 })), { text: 'half', hang: true }, { text: 'Back.' }]);
  const { store, agent, connect, close } = await kernel({ timing: { silenceMs: 150 } });
  const session = store.createSession(connect(model, 'chat').id, 'test-model');
  const states: string[] = [];
  agent.events.on('session', (_, event: AgentEvent) => { if (event.type === 'status' && event.text) states.push(event.text); });
  agent.send(session.id, 'Hi');
  await agent.idle(session.id);
  assert.deepEqual(texts(store, session.id), ['user: Hi', 'assistant: Back.']);
  assert.equal(states.length, 13);
  assert.equal(states.at(-1), 'The model stopped answering.');
  model.close();
  await close();
});

test('slow work goes on in the background, wakes the chat when it ends, and is accounted for after a restart', async () => {
  const gates = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  let started = 0;
  const slow = (tasks: () => Awaited<ReturnType<typeof kernel>>['tasks']): Tool => ({
    name: 'slow', description: '', safe: true, paced: true, input: { type: 'object' },
    run: (_, { sessionId, signal }) => tasks().run({ sessionId, title: 'long job', waitMs: 10, signal }, (_signal, report) => { report('halfway'); return gates[started++]!.promise; }),
  });
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'slow' }] }, { text: 'It is running.' },
    { calls: [{ name: 'task_output', input: { id: 1 } }] }, { text: 'It worked.' },
    { calls: [{ name: 'slow' }] }, { text: 'Again.' }, { text: 'It was lost.' },
  ]);
  const store = openStore();
  const first = await kernel({ tools: [slow(() => first.tasks)], plugins: [control], store });
  const session = store.createSession(first.connect(model, 'anthropic').id, 'test-model');
  first.agent.send(session.id, 'Start');
  await first.agent.idle(session.id);
  assert.match(texts(store, session.id)[2]!, /background as task 1[^]*halfway/);
  assert.equal(first.tasks.running().length, 1);
  gates[0]!.resolve('SECRET RESULT');
  while (!first.agent.isRunning(session.id)) await sleep(2);
  await first.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: It worked.');
  const woken = JSON.stringify(model.requests[2].messages.at(-1));
  assert.ok(woken.includes('[Background task 1] finished') && !woken.includes('SECRET RESULT'), 'output only ever arrives as a tool result');
  assert.match(JSON.stringify(model.requests[3].messages.at(-1)), /SECRET RESULT/);

  first.agent.send(session.id, 'Once more');
  await first.agent.idle(session.id);
  first.tasks.close();
  await first.agent.close();
  const second = await kernel({ plugins: [control], store });
  second.agent.resume();
  await second.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: It was lost.');
  assert.match(JSON.stringify(model.requests.at(-1).messages.at(-1)), /Background task 2\] was cut off by a restart/);
  model.close();
  await second.close();
});

test('a chat left on automatic picks its model, moves on when an account runs out, and can hand itself over', async () => {
  const strong = await fakeModel('anthropic', [{ text: '{"pick": 2, "why": "quick question"}' }, { text: '{"pick": 1, "why": "only one left"}' }, { text: 'From the strong one.' }]);
  const cheap = await fakeModel('chat', [{ status: 429, code: 'insufficient_quota' }]);
  const { store, agent, connect, models, close } = await kernel({ plugins: [delegate] });
  connect(strong, 'anthropic', 100_000, 'Strong');
  connect(cheap, 'chat', 100_000, 'Cheap');
  const third = await fakeModel('chat', [{ text: 'never asked' }]);
  connect(third, 'chat', 100_000, 'Third');
  const session = store.createSession('', '', { auto: true });
  agent.send(session.id, 'What is the capital of France?');
  await agent.idle(session.id);
  const asked = JSON.stringify(strong.requests[0].messages);
  assert.match(asked, /1\. Strong\/test-model[^]*2\. Cheap\/test-model[^]*capital of France/);
  assert.deepEqual(texts(store, session.id).filter((line) => !line.startsWith('user')), ['model!', 'model!', 'assistant: From the strong one.']);
  assert.equal(store.session(session.id)!.model, 'test-model');
  assert.deepEqual((await models.choices()).map((choice) => choice.name), ['Strong/test-model', 'Third/test-model'], 'the used-up account is left alone');

  third.script.length = 0;
  third.script.push({ text: 'Taking over.' });
  strong.script.push({ calls: [{ name: 'switch_model', input: { to: 'Third/test-model', note: 'Finish the list' } }] });
  agent.send(session.id, 'Use something else');
  await agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: Taking over.');
  assert.match(JSON.stringify(third.requests[0].messages), /Finish the list/);
  const fixed = store.createSession(store.connections()[0]!.id, 'test-model');
  await assert.rejects(agent.handOver(fixed.id, 'Third/test-model', 'x'), /picked this chat’s model themselves/);
  [strong, cheap, third].forEach((model) => model.close());
  await close();
});

test('a delegated task runs on the chosen model with the tools it may have, and only its report comes back', async () => {
  const boss = await fakeModel('anthropic', [{ calls: [{ name: 'delegate', input: { to: 'Helper/test-model', task: 'Say it' } }] }, { text: 'Thanks.' }]);
  const helper = await fakeModel('chat', [{ text: 'On it', calls: [{ name: 'echo', input: { value: 'x' } }] }, { text: 'Said it.' }]);
  const { store, agent, permissions, connect, close } = await kernel({ tools: [{ ...echo(), safe: false }], plugins: [control, delegate] });
  store.setSetting('mode', 'ask');
  const session = store.createSession(connect(boss, 'anthropic', 100_000, 'Boss').id, 'test-model');
  connect(helper, 'chat', 100_000, 'Helper');
  agent.send(session.id, 'Get help');
  const [request] = await asked(permissions);
  assert.deepEqual([request!.source, request!.sessionId, request!.title], ['Helper/test-model', session.id, 'echo'], 'the helper asks through the same queue');
  permissions.answer(request!.id, 'Allow');
  await agent.idle(session.id);
  assert.deepEqual(helper.requests[0].tools.map((tool: any) => tool.function.name), ['echo']);
  assert.deepEqual(texts(store, session.id).slice(-2), ['result Helper/test-model:\nSaid it.', 'assistant: Thanks.']);
  boss.close();
  helper.close();
  await close();
});
