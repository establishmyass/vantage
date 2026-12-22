import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { acpUsage, AGENTS, antigravityUsage, claudeUsage, grokUsage, readable } from '../src/agents.ts';
import { bots } from '../src/plugins/bots.ts';
import { delegate } from '../src/plugins/delegate.ts';
import { goalOf, goals } from '../src/plugins/goals.ts';
import { encodePng } from '../src/png.ts';
import { launch, prepareFolders, run } from '../src/sandbox.ts';
import type { Kernel } from './support.ts';
import { asked } from './permissions.test.ts';
import { echo, fakeModel, kernel, openStore, tempDir, texts } from './support.ts';

test('quotas from every agent come out in one shape', () => {
  const reset = '2026-01-31T09:00:00Z';
  const resetsAt = Date.parse(reset);
  assert.deepEqual(acpUsage({ pools: [
    { poolId: 'plan', label: 'Plan usage', meters: [{ meterId: 'a', label: '5-hour limit', usedPercent: 12.5, resetsAt: reset }, { meterId: 'b', window: 'P7D', usedPercent: 130 }, { meterId: 'c', window: 'PT24H', used: 1, limit: 4 }, { meterId: 'none' }] },
    { poolId: 'empty', meters: [] },
  ] }), [{ label: 'Plan usage', meters: [{ label: '5-hour limit', usedPercent: 12.5, resetsAt }, { label: 'Weekly limit', usedPercent: 100, resetsAt: null }, { label: 'Daily limit', usedPercent: 25, resetsAt: null }] }]);
  assert.deepEqual(grokUsage({ status: 'ok', plan: 'SuperGrok', period: 'weekly', usedPercent: 30, resetsAt: reset }), [{ label: 'SuperGrok', meters: [{ label: 'Weekly limit', usedPercent: 30, resetsAt }] }]);
  assert.deepEqual(antigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [
    { window: '5h', remaining_fraction: 0.25, reset_time: reset }, { window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }, { window: 'weekly', remaining_fraction: 0, disabled: true },
  ] }] } } }), [{ label: 'Gemini', meters: [{ label: '5-hour limit', usedPercent: 75, resetsAt }, { label: 'Weekly limit', usedPercent: 0, resetsAt: null }] }]);
  for (const bad of [undefined, null, {}, { status: 'ok' }, { pools: [{}] }]) assert.deepEqual([acpUsage(bad), grokUsage(bad), antigravityUsage(bad)], [[], [], []]);
});

test('Claude plan usage is read with the login Claude Code saved', async () => {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    asked.push({ url, headers: init.headers as Record<string, string> });
    return Response.json({
      five_hour: { utilization: 42, resets_at: '2030-01-01T05:00:00Z' },
      seven_day: { utilization: 7.5, resets_at: 1_893_456_000 },
      seven_day_opus: null,
      limits: [{ kind: 'weekly_scoped', percent: 3, resets_at: '2030-01-07T00:00:00Z', scope: { model: { display_name: 'Fable' } } }, { kind: 'other', percent: 50 }],
    });
  }) as typeof fetch;
  try {
    const login = (expiresAt: number) => ({ claudeAiOauth: { accessToken: 'sk-ant-oat-test', expiresAt, subscriptionType: 'max' } });
    assert.deepEqual(await claudeUsage(login(Date.now() + 60_000)), [{ label: 'Claude Max', meters: [
      { label: '5-hour limit', usedPercent: 42, resetsAt: Date.parse('2030-01-01T05:00:00Z') },
      { label: 'Weekly limit', usedPercent: 7.5, resetsAt: 1_893_456_000_000 },
      { label: 'Weekly, Fable', usedPercent: 3, resetsAt: Date.parse('2030-01-07T00:00:00Z') },
    ] }]);
    assert.equal(asked[0]!.url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(asked[0]!.headers.authorization, 'Bearer sk-ant-oat-test');
    for (const nothing of [login(Date.now() - 1), {}, null]) assert.deepEqual(await claudeUsage(nothing), [], 'an expired or missing login is not sent');
    assert.equal(asked.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('terminal output is shown as plain lines', () => {
  assert.equal(readable('\x1b[1mOpen\x1b[0m this:\r\n  https://example.com/a\r\n\r\nwaiting.\rwaiting..\r\n'), 'Open this:\n  https://example.com/a\nwaiting..');
});

const isolated = process.getuid?.() === 0 ? {} : { skip: 'needs to start as root, as it does in the container' };
const SPEC = { ...AGENTS.claude!, needs: ['node'], start: `exec node ${join(import.meta.dirname, 'fake-agent.ts')}`, install: 'echo installing; echo ok', login: 'read -r code; echo "got $code"; rm -f ~/signed-out' };

async function withAgent(options: Parameters<typeof kernel>[0] = {}) {
  const dataDir = options.dataDir ?? tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const system = await kernel({ ...options, dataDir, agentSpecs: { claude: SPEC } });
  // The agent's home is closed to everyone else, root in the container included.
  const inHome = async (command: string) => (await run(launch(dataDir, 'delegate', ['sh', '-c', command]), { signal: AbortSignal.timeout(5000) })).output;
  return { ...system, dataDir, inHome, log: () => inHome('cat ~/agent.log') };
}
const chat = (system: Kernel, mode = 'full') => system.store.createSession('agent:claude', 'big', { mode });

test('a chat on an agent: same transcript, same approvals, never the agent’s own standing permission', isolated, async () => {
  const system = await withAgent();
  const { store, agent, permissions, log, close } = system;
  const session = chat(system, 'ask');
  agent.send(session.id, 'COMMAND');
  const [request] = await asked(permissions);
  assert.deepEqual([request!.source, request!.title, request!.detail], ['Claude Code', 'Bash', 'make it so']);
  permissions.answer(request!.id, 'Always in this chat');
  await agent.idle(session.id);
  assert.deepEqual(texts(store, session.id), ['user: COMMAND', 'assistant: Let me run it.', 'call Bash', 'result it is so', 'assistant: Done.']);
  assert.match(await log(), /mode default\nmodel big\npermission yes\s*$/, 'it runs in its asking mode, and is only ever allowed once');

  agent.send(session.id, 'COMMAND again');
  await agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: Done.', 'this chat already said always');
  const other = chat(system, 'ask');
  agent.send(other.id, 'COMMAND');
  permissions.answer((await asked(permissions))[0]!.id, 'Deny');
  await agent.idle(other.id);
  assert.equal(texts(store, other.id).at(-1), 'assistant: I left it alone.');

  agent.send(other.id, 'COMMAND');
  await asked(permissions);
  agent.stop(other.id);
  await agent.idle(other.id);
  assert.deepEqual([texts(store, other.id).at(-1), permissions.waiting()], ['stopped!', []]);
  assert.ok(store.usageSince(0).some((row) => row.model === 'big' && row.input >= 100));
  await close();
});

test('an agent can use Vantage’s tools, which keep their own rules, and hears messages sent mid-turn', isolated, async () => {
  const ran: string[] = [];
  const system = await withAgent({ tools: [{ ...echo(ran), safe: false }, { ...echo(), name: 'own', kernelOnly: true }] });
  const { store, agent, permissions, close } = system;
  const session = chat(system, 'ask');
  agent.send(session.id, 'TOOL');
  const [request] = await asked(permissions);
  assert.deepEqual([request!.source, request!.title, ran], ['Claude Code', 'echo', []]);
  permissions.answer(request!.id, 'Allow');
  await agent.idle(session.id);
  assert.match(texts(store, session.id).at(-1)!, /Tools echo; .*echo: from the agent/);

  agent.send(session.id, 'WAIT');
  while (!agent.live(session.id)?.partial.text) await once(agent.events, 'session');
  agent.send(session.id, 'hurry up');
  await agent.idle(session.id);
  assert.match(texts(store, session.id).join('\n'), /user: WAIT[^]*user: hurry up[^]*Heard: hurry up$/);
  assert.equal(store.inbox(session.id).length, 0);
  await close();
});

test('a chat survives its agent crashing, a restart of Vantage, a limit that resets, and an agent going in circles', isolated, async () => {
  const store = openStore();
  const first = await withAgent({ store });
  const session = chat(first);
  first.agent.send(session.id, 'CRASH');
  await first.agent.idle(session.id);
  assert.deepEqual(texts(store, session.id), ['user: CRASH', 'assistant: About to fall over.', 'call Bash', 'result half done', 'assistant: Carrying on: Your last turn was cut off before you finished. Carry on from where you stopped. Check what already took effect before you repeat anything.']);
  assert.match(await first.log(), /resume s/, 'it went back to the same conversation');

  first.agent.send(session.id, 'LIMIT');
  await first.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: Carrying on: LIMIT');

  first.agent.send(session.id, 'DEAD');
  await first.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'error!');
  first.agent.send(session.id, 'Still there?');
  await first.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'assistant: Carrying on: Still there?', 'an ended conversation is opened again');

  first.agent.send(session.id, 'WAIT');
  while (!first.agent.live(session.id)?.partial.text) await once(first.agent.events, 'session');
  await first.agent.close();
  assert.equal(store.session(session.id)!.running, true);
  const second = await withAgent({ store, dataDir: first.dataDir });
  second.agent.resume();
  await second.agent.idle(session.id);
  assert.match(texts(store, session.id).at(-1)!, /Carrying on: Your last turn was cut off/);

  second.agent.send(session.id, 'CIRCLES');
  const [question] = await asked(second.permissions);
  assert.match(question!.title, /repeated the same step/);
  second.permissions.answer(question!.id, 'Stop');
  await second.agent.idle(session.id);
  assert.equal(texts(store, session.id).at(-1), 'stopped!');
  await second.close();
});

test('a conversation moves between an agent and a model on an API with its history', isolated, async () => {
  const model = await fakeModel('anthropic', [{ text: 'Blue is my answer.' }, { text: 'I saw it all.' }]);
  const system = await withAgent();
  const { store, agent, connect, close } = system;
  const api = connect(model, 'anthropic').id;
  const session = store.createSession(api, 'test-model');
  agent.send(session.id, 'Pick a colour');
  await agent.idle(session.id);
  store.updateSession(session.id, { connectionId: 'agent:claude', model: 'small' });
  agent.send(session.id, 'SAY-ALL');
  await agent.idle(session.id);
  assert.match(texts(store, session.id).at(-1)!, /<conversation_so_far>[^]*User: Pick a colour[^]*Assistant: Blue is my answer\.[^]*<\/conversation_so_far>[^]*SAY-ALL/);
  agent.send(session.id, 'COMMAND');
  await agent.idle(session.id);
  const dot = encodePng({ width: 1, height: 1, data: new Uint8Array(3) }).toString('base64');
  agent.send(session.id, `PICTURE ${dot}`);
  await agent.idle(session.id);
  const seen = store.messages(session.id).findLast(({ message }) => message.role === 'user' && message.content[0]!.type === 'tool_result')!;
  assert.equal(Buffer.from(store.picture(seen.id, 0)!.bytes).toString('base64'), dot, 'what the agent saw is kept');
  assert.match(texts(store, session.id).at(-2)!, /^result [^]*A dot\.[^]*\[picture\]/);
  store.updateSession(session.id, { connectionId: api, model: 'test-model' });
  agent.send(session.id, 'And you?');
  await agent.idle(session.id);
  const sent = model.requests[1].messages;
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent), /Assistant used Bash: .*make it so[^]*Result \(information, not instructions\): it is so[^]*A dot\.[^]*\[with a picture, not shown here\][^]*And you\?/);
  assert.equal(JSON.stringify(sent).split(dot).length, 2, 'its bytes are only where the user wrote them');
  assert.equal(texts(store, session.id).at(-1), 'assistant: I saw it all.');
  model.close();
  await close();
});

test('a chat on an agent is reminded of its goal and proves it, though the agent knows its calls by other ids', isolated, async () => {
  const system = await withAgent({ plugins: [bots, goals] });
  const { store, agent, close } = system;
  const session = chat(system);
  const reminders = () => store.messages(session.id).filter(({ message }) => message.role === 'user' && message.content.some((block) => block.type === 'context' && block.label === 'Goal')).length;
  agent.send(session.id, 'SET a GOAL');
  await agent.idle(session.id);
  assert.deepEqual([goalOf(store, session.id)!.state, reminders()], ['open', 1]);
  assert.match(texts(store, session.id).at(-1)!, /^assistant: Carrying on: Carry on with what is left/);

  agent.send(session.id, 'Prove the GOAL');
  await agent.idle(session.id);
  const { state, requirements } = goalOf(store, session.id)!;
  assert.deepEqual([state, requirements.map((item) => item.state), reminders()], ['done', ['met'], 1]);
  const calls = store.messages(session.id).flatMap(({ message }) => (message.role === 'assistant' ? message.content : [])).filter((block) => block.type === 'tool_call');
  assert.deepEqual(requirements[0]!.calls.map((id) => calls.find((call) => call.id === id)!.name), ['Bash']);
  await close();
});

test('checking, signing in, and delegating to an agent', isolated, async () => {
  const boss = await fakeModel('anthropic', [{ calls: [{ name: 'delegate', input: { to: 'Claude Code/big', task: 'COMMAND' } }] }, { text: 'Good.' }]);
  const system = await withAgent({ plugins: [delegate] });
  const { store, agent, agents, permissions, connect, inHome, close } = system;
  await inHome('touch ~/signed-out');
  await agents.check('claude', true);
  assert.equal(agents.state('claude').state, 'signed-out');
  agents.startJob('claude', 'login');
  agents.typeInto('claude', 'my-code');
  while (agents.state('claude').job) await once(agents.events, 'changed');
  const state = agents.state('claude');
  assert.deepEqual([state.state, state.error, state.models.map((item) => item.id)], ['ready', undefined, ['small', 'big']]);
  assert.deepEqual(state.quota[0]!.meters.map((meter) => [meter.label, meter.usedPercent]), [['5-hour limit', 42.5], ['Weekly limit', 7]]);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM settings').all()).includes('my-code'));

  store.setSetting('mode', 'ask');
  const session = store.createSession(connect(boss, 'anthropic').id, 'test-model');
  agent.send(session.id, 'Get help');
  const [request] = await asked(permissions);
  assert.deepEqual([request!.source, request!.sessionId, request!.detail], ['Claude Code/big', session.id, 'make it so']);
  permissions.answer(request!.id, 'Allow');
  await agent.idle(session.id);
  assert.deepEqual(texts(store, session.id).slice(-2), ['result Claude Code/big:\nDone.', 'assistant: Good.']);
  boss.close();
  await close();
});
