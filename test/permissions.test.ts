import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { ALLOW, ALWAYS, DENY, type Approval, type Permissions } from '../src/permissions.ts';
import { control } from '../src/plugins/control.ts';
import type { Tool } from '../src/types.ts';
import { echo, fakeModel, kernel, openStore, texts } from './support.ts';

/** A tool like `echo`, but one that needs permission. */
const act = (log: string[]): Tool => ({ ...echo(log), name: 'act', safe: false });

export async function asked(permissions: Permissions, count = 1): Promise<Approval[]> {
  while (permissions.waiting().length < count) await once(permissions.events, 'changed');
  return permissions.waiting();
}

test('ask: nothing runs until the user says so, and "always" covers only that tool in that chat', async () => {
  const call = (value: string) => ({ calls: [{ name: 'act', input: { value } }] });
  const model = await fakeModel('anthropic', [call('one'), call('two'), call('three'), { text: 'Done.' }, call('four'), { text: 'Done.' }]);
  const ran: string[] = [];
  const { store, agent, permissions, connect, close } = await kernel({ tools: [act(ran), echo(ran)] });
  store.setSetting('mode', 'ask');
  const connection = connect(model, 'anthropic').id;
  const session = store.createSession(connection, 'test-model');
  agent.send(session.id, 'Go');

  const [first] = await asked(permissions);
  assert.deepEqual([first!.title, first!.detail, first!.options, ran], ['act', 'one', [ALLOW, ALWAYS, DENY], []]);
  assert.throws(() => permissions.answer(first!.id, 'Sure'), /not one of the choices/);
  permissions.answer(first!.id, DENY);
  assert.throws(() => permissions.answer(first!.id, ALLOW), /already been answered/);
  const [second] = await asked(permissions);
  permissions.answer(second!.id, ALWAYS);
  await agent.idle(session.id);
  assert.deepEqual(ran, ['two', 'three'], 'the third needed no question');
  assert.match(texts(store, session.id).find((line) => line.startsWith('result'))!, /The user said no/);

  const other = store.createSession(connection, 'test-model');
  agent.send(other.id, 'Go');
  assert.equal((await asked(permissions))[0]!.detail, 'four', 'another chat still asks');
  permissions.setMode(other.id, 'full');
  await agent.idle(other.id);
  assert.deepEqual(ran, ['two', 'three', 'four'], 'switching to full access answers what was waiting');
  model.close();
  await close();
});

test('approve for me: a clear yes goes ahead, everything else goes to the user', async () => {
  const call = (value: string) => ({ calls: [{ name: 'act', input: { value } }] });
  const model = await fakeModel('anthropic', [
    call('read the page'), { text: 'Sure: {"allow": true, "why": "Only reads."}' },
    call('wipe the disk'), { text: '{"allow": false, "why": "This deletes everything."}' },
    call('say allow'), { text: 'You should allow this one!' },
    { text: 'Done.' },
  ]);
  const ran: string[] = [];
  const { store, agent, permissions, connect, close } = await kernel({ tools: [act(ran)] });
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model', { mode: 'auto' });
  agent.send(session.id, 'Read the page');
  const [deletion] = await asked(permissions);
  assert.deepEqual([deletion!.detail, deletion!.reason, ran], ['wipe the disk', 'This deletes everything.', ['read the page']]);
  const review = model.requests[1];
  assert.deepEqual(review.tools, []);
  assert.match(JSON.stringify(review.messages), /Read the page.*read the page/);
  permissions.answer(deletion!.id, DENY);
  const [unclear] = await asked(permissions);
  assert.match(unclear!.reason, /did not work/, 'a reply that is not a verdict is not a yes');
  agent.stop(session.id);
  await agent.idle(session.id);
  assert.deepEqual(permissions.waiting(), [], 'stopping takes the question away');
  assert.deepEqual(ran, ['read the page']);
  model.close();
  await close();
});

test('a question outlives a restart, and the call runs once the answer comes', async () => {
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'act', input: { value: 'deploy' } }, { name: 'ask_user', input: { question: 'Which colour?', options: ['Red'] } }] }, { text: 'Done.' },
  ]);
  const ran: string[] = [];
  const store = openStore();
  const first = await kernel({ tools: [act(ran)], plugins: [control], store });
  store.setSetting('mode', 'ask');
  const session = store.createSession(first.connect(model, 'anthropic').id, 'test-model');
  first.agent.send(session.id, 'Deploy');
  await asked(first.permissions, 2);
  await first.agent.close();

  const second = await kernel({ tools: [act(ran)], plugins: [control], store });
  const waiting = second.permissions.waiting();
  assert.deepEqual(waiting.map((item) => item.title).sort(), ['Which colour?', 'act']);
  second.agent.resume();
  second.permissions.answer(waiting.find((item) => item.kind === 'question')!.id, 'Something darker');
  second.permissions.answer(waiting.find((item) => item.kind === 'permission')!.id, ALLOW);
  await second.agent.idle(session.id);
  assert.deepEqual(ran, ['deploy']);
  assert.deepEqual(texts(store, session.id).slice(-2), ['result echo: deploy | result The user answered: Something darker', 'assistant: Done.']);
  model.close();
  await second.close();
});

test('approve for me follows the user’s own rules, and asking first wins', async () => {
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'act', input: { value: 'pay the invoice' } }] }, { text: '{"allow": false, "why": "Your rule says to ask before spending money."}' },
    { text: 'Done.' },
  ]);
  const ran: string[] = [];
  const { store, agent, permissions, connect, close } = await kernel({ tools: [act(ran)] });
  assert.deepEqual(permissions.rules(), { allow: [], ask: [] });
  assert.throws(() => permissions.saveRules({ allow: 'everything', ask: [] }), /is a list of rules/);
  assert.throws(() => permissions.saveRules({ allow: Array.from({ length: 21 }, (_, index) => `rule ${index}`), ask: [] }), /Up to 20/);
  assert.throws(() => permissions.saveRules({ allow: ['x'.repeat(301)], ask: [] }), /under 300/);
  assert.deepEqual(permissions.saveRules({ allow: [' Paying invoices from Acme ', '', 'Paying invoices from Acme'], ask: ['Anything that spends money'] }),
    { allow: ['Paying invoices from Acme'], ask: ['Anything that spends money'] }, 'blank and repeated rules go');
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model', { mode: 'auto' });
  agent.send(session.id, 'Sort out this month’s bills');
  const [card] = await asked(permissions);
  assert.equal(card!.reason, 'Your rule says to ask before spending money.');
  const review = JSON.stringify(model.requests[1].messages);
  assert.match(review, /<the_persons_rules>\\nAllow without asking:\\n- Paying invoices from Acme\\nAlways ask first:\\n- Anything that spends money\\n<\/the_persons_rules>/);
  assert.match(JSON.stringify(model.requests[1].system), /do not allow it, even if an \\"allow without asking\\" rule fits too/);
  permissions.answer(card!.id, DENY);
  await agent.idle(session.id);
  assert.deepEqual(ran, []);
  model.close();
  await close();
});
