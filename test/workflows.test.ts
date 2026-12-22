import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Alert } from '../src/notify.ts';
import { ALLOW, DENY, type Permissions } from '../src/permissions.ts';
import { fireDue, listRoutines, receiveHook, routines } from '../src/plugins/routines.ts';
import { getWorkflow, listWorkflows, workflows } from '../src/plugins/workflows.ts';
import type { Store } from '../src/store.ts';
import type { Tool } from '../src/types.ts';
import { echo, fakeModel, kernel, openStore, tempDir } from './support.ts';

const call = (name: string, input: Record<string, unknown>) => ({ type: 'tool_call' as const, id: 'c1', name, input });
const context = (sessionId: string) => ({ sessionId, signal: new AbortController().signal });
/** A tool like `echo`, but one that needs permission. */
const act = (log: string[]): Tool => ({ ...echo(log), name: 'act', safe: false });
const broken: Tool = { name: 'broken', description: 'Fails', safe: true, input: { type: 'object' }, run: async () => { throw new Error('The disk is full.'); } };
const alerts = (sent: Alert[]) => ({ alert: (alert: Alert) => { sent.push(alert); return 'sent' as const; } });

/** Puts tool calls in a chat as if a model had made them, each with its result. */
function made(store: Store, sessionId: string, calls: { id: string; name: string; input: Record<string, unknown> }[]): void {
  store.append(sessionId, { role: 'assistant', content: calls.map((item) => ({ type: 'tool_call', ...item })), native: { connectionId: '', content: [] } });
  store.append(sessionId, { role: 'user', content: calls.map(({ id }) => ({ type: 'tool_result', callId: id, text: 'ok', isError: false })) });
}

async function asked(permissions: Permissions) {
  while (!permissions.waiting().length) await once(permissions.events, 'changed');
  return permissions.waiting()[0]!;
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 100 && !check(); tries++) await sleep(50);
  assert.ok(check(), `waited for ${what}`);
}

test('what was done on a picture of a page cannot be saved, since the page may look different next time', async () => {
  const { store, host, close } = await kernel({ tools: [{ ...act([]), name: 'screen_act' }], plugins: [(host) => workflows(host, alerts([]))] });
  const session = store.createSession('', '');
  made(store, session.id, [{ id: 'a', name: 'screen_act', input: { value: 'x' } }]);
  const saved = await host.run(call('workflow_save', { name: 'pay', description: 'Pays', calls: ['a'], params: [] }), context(session.id));
  assert.ok(saved.isError && /cannot run again without you/.test(saved.text), saved.text);
  await close();
});

test('the bot saves a chore from calls it made, and it runs again with new values and no model in between', async () => {
  const ran: string[] = [];
  const save = (calls: string[], params: unknown[] = []) => ({ name: 'workflow_save', input: { name: 'greet', description: 'Greets someone and mails them the report', calls, params } });
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'echo', input: { value: 'Hello Dana' } }, { name: 'act', input: { value: 'Mail Dana the report, signed sk-live-123456 and {{secret:API_KEY}}' } }, { name: 'echo', input: {} }] },
    { calls: [
      save(['call_1_0', 'call_1_2']),
      save(['call_1_0', 'nope']),
      save(['call_1_1'], [{ name: 'key', description: 'The key', value: 'API_KEY' }]),
      save(['call_1_0', 'call_1_1'], [{ name: 'who', description: 'Who it is for', value: 'Dana' }]),
    ] },
    { text: 'Saved.' },
    { calls: [{ name: 'workflow_run', input: { name: 'greet', arguments: { who: 'Okabe' } } }, { name: 'workflow_run', input: { name: 'greet' } }] },
    { text: 'Done.' },
  ]);
  const { store, agent, secrets, connect, close } = await kernel({ tools: [echo(ran), act(ran)], plugins: [(host) => workflows(host, alerts([]))] });
  secrets.save('API_KEY', 'sk-live-123456');
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  const results = () => store.messages(session.id).flatMap(({ message }) => (message.role === 'user' ? message.content : []))
    .flatMap((block) => (block.type === 'tool_result' ? [[block.isError, block.text] as const] : []));

  agent.send(session.id, 'Greet Dana and mail her the report, then save that');
  await agent.idle(session.id);
  const [failedCall, missing, inSecret, saved] = results().slice(3);
  assert.match(failedCall![1], /"call_1_2" \(echo\) did not succeed/);
  assert.match(missing![1], /no call "nope"/);
  assert.match(inSecret![1], /value of key is in none of the calls/, 'a secret’s name is never taken for a value');
  assert.deepEqual([saved![0], saved![1].split('\n')[0]], [false, 'Saved "greet":']);
  const { id: _, createdAt: __, ...workflow } = getWorkflow(store, 'greet')!;
  assert.deepEqual(workflow, {
    name: 'greet', description: 'Greets someone and mails them the report', params: [{ name: 'who', description: 'Who it is for' }],
    steps: [{ tool: 'echo', input: { value: 'Hello {{who}}' } }, { tool: 'act', input: { value: 'Mail {{who}} the report, signed {{secret:API_KEY}} and {{secret:API_KEY}}' } }],
  });
  assert.ok(!JSON.stringify(listWorkflows(store)).includes('sk-live'), 'a secret typed out in a call is saved as its name');

  agent.send(session.id, 'Now the same for Okabe');
  await agent.idle(session.id);
  assert.deepEqual(ran.slice(2), ['Hello Okabe', 'Mail Okabe the report, signed sk-live-123456 and sk-live-123456']);
  const [done, refused] = results().slice(7);
  assert.deepEqual(done, [false, 'Step 1 of 2, echo:\necho: Hello Okabe\n\nStep 2 of 2, act:\necho: Mail Okabe the report, signed {{secret:API_KEY}} and {{secret:API_KEY}}']);
  assert.deepEqual(refused, [true, '"greet" takes who. Missing: who.']);
  assert.equal(model.requests.length, 5, 'both steps ran inside one call');
  model.close();
  await close();
});

test('in Ask before you go each step asks for itself, and a no stops the run', async () => {
  const ran: string[] = [];
  const { store, host, permissions, close } = await kernel({ tools: [echo(ran), act(ran)], plugins: [(host) => workflows(host, alerts([]))] });
  const session = store.createSession('none', 'm');
  made(store, session.id, [{ id: 'a', name: 'act', input: { value: 'pay Dana' } }, { id: 'b', name: 'echo', input: { value: 'paid Dana' } }]);
  await host.run(call('workflow_save', { name: 'pay', description: 'Pays someone', calls: ['a', 'b'], params: [{ name: 'who', description: 'Who', value: 'Dana' }] }), context(session.id));
  permissions.setMode(session.id, 'ask');

  const running = host.run(call('workflow_run', { name: 'pay', arguments: { who: 'Mayuri' } }), context(session.id));
  const card = await asked(permissions);
  assert.deepEqual([card.source, card.title, card.detail, ran], ['Workflow', 'act', 'pay Mayuri', []]);
  permissions.answer(card.id, ALLOW);
  assert.equal((await running).isError, false);
  assert.deepEqual(ran, ['pay Mayuri', 'paid Mayuri']);

  const denied = host.run(call('workflow_run', { name: 'pay', arguments: { who: 'Ruka' } }), context(session.id));
  permissions.answer((await asked(permissions)).id, DENY);
  const result = await denied;
  assert.ok(result.isError);
  assert.match(result.text, /^Step 1 of 2, act, failed:\nThe user said no.*\n\nIt stopped there, so the steps after it did not run\.$/s);
  assert.deepEqual(ran, ['pay Mayuri', 'paid Mayuri'], 'the step after a no does not run');
  await close();
});

test('a failing step stops the run, and only Vantage’s own tools can be steps', async () => {
  const ran: string[] = [];
  const { store, host, close } = await kernel({ tools: [echo(ran), broken], plugins: [(host) => workflows(host, alerts([]))] });
  const session = store.createSession('none', 'm');
  made(store, session.id, [
    { id: 'a', name: 'mcp__vantage__echo', input: { value: 'one' } }, { id: 'b', name: 'broken', input: {} }, { id: 'c', name: 'echo', input: { value: 'three' } },
    { id: 'd', name: 'Bash', input: { command: 'ls' } }, { id: 'e', name: 'workflow_list', input: {} },
  ]);
  const save = (calls: string[]) => host.run(call('workflow_save', { name: 'chain', description: 'Three steps', calls }), context(session.id));
  assert.match((await save(['a', 'd'])).text, /used Bash, which a workflow cannot run/);
  assert.match((await save(['e'])).text, /used workflow_list, which a workflow cannot run/);
  assert.equal((await save(['a', 'b', 'c'])).isError, false, 'an agent’s call of one of Vantage’s tools counts');

  const result = await host.run(call('workflow_run', { name: 'chain' }), context(session.id));
  assert.ok(result.isError);
  assert.equal(result.text, 'Step 1 of 3, echo:\necho: one\n\nStep 2 of 3, broken, failed:\nThe disk is full.\n\nIt stopped there, so the steps after it did not run.');
  assert.deepEqual(ran, ['one']);
  assert.match((await host.run(call('workflow_list', {}), context(session.id))).text, /^chain: Three steps\nArguments: none\nSteps: echo, broken, echo$/);
  await close();
});

test('a routine runs a workflow without any model request, and a failed run wakes the chat and alerts the user', async () => {
  const ran: string[] = [];
  const sent: Alert[] = [];
  const model = await fakeModel('anthropic', [{ text: 'I took over.' }]);
  const dir = tempDir();
  const plugins = [routines, (host: Parameters<typeof workflows>[0]) => workflows(host, alerts(sent))];
  let { store, host, agent, connect, close } = await kernel({ store: openStore(dir), tools: [echo(ran), broken], plugins });
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model');
  made(store, session.id, [{ id: 'a', name: 'echo', input: { value: 'backup of Monday' } }, { id: 'b', name: 'broken', input: {} }]);
  const run = (name: string, input: Record<string, unknown>) => host.run(call(name, input), context(session.id));
  await run('workflow_save', { name: 'backup', description: 'Backs up one day', calls: ['a'], params: [{ name: 'day', description: 'Which day', value: 'Monday' }] });
  await run('workflow_save', { name: 'doomed', description: 'Backs up, then breaks', calls: ['a', 'b'] });

  const every = { type: 'time', every_minutes: 10 };
  assert.match((await run('routine_create', { workflow: 'nope', trigger: every })).text, /no workflow named "nope"/);
  assert.match((await run('routine_create', { prompt: 'x', workflow: 'backup', trigger: every })).text, /either a prompt or a workflow/);
  assert.match((await run('routine_create', { workflow: 'backup', trigger: every })).text, /Missing: day/);
  assert.match((await run('routine_create', { workflow: 'backup', arguments: { day: 'Tuesday' }, trigger: every })).text, /Runs the workflow "backup" with \{"day":"Tuesday"\}/);
  assert.deepEqual(fireDue(store, Date.now() + 11 * 60_000), [], 'the chat is not woken');
  await until(() => ran.length === 1, 'the routine to run');
  await sleep(200);
  assert.deepEqual(ran, ['backup of Tuesday']);
  assert.deepEqual([model.requests.length, store.inbox(session.id), sent], [0, [], []]);
  assert.deepEqual(listRoutines(store)[0]!.runs.map((item) => item.why), ['On time']);

  await run('routine_create', { workflow: 'doomed', trigger: { type: 'webhook' } });
  assert.equal(receiveHook(store, 2, { key: store.secret('hook:2')!, body: Buffer.from('{}') }), undefined, 'the server does not wake the chat');
  await until(() => model.requests.length === 1, 'the chat to wake');
  await agent.idle(session.id);
  assert.deepEqual(ran, ['backup of Tuesday', 'backup of Monday']);
  const told = JSON.stringify(model.requests[0].messages);
  assert.match(told, /\[Routine 2, its workflow failed\] The workflow \\"doomed\\" stopped before it was done\. What it is for: Backs up, then breaks/);
  assert.match(told, /Step 2 of 2, broken, failed:\\nThe disk is full/);
  assert.deepEqual(sent.map((alert) => [alert.kind, alert.sessionId]), [['error', session.id]]);
  assert.match(sent[0]!.text, /The disk is full/);
  await close();

  // A run that a restart cut off is handed to the chat, never run again.
  const reopened = openStore(dir);
  reopened.db.prepare('INSERT INTO workflow_queue (session_id, routine_id, workflow, arguments, started) VALUES (?, 1, ?, ?, 1)').run(session.id, 'backup', '{"day":"Friday"}');
  ({ agent, close } = await kernel({ store: reopened, tools: [echo(ran), broken], plugins }));
  await until(() => model.requests.length === 2, 'the chat to hear of it');
  await agent.idle(session.id);
  assert.match(JSON.stringify(model.requests[1].messages), /Vantage restarted while it ran/);
  assert.equal(ran.length, 2);
  model.close();
  await close();
});
