import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Agent } from '../src/agent.ts';
import type { AgentEvent, Message, Protocol } from '../src/types.ts';
import { echo, fakeModel, kernel, openStore } from './support.ts';

const PROTOCOLS: Protocol[] = ['anthropic', 'responses', 'chat'];

/** The conversation part of a request, whatever the format calls it. */
const conversation = (body: any): any[] => body.messages ?? body.input;
const plain = (messages: { message: Message }[]) => messages.map(({ message }) =>
  message.role === 'notice' ? `${message.kind}!` : message.content.filter((block) => block.type !== 'context').map((block) =>
    block.type === 'text' ? `${message.role}: ${block.text}` : block.type === 'tool_call' ? `call ${block.name}` : `result ${block.text}`).join(' | '));

for (const protocol of PROTOCOLS) {
  test(`${protocol}: runs tools until the model is done, and only ever appends to the history`, async () => {
    const model = await fakeModel(protocol, [
      { thinking: 'hmm', calls: [{ name: 'echo', input: { value: 'one' } }, { name: 'echo', input: { value: 'two' } }] },
      { thinking: 'ok', text: 'All done.' },
      { text: 'Still here.' },
    ]);
    const ran: string[] = [];
    const { store, agent, connect, close } = await kernel({ tools: [echo(ran)] });
    const session = store.createSession(connect(model, protocol).id, 'test-model');

    agent.send(session.id, 'Go');
    await agent.idle(session.id);
    assert.deepEqual(plain(store.messages(session.id)), ['user: Go', 'call echo | call echo', 'result echo: one | result echo: two', 'assistant: All done.']);
    assert.deepEqual(ran, ['one', 'two']);

    agent.send(session.id, 'And now?');
    await agent.idle(session.id);
    assert.equal(model.requests.length, 3);
    for (let turn = 1; turn < model.requests.length; turn++) {
      const before = conversation(model.requests[turn - 1]);
      // Cache markers move to the newest message, and they are not part of the history.
      assert.deepEqual(conversation(model.requests[turn]).slice(0, before.length), before, `request ${turn + 1} changed earlier messages`);
      assert.deepEqual(model.requests[turn].tools, model.requests[turn - 1].tools);
      assert.deepEqual(model.requests[turn].system, model.requests[turn - 1].system);
    }
    const replayed = JSON.stringify(conversation(model.requests[2]));
    assert.ok(replayed.includes('signed-1'), 'the provider’s signed reasoning goes back unchanged');
    model.close();
    await close();
  });

  test(`${protocol}: a chat can move to another provider without sending it foreign content`, async () => {
    const first = await fakeModel(protocol, [{ thinking: 'secret', calls: [{ name: 'echo', input: { value: 'x' } }] }, { text: 'First.' }]);
    const other = PROTOCOLS[(PROTOCOLS.indexOf(protocol) + 1) % 3]!;
    const second = await fakeModel(other, [{ text: 'Second.' }]);
    const { store, agent, connect, close } = await kernel({ tools: [echo()] });
    const session = store.createSession(connect(first, protocol).id, 'test-model');
    agent.send(session.id, 'Hello');
    await agent.idle(session.id);
    store.updateSession(session.id, { connectionId: connect(second, other).id });
    agent.send(session.id, 'Continue');
    await agent.idle(session.id);
    assert.equal(plain(store.messages(session.id)).at(-1), 'assistant: Second.');
    const sent = JSON.stringify(second.requests[0]);
    assert.ok(sent.includes('echo: x') && sent.includes('First.'), 'the conversation came along');
    assert.ok(!sent.includes('signed-1'), 'the other account’s reasoning did not');
    first.close();
    second.close();
    await close();
  });

  test(`${protocol}: retries a broken stream, shows a refusal, and reports a cut-off reply`, async () => {
    const model = await fakeModel(protocol, [
      { status: 503 }, { text: 'half a rep', cutShort: true }, { text: 'Whole reply.' },
      { text: 'no', stop: 'refusal' },
      { text: 'Very long', stop: 'length' },
    ]);
    const { store, agent, connect, close } = await kernel();
    const session = store.createSession(connect(model, protocol).id, 'test-model');
    const events: AgentEvent[] = [];
    agent.events.on('session', (_, event) => events.push(event));
    for (const text of ['One', 'Two', 'Three']) {
      agent.send(session.id, text);
      await agent.idle(session.id);
    }
    assert.deepEqual(plain(store.messages(session.id)), [
      'user: One', 'assistant: Whole reply.', 'user: Two', 'refusal!', 'user: Three', 'assistant: Very long', 'limit!',
    ]);
    assert.equal(events.filter((event) => event.type === 'reset').length, 2);
    model.close();
    await close();
  });
}

test('a request that cannot succeed is shown once, and can be tried again', async () => {
  const model = await fakeModel('anthropic', [{ status: 401 }, { text: 'Better.' }]);
  const { store, agent, connect, close } = await kernel();
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  agent.send(session.id, 'Hi');
  await agent.idle(session.id);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(plain(store.messages(session.id)), ['user: Hi', 'error!']);
  agent.wake(session.id);
  await agent.idle(session.id);
  assert.equal(plain(store.messages(session.id)).at(-1), 'assistant: Better.');
  model.close();
  await close();
});

test('bad tool calls come back to the model as errors instead of running', async () => {
  const model = await fakeModel('chat', [
    { calls: [{ name: 'echo', rawInput: '{"value": "cut o' }, { name: 'echo', input: { value: 7 } }, { name: 'echo', input: { value: 'a', extra: 1 } }, { name: 'nope' }] },
    { calls: [{ name: 'echo', input: { value: 'late' } }], stop: 'length' },
    { text: 'Sorry.' },
  ]);
  const ran: string[] = [];
  const { store, agent, connect, close } = await kernel({ tools: [echo(ran)] });
  const session = store.createSession(connect(model, 'chat').id, 'test-model');
  agent.send(session.id, 'Go');
  await agent.idle(session.id);
  const results = store.messages(session.id).flatMap(({ message }) => (message.role === 'user' ? message.content.filter((block) => block.type === 'tool_result') : []));
  assert.equal(results.length, 5);
  assert.ok(results.every((result) => result.isError));
  assert.deepEqual(ran, []);
  assert.equal(plain(store.messages(session.id)).at(-1), 'assistant: Sorry.');
  model.close();
  await close();
});

test('a message sent during a run joins after the tool results', async () => {
  const model = await fakeModel('anthropic', [{ calls: [{ name: 'slow' }] }, { text: 'Got both.' }]);
  let finish = () => {};
  const started = Promise.withResolvers<void>();
  const slow = { name: 'slow', description: '', input: { type: 'object' }, run: () => new Promise<string>((resolve) => { finish = () => resolve('slow result'); started.resolve(); }) };
  const { store, agent, connect, close } = await kernel({ tools: [slow] });
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  agent.send(session.id, 'Start');
  await started.promise;
  agent.send(session.id, 'Also this');
  finish();
  await agent.idle(session.id);
  assert.deepEqual(plain(store.messages(session.id)), ['user: Start', 'call slow', 'result slow result', 'user: Also this', 'assistant: Got both.']);
  model.close();
  await close();
});

test('stopping keeps what was said and leaves the chat usable', async () => {
  const model = await fakeModel('responses', [{ text: 'I was saying', hang: true }, { text: 'Yes?' }]);
  const { store, agent, connect, close } = await kernel();
  const session = store.createSession(connect(model, 'responses').id, 'test-model');
  agent.send(session.id, 'Talk');
  while (!agent.partial(session.id)?.text) await once(agent.events, 'session');
  agent.stop(session.id);
  await agent.idle(session.id);
  assert.deepEqual(plain(store.messages(session.id)), ['user: Talk', 'assistant: I was saying', 'stopped!']);
  agent.send(session.id, 'Hello?');
  await agent.idle(session.id);
  assert.equal(plain(store.messages(session.id)).at(-1), 'assistant: Yes?');
  model.close();
  await close();
});

test('a run cut off by a shutdown continues after the next boot', async () => {
  const model = await fakeModel('anthropic', [{ calls: [{ name: 'hang' }] }, { text: 'Recovered.' }]);
  const store = openStore();
  const started = Promise.withResolvers<void>();
  const hang = { name: 'hang', description: '', input: { type: 'object' }, run: (_: unknown, { signal }: { signal: AbortSignal }) => new Promise<string>((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('stopped'))); started.resolve(); }) };
  const first = await kernel({ tools: [hang], store });
  const session = store.createSession(first.connect(model, 'anthropic').id, 'test-model');
  first.agent.send(session.id, 'Work');
  await started.promise;
  await first.agent.close();
  assert.equal(store.session(session.id)!.running, true);
  assert.deepEqual(plain(store.messages(session.id)), ['user: Work', 'call hang'], 'the open call is left for the next boot');

  const second = await kernel({ tools: [hang], store });
  second.agent.resume();
  await second.agent.idle(session.id);
  const after = plain(store.messages(session.id));
  assert.match(after[2]!, /^result Interrupted by a restart/);
  assert.equal(after[3], 'assistant: Recovered.');
  assert.equal(store.session(session.id)!.running, false);
  model.close();
  await second.close();
});

test('a task that keeps dying is not restarted forever', async () => {
  const { store, models, host, agent, close } = await kernel();
  const session = store.createSession('gone', 'test-model');
  store.append(session.id, { role: 'user', content: [{ type: 'text', text: 'Boom' }] });
  store.setRunning(session.id, true);
  for (let boot = 0; boot < 3; boot++) store.countResume(session.id);
  new Agent(store, models, host).resume();
  assert.equal(agent.isRunning(session.id), false);
  assert.equal(store.session(session.id)!.running, false);
  assert.deepEqual(plain(store.messages(session.id)), ['user: Boom', 'error!']);
  await close();
});

test('a full chat is summarised once, keeps its transcript, and carries on', async () => {
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'echo', input: { value: 'big' } }], tokens: 5000 },
    { text: 'SUMMARY: the user wants X' },
    { text: 'Continuing with X.', tokens: 50 },
    { text: 'Yes.', tokens: 60 },
  ]);
  const { store, agent, connect, close } = await kernel({ tools: [echo()] });
  const session = store.createSession(connect(model, 'anthropic', 4000).id, 'test-model');
  agent.send(session.id, 'Do X');
  await agent.idle(session.id);
  const fresh = JSON.stringify(model.requests[2].messages);
  assert.equal(model.requests[2].messages.length, 1);
  assert.ok(fresh.includes('SUMMARY: the user wants X') && !fresh.includes('echo: big'));
  assert.deepEqual(plain(store.messages(session.id)).slice(0, 3), ['user: Do X', 'call echo', 'result echo: big']);
  agent.send(session.id, 'Good?');
  await agent.idle(session.id);
  assert.equal(model.requests.length, 4);
  model.close();
  await close();
});

test('deleting a chat during a run ends the run quietly', async () => {
  const model = await fakeModel('chat', [{ text: 'Hm', hang: true }]);
  const { store, agent, connect, close } = await kernel();
  const session = store.createSession(connect(model, 'chat').id, 'test-model');
  agent.send(session.id, 'Talk');
  while (!agent.partial(session.id)?.text) await once(agent.events, 'session');
  agent.stop(session.id);
  store.deleteSession(session.id);
  await agent.idle(session.id);
  assert.equal(store.messages(session.id).length, 0);
  model.close();
  await close();
});
