// A stand-in for a vendor's agent: speaks the Agent Client Protocol over stdio and does what the prompt names.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const home = process.env.HOME!;
const { agent, client } = acp.methods;
const cancels = new Map<string, () => void>();
const steers = new Map<string, (text: string) => void>();
const servers = new Map<string, acp.McpServer[]>();
const note = (line: string) => appendFileSync(`${home}/agent.log`, `${line}\n`);
const config = (model = 'small', mode = 'auto'): acp.SessionConfigOption[] => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'small', name: 'Small' }, { value: 'big', name: 'Big', description: 'For hard work' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'auto', name: 'Auto' }, { value: 'default', name: 'Ask' }] },
];
const chosen = new Map<string, { model: string; mode: string }>();
const ended = new Set<string>();
let calls = 0;

async function play(session: string, text: string, context: acp.AgentContext): Promise<acp.PromptResponse> {
  const send = (update: acp.SessionUpdate) => context.notify(client.session.update, { sessionId: session, update });
  const say = (said: string) => send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } });
  const begin = async (command: string, name = 'Bash') => {
    const toolCallId = `t${process.pid}-${++calls}`;
    await send({ sessionUpdate: 'tool_call', toolCallId, name, title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {} });
    return toolCallId;
  };
  const end = (toolCallId: string, rawOutput: string, status: 'completed' | 'failed' = 'completed') => send({ sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput });
  const vantage = async () => {
    const server = servers.get(session)!.find((item) => 'type' in item && item.type === 'http') as acp.McpServerHttp;
    const mcp = new Client({ name: 'fake', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) } }));
    return mcp;
  };
  const cancelled = new Promise<acp.PromptResponse>((resolve) => cancels.set(session, () => resolve({ stopReason: 'cancelled' })));
  const steered = new Promise<string>((resolve) => steers.set(session, resolve));
  const task = text.trim().split('\n').at(-1)!;

  if (task.includes('DEAD')) ended.add(session);
  if (ended.has(session)) throw new acp.RequestError(-32603, 'Internal error', { details: 'The session has ended.' });
  if (text.includes('<proof_')) await say('{"verdicts": [{"number": 1, "met": true, "why": "It is so."}]}');
  else if (task.includes('SAY-ALL')) await say(`I was told: ${text}`);
  else if (task.includes('COMMAND')) {
    await say('Let me run it.');
    const toolCallId = await begin('make it so');
    const rawInput = { command: 'make it so' };
    const { outcome } = await context.request(client.session.requestPermission, {
      sessionId: session, toolCall: { toolCallId, name: 'Bash', title: 'make it so', kind: 'execute', rawInput },
      options: [{ optionId: 'forever', name: 'Always', kind: 'allow_always' }, { optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
    });
    if (outcome.outcome === 'cancelled') return { stopReason: 'cancelled' };
    note(`permission ${outcome.optionId}`);
    await end(toolCallId, outcome.optionId === 'yes' ? 'it is so' : 'denied', outcome.optionId === 'yes' ? 'completed' : 'failed');
    await say(outcome.optionId === 'yes' ? 'Done.' : 'I left it alone.');
  } else if (task.includes('CIRCLES')) {
    for (let stop = false; !stop;) {
      const toolCallId = await begin('check');
      await send({ sessionUpdate: 'tool_call_update', toolCallId, rawInput: { command: 'check' } });
      await end(toolCallId, 'nothing new');
      stop = await Promise.race([cancelled.then(() => true), new Promise<boolean>((resolve) => setTimeout(resolve, 5, false))]);
    }
    return cancelled;
  } else if (task.includes('CRASH') && !existsSync(`${home}/crashed`)) {
    writeFileSync(`${home}/crashed`, '');
    await say('About to fall over.');
    await end(await begin('x'), 'half done');
    setTimeout(() => process.exit(1), 20);
    return new Promise(() => {});
  } else if (task.includes('LIMIT') && !existsSync(`${home}/limited`)) {
    writeFileSync(`${home}/limited`, '');
    throw new acp.RequestError(-32003, 'Quota exceeded', { resetsAt: new Date(Date.now() + 300).toISOString() });
  } else if (task.includes('PICTURE')) {
    const toolCallId = await begin('look');
    await send({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: [{ type: 'text', text: 'A dot.' }, { type: 'image', data: task.split(' ').at(-1)!, mimeType: 'image/png' }] });
    await say('I saw it.');
  } else if (task.includes('WAIT')) {
    await say('Waiting. ');
    const heard = await Promise.race([steered, cancelled]);
    if (typeof heard !== 'string') return heard;
    await say(`Heard: ${heard}`);
  } else if (task.includes('TOOL')) {
    const mcp = await vantage();
    const { tools } = await mcp.listTools();
    const result = await mcp.callTool({ name: 'echo', arguments: { value: 'from the agent' } });
    await say(`Tools ${tools.map((tool) => tool.name).join(',')}; ${JSON.stringify(result.content)}`);
    await mcp.close();
  } else if (task.includes('GOAL')) {
    // Sets a goal, or proves the one there is. It knows its own calls by other ids than Vantage shows.
    const mcp = await vantage();
    const use = async (name: string, input: Record<string, unknown>) => {
      const toolCallId = await begin(name, `mcp__vantage__${name}`);
      const result = await mcp.callTool({ name, arguments: input });
      const said = (result.content as { text: string }[])[0]!.text;
      await end(toolCallId, said, result.isError ? 'failed' : 'completed');
      return said;
    };
    if (task.includes('SET')) await use('goal_set', { goal: 'Make it so', requirements: ['It is so'] });
    else {
      await end(await begin('make it so'), 'it is so');
      let number: string | undefined;
      while (!number) number = /^(\d+)\. Bash/m.exec(await use('goal_show', {}))?.[1];
      await use('goal_check', { requirements: [{ number: 1, met: true, proof: [Number(number)] }], conclusion: 'It is so.' });
    }
    await say('That is all.');
    await mcp.close();
  } else await say(`Carrying on: ${task}`);
  return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } };
}

const opened = (sessionId: string, mcpServers: acp.McpServer[]) => {
  servers.set(sessionId, mcpServers);
  chosen.set(sessionId, { model: 'small', mode: 'auto' });
  return { sessionId, configOptions: config() };
};

acp.agent({ name: 'fake' })
  .onRequest(agent.initialize, () => ({
    protocolVersion: 1,
    agentCapabilities: { quota: {}, auth: { status: {} }, loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} } },
    _meta: { steering: { supported: true } },
  }))
  .onRequest(agent.auth.status, () => ({ state: 'authenticated' as const }))
  .onRequest(agent.session.new, ({ params }) => {
    if (existsSync(`${home}/signed-out`)) throw new acp.RequestError(-32000, 'Authentication required');
    const id = `s${process.pid}-${chosen.size}`;
    note(`new ${params.systemPrompt ? 'with' : 'without'} system prompt`);
    return opened(id, params.mcpServers);
  })
  .onRequest(agent.session.resume, ({ params }) => { ended.delete(params.sessionId); note(`resume ${params.sessionId}`); return opened(params.sessionId, params.mcpServers ?? []); })
  .onRequest(agent.session.close, () => ({}))
  .onRequest(agent.session.setConfigOption, ({ params }) => {
    const now = { ...chosen.get(params.sessionId)!, [params.configId]: params.value };
    chosen.set(params.sessionId, now);
    note(`${params.configId} ${params.value}`);
    return { configOptions: config(now.model, now.mode) };
  })
  .onRequest(agent.quota.status, () => ({ pools: [{ poolId: 'plan', label: 'Plan usage', state: 'available' as const, meters: [
    { meterId: 'five_hour', window: 'PT5H', usedPercent: 42.5, resetsAt: '2099-01-01T00:00:00Z' }, { meterId: 'week', label: 'Weekly limit', window: 'P7D', usedPercent: 7 },
  ] }] }))
  .onRequest(agent.session.prompt, ({ params, client: context }) => play(params.sessionId, params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join(''), context))
  .onNotification(agent.session.cancel, ({ params }) => cancels.get(params.sessionId)?.())
  .onRequest('_session/steering', (params: unknown) => params as { sessionId: string; prompt: { text: string }[] }, ({ params }) => {
    steers.get(params.sessionId)?.(params.prompt[0]!.text);
    return { outcome: 'injected' };
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
