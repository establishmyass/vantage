import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADDONS, addAddon, addConnector, addonsView, removeAddon, upgradeAddons } from '../src/addons.ts';
import { Notifier, notifyTool } from '../src/notify.ts';
import { checkAccount, email } from '../src/plugins/email.ts';
import { parseMcpConfig } from '../src/plugins/mcp.ts';
import { deleteSkill, listSkills, loadSkills, parseSkill, skills } from '../src/plugins/skills.ts';
import { fetchPage, PACE, parseDuck, web } from '../src/plugins/web.ts';
import { fileSize, pictureType, readWorkspaceFile, saveUpload, workspacePath } from '../src/files.ts';
import { launch, prepareFolders, run, USERS } from '../src/sandbox.ts';
import { saveVoice, transcribe, voiceView } from '../src/voice.ts';
import { Readable } from 'node:stream';
import { fakeModel, kernel, tempDir, texts } from './support.ts';

const isolated = process.getuid?.() === 0 ? {} : { skip: 'needs to start as root, as it does in the container' };
const call = (name: string, input: Record<string, unknown>) => ({ type: 'tool_call' as const, id: 'c1', name, input });
const context = (sessionId = 's') => ({ sessionId, signal: new AbortController().signal });

async function serve(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Swaps the network for `respond` while `work` runs. */
async function withFetch<T>(respond: (url: string, init?: RequestInit) => Response, work: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => respond(String(url), init)) as typeof fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = real;
  }
}

test('search results come out of DuckDuckGo’s page with their real addresses and without ads', () => {
  const target = 'https://example.com/pricing?plan=pro&x=1';
  assert.deepEqual(parseDuck(`
    <div class="result results_links result--ad"><h2><a class="result__a" href="https://ad.example/">An ad</a></h2></div>
    <div class="result results_links"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=1"> Pricing <b>Pro</b></a></h2><a class="result__snippet">Plans  start at <b>$19</b>.</a></div>
    <div class="result"><h2><a class="result__a" href="https://direct.example/">Direct</a></h2></div>`), [
    { title: 'Pricing Pro', url: target, snippet: 'Plans start at $19.' },
    { title: 'Direct', url: 'https://direct.example/', snippet: '' },
  ]);
});

test('without a key, searches wait their turn, rest when turned away, and never pass junk off as results', async () => {
  const { host, close } = await kernel({ plugins: [web] });
  const usual = { ...PACE };
  Object.assign(PACE, { gapMs: 60, restMs: 90, closedMs: 400 });
  const at: number[] = [];
  const search = (query: string) => host.run(call('web_search', { query }), context());
  const answers = [
    () => new Response('<div class="result"><a class="result__a" href="https://a.example/">A</a></div>'),
    () => new Response('<form>Select all squares containing a duck</form>', { status: 202 }),
    () => new Response('<div class="result"><a class="result__a" href="https://b.example/">B</a></div>'),
    () => new Response('<div class="result"><div class="no-results">Nothing</div></div>'),
    () => new Response('puzzle', { status: 202 }), () => new Response('puzzle', { status: 202 }),
    () => new Response('<div class="result"><a class="result__a" href="https://c.example/">C</a></div>'),
  ];
  await withFetch(() => { at.push(Date.now()); return answers.shift()!(); }, async () => {
    const [a, b, none] = await Promise.all([search('a'), search('b'), search('c')]);
    assert.deepEqual([a!.text, b!.text, none!.text], ['1. A\n   https://a.example/', '1. B\n   https://b.example/', 'No results.']);
    const refused = await search('d');
    assert.ok(refused.isError);
    assert.match(refused.text, /turning this server away/);
    const asked = at.length;
    assert.match((await search('e')).text, /turning this server away/);
    assert.equal(at.length, asked, 'it is left alone for a while');
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal((await search('f')).text, '1. C\n   https://c.example/', 'and asked again later');
  });
  const waits = at.slice(1).map((time, index) => time - at[index]!);
  assert.ok(waits[0]! >= 55 && waits[1]! >= 85 && waits[2]! >= 55, `they were paced: ${waits.join(', ')}`);
  Object.assign(PACE, usual);
  await close();
});

test('search uses a Brave key when there is one, and DuckDuckGo’s page when not', async () => {
  const { host, store, close } = await kernel({ plugins: [web] });
  const asked: { url: string; key?: string }[] = [];
  await withFetch((url, init) => {
    asked.push({ url, key: (init?.headers as Record<string, string>)['x-subscription-token'] });
    return url.includes('brave.com')
      ? Response.json({ web: { results: [{ title: '<strong>Ask</strong> &amp; answer', url: 'https://a.example/', description: 'From Brave' }] } })
      : new Response('<div class="result"><a class="result__a" href="https://b.example/">From the page</a></div>');
  }, async () => {
    assert.equal((await host.run(call('web_search', { query: 'pricing' }), context())).text, '1. From the page\n   https://b.example/');
    store.setSecret('brave_search', 'brave-key');
    assert.equal((await host.run(call('web_search', { query: 'pricing', count: 3 }), context())).text, '1. Ask & answer\n   https://a.example/\n   From Brave');
  });
  assert.match(asked[0]!.url, /^https:\/\/html\.duckduckgo\.com\/html\/\?q=pricing/);
  assert.equal(asked[1]!.key, 'brave-key');
  assert.match(asked[1]!.url, /count=3/);
  await close();
});

test('a page reads as Markdown with links that work, and other text as it is', async () => {
  const paragraph = 'Prices for the basic plan went up from 19 to 24 dollars a month this week. '.repeat(12);
  const site = await serve((request, response) => {
    if (request.url === '/moved') return void response.writeHead(302, { location: '/article' }).end();
    if (request.url === '/article') {
      return void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><head><title>Price watch</title></head>
        <body><nav><a href="/">Home</a> <a href="/about">About</a></nav><script>steal()</script>
        <article><h1>Price watch</h1><p>${paragraph}</p><p>See <a href="/pricing">the pricing page</a>.</p><img src="/chart.png" alt="Price chart"></article></body></html>`);
    }
    if (request.url === '/data.json') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"price":24}');
    if (request.url === '/guarded') return void response.writeHead(429).end();
    response.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF');
  });
  const signal = new AbortController().signal;
  const page = await fetchPage(`${site.base}/moved`, signal, true);
  assert.equal(page.url, `${site.base}/article`);
  assert.equal(page.title, 'Price watch');
  assert.match(page.text, /Prices for the basic plan went up/);
  assert.match(page.text, new RegExp(`\\[the pricing page\\]\\(${site.base}/pricing\\)`));
  assert.match(page.text, /\[image: Price chart\]/);
  assert.doesNotMatch(page.text, /steal|<p>/);
  assert.equal((await fetchPage(`${site.base}/data.json`, signal, true)).text, '{"price":24}');
  await assert.rejects(fetchPage(`${site.base}/report.pdf`, signal, true), /application\/pdf file.*pdftotext/);
  await assert.rejects(fetchPage(`${site.base}/guarded`, signal, true), /turned this request away \(429\).*browser add-on/);
  site.close();
});

test('web_fetch stays out of this server and its private network', async () => {
  const { host, close } = await kernel({ plugins: [web] });
  for (const url of ['http://127.0.0.1:8787/api/state', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://[::ffff:192.168.1.1]/', 'http://localhost/']) {
    const result = await host.run(call('web_fetch', { url }), context());
    assert.ok(result.isError, url);
    assert.match(result.text, /private network/, url);
  }
  await close();
});

test('the skills that come with Vantage follow the Agent Skills format', () => {
  const shipped = loadSkills([join(import.meta.dirname, '../skills')]);
  assert.deepEqual(shipped.map((skill) => skill.name), ['launch-digital-product', 'opportunity-research', 'trading-with-guardrails', 'watch-and-alert']);
  for (const skill of shipped) {
    assert.ok(skill.dir.endsWith(skill.name), skill.name);
    assert.ok(skill.description.length >= 40 && skill.description.length <= 1024, skill.name);
    assert.ok(skill.body.startsWith('# '), skill.name);
  }
  assert.deepEqual(parseSkill('---\nname: a\ndescription: "Uses: colons, and \\"quotes\\""\nother: \'it\'\'s\'\n---\nBody')?.fields, { name: 'a', description: 'Uses: colons, and "quotes"', other: "it's" });
  assert.equal(parseSkill('no front matter'), undefined);
});

test('the bot saves its own skills, finds them in new chats, and they win over shipped ones', async () => {
  const dataDir = tempDir();
  const { host, close } = await kernel({ plugins: [skills], dataDir });
  const listed = () => host.specs().find((spec) => spec.name === 'skill')!.description;
  assert.match(listed(), /- watch-and-alert: /);
  const saved = await host.run(call('skill_save', { name: 'weekly-price-check', description: 'Check rival prices: every Monday, by script.', instructions: '# Weekly price check\n\nRun watches/prices.sh.' }), context());
  assert.equal(saved.isError, false, saved.text);
  assert.match(listed(), /- weekly-price-check: Check rival prices: every Monday, by script\./);
  assert.equal((await host.run(call('skill', { name: 'weekly-price-check' }), context())).text, '# Weekly price check\n\nRun watches/prices.sh.');

  mkdirSync(join(dataDir, 'skills/watch-and-alert/scripts'), { recursive: true });
  writeFileSync(join(dataDir, 'skills/watch-and-alert/SKILL.md'), '---\nname: watch-and-alert\ndescription: My own way to watch things.\n---\nMine.');
  writeFileSync(join(dataDir, 'skills/watch-and-alert/scripts/check.sh'), 'echo ok');
  const mine = (await host.run(call('skill', { name: 'watch-and-alert' }), context())).text;
  assert.match(mine, /^Mine\.\n\nFiles that come with it, in .*watch-and-alert:\n- scripts\/check\.sh$/);

  assert.equal(listSkills(dataDir).find((skill) => skill.name === 'opportunity-research')?.own, false);
  assert.throws(() => deleteSkill(dataDir, 'opportunity-research'), /not one of your own/);
  assert.throws(() => deleteSkill(dataDir, '../private'), /not one of your own/);
  deleteSkill(dataDir, 'weekly-price-check');
  assert.doesNotMatch(listed(), /weekly-price-check/);
  assert.equal((await host.run(call('skill_save', { name: 'Bad Name', description: 'Long enough to pass.', instructions: 'Long enough to pass too.' }), context())).isError, true);
  await close();
});

test('an add-on becomes an ordinary MCP entry, and its keys never reach the page', () => {
  const before = JSON.stringify({ mcpServers: { mine: { command: 'my-server' } } });
  assert.throws(() => addAddon(before, 'stripe', {}), /"Restricted key" is required/);
  assert.throws(() => addAddon(before, 'nope', {}), /no add-on/);
  let config = addAddon(before, 'stripe', { key: ' rk_test_secret ' });
  config = addAddon(config, 'browser', {});
  config = addAddon(config, 'trading', { key: 'PK1', secret: 'alpaca-secret' });
  const servers = parseMcpConfig(config);
  assert.deepEqual(Object.keys(servers), ['mine', 'stripe', 'browser', 'trading']);
  assert.deepEqual(servers.stripe, { url: 'https://mcp.stripe.com', headers: { Authorization: 'Bearer rk_test_secret' } });
  assert.equal((servers.trading as { env: Record<string, string> }).env.ALPACA_PAPER_TRADE, 'true');
  const browser = servers.browser as { args: string[]; env: Record<string, string> };
  assert.deepEqual([browser.env, browser.args.includes('--cdp-endpoint')], [{ PLAYWRIGHT_MCP_CDP_ENDPOINT: '{{browser}}' }, false], 'it joins the browser the user can watch, at an address no other user can read');

  const view = JSON.stringify(addonsView(config));
  assert.doesNotMatch(view, /rk_test_secret|alpaca-secret|PK1/);
  assert.deepEqual(addonsView(config).map((addon) => [addon.id, addon.added]), Object.keys(ADDONS).map((id) => [id, ['stripe', 'browser', 'trading'].includes(id)]));
  assert.deepEqual(Object.keys(parseMcpConfig(removeAddon(config, 'stripe'))), ['mine', 'browser', 'trading']);

  const old = JSON.parse(config);
  old.mcpServers.browser.args = [old.mcpServers.browser.args[0], '--headless', '--isolated'];
  const upgraded = JSON.parse(upgradeAddons(JSON.stringify(old)));
  assert.deepEqual(upgraded, { mcpServers: { ...old.mcpServers, browser: servers.browser } }, 'a browser that forgot everything moves to the shared one, and nothing else changes');
  old.mcpServers.browser = { command: 'node', args: [browser.args[0], '--cdp-endpoint', 'http://127.0.0.1:9222', '--image-responses', 'omit', '--output-dir', 'downloads'] };
  assert.deepEqual(JSON.parse(upgradeAddons(JSON.stringify(old))).mcpServers.browser, servers.browser, 'one that joined at the open port moves to the private address');
  const custom = JSON.stringify({ mcpServers: { browser: { command: 'npx', args: ['@playwright/mcp', '--isolated'] } } });
  assert.equal(upgradeAddons(custom), custom, 'a browser the user set up by hand is theirs');
  assert.equal(upgradeAddons('{oops'), '{oops');

  const crm = parseMcpConfig(addConnector(config, 'crm', ' https://mcp.example.com/mcp'.trim()));
  assert.deepEqual(crm.crm, { url: 'https://mcp.example.com/mcp' });
  assert.deepEqual(crm.stripe, servers.stripe, 'the others stay as they were');
  assert.deepEqual(parseMcpConfig(addConnector(config, 'crm', 'https://mcp.example.com/mcp', 'app-id', 'app-secret')).crm,
    { url: 'https://mcp.example.com/mcp', oauth: { clientId: 'app-id', clientSecret: 'app-secret' } }, 'an app registered by hand');
  assert.deepEqual(parseMcpConfig(addConnector(config, 'crm', 'https://mcp.example.com/mcp', 'app-id')).crm, { url: 'https://mcp.example.com/mcp', oauth: { clientId: 'app-id' } });
  assert.throws(() => addConnector(config, 'crm', 'https://mcp.example.com/mcp', '', 'app-secret'), /goes with a client ID/);
  assert.throws(() => parseMcpConfig('{"mcpServers":{"crm":{"url":"https://mcp.example.com/mcp","oauth":{"clientSecret":"x"}}}}'), /"clientId"/);
  assert.throws(() => addConnector(config, 'crm', 'http://mcp.example.com/mcp'), /https:\/\//);
  assert.throws(() => addConnector(config, 'crm', 'not an address'), /https:\/\//);
  assert.throws(() => addConnector(config, 'stripe', 'https://mcp.example.com/mcp'), /already one named "stripe"/);
  assert.throws(() => addConnector(config, 'my crm', 'https://mcp.example.com/mcp'), /not a valid server name/);
});

test('the bot can alert the user, through the channels they set up', async () => {
  const { host, store, close } = await kernel();
  const notifier = new Notifier(store, 'https://vantage.example');
  await host.load(notifyTool(notifier), { dataDir: tempDir(), store } as never, true);
  const alert = () => host.run(call('notify_user', { title: 'Price dropped', text: 'The GPU is now 799.' }), context('s1'));
  assert.match((await alert()).text, /no alert channels/);
  notifier.save('webhook', { url: 'https://hooks.example/abc' });
  const sent: string[] = [];
  await withFetch((_url, init) => {
    sent.push(String(init?.body));
    return new Response('ok');
  }, async () => {
    assert.equal((await alert()).text, 'Sent.');
    assert.match((await alert()).text, /less than two minutes ago/);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /"title":"Price dropped".*"url":"https:\/\/vantage\.example\/#\/c\/s1"/);
  await close();
});

test('email says what to do when no mailbox is set up, and a wrong server fails with the reason', async () => {
  const { host, close } = await kernel({ plugins: [email] });
  assert.match((await host.run(call('email_list', {}), context())).text, /No mailbox is set up/);
  await close();
  const closed = await serve(() => {});
  const port = Number(new URL(closed.base).port);
  closed.close();
  await assert.rejects(checkAccount({ address: 'a@b.c', user: 'a@b.c', password: 'x', imapHost: '127.0.0.1', imapPort: port, smtpHost: '127.0.0.1', smtpPort: port }), /^Error: IMAP: /);
});

test('uploads land in the workspace as the agent’s files, never overwrite, and cannot climb out', isolated, async () => {
  const dir = tempDir();
  chmodSync(dir, 0o755);
  prepareFolders(dir);
  const day = new Date('2026-12-18T10:00:00Z');
  const first = await saveUpload(dir, 'Q3 report.pdf', Buffer.from('%PDF one'), day);
  const second = await saveUpload(dir, 'Q3 report.pdf', Buffer.from('%PDF two'), day);
  const odd = await saveUpload(dir, '../../etc/passwd', Buffer.from('x'), day);
  assert.deepEqual([first, second], ['uploads/2026-12-18/Q3 report.pdf', 'uploads/2026-12-18/Q3 report-1.pdf']);
  assert.equal(odd, 'uploads/2026-12-18/_.._etc_passwd');
  assert.equal((await readWorkspaceFile(dir, second)).toString(), '%PDF two');
  assert.equal(await fileSize(dir, first), 8);
  assert.equal(await fileSize(dir, 'uploads/missing.png'), undefined);
  const owner = await run(launch(dir, 'agent', ['stat', '-c', '%u', first]), { signal: AbortSignal.timeout(5000) });
  assert.equal(owner.output, String(USERS.agent), 'the agent owns what the user sends it');
  for (const bad of ['../private/vault', 'uploads/../../x', '', 'a//b', './a']) assert.throws(() => workspacePath(bad), /not a file in the workspace/);
  await assert.rejects(readWorkspaceFile(dir, 'nothing.txt'));
  assert.equal(pictureType('uploads/Shot.PNG'), 'image/png');
  assert.equal(pictureType('notes.svg'), undefined, 'a drawing that can carry script is not shown as a picture');
});

test('a picture goes to each kind of model as a picture, and to an agent as its path', async () => {
  const picture = { type: 'image' as const, mediaType: 'image/png', data: 'iVBORw0KGgo=', path: 'uploads/2026-12-18/shot.png' };
  for (const protocol of ['anthropic', 'responses', 'chat'] as const) {
    const model = await fakeModel(protocol, [{ text: 'A cat.' }]);
    const { store, agent, connect, close } = await kernel({});
    const chat = store.createSession(connect(model, protocol).id, 'test-model');
    agent.send(chat.id, 'What is on this?', [{ path: picture.path, size: 9, image: picture }]);
    await agent.idle(chat.id);
    const sent = JSON.stringify(model.requests[0]);
    assert.ok(sent.includes('data:image/png;base64,iVBORw0KGgo=') || sent.includes('"media_type":"image/png","data":"iVBORw0KGgo="'), `${protocol} gets the picture`);
    assert.match(sent, /The user attached a file, saved in the workspace:\\n- uploads\/2026-12-18\/shot.png \(9 bytes\)/);
    assert.deepEqual(texts(store, chat.id), ['user: What is on this?', '', 'picture uploads/2026-12-18/shot.png', 'assistant: A cat.']);
    model.close();
    await close();
  }
});

test('speech turns into text through any service with OpenAI’s API, and a key never goes to another address', async () => {
  const heard: { auth?: string; model: string; file: string; type: string }[] = [];
  const service = createServer(async (request, response) => {
    const form = await new Request('http://x', { method: 'POST', headers: request.headers as Record<string, string>, body: Readable.toWeb(request) as ReadableStream, duplex: 'half' } as RequestInit).formData();
    const file = form.get('file') as File;
    heard.push({ auth: request.headers.authorization, model: String(form.get('model')), file: file.name, type: file.type });
    if (form.get('model') === 'nope') return void response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"The model nope does not exist"}}');
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: ' Call Ada at five. ' }));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => service.once('listening', resolve));
  const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`;
  const { store, close } = await kernel();

  await assert.rejects(transcribe(store, Buffer.from('x'), 'audio/webm'), /not set up/);
  await assert.rejects(saveVoice(store, { url: 'ftp://x', model: 'm' }), /starts with https:\/\//);
  await saveVoice(store, { url, key: 'sk-voice', model: 'gpt-4o-mini-transcribe' });
  assert.deepEqual(heard.at(-1), { auth: 'Bearer sk-voice', model: 'gpt-4o-mini-transcribe', file: 'voice.wav', type: 'audio/wav' }, 'saving tries it once');
  assert.equal(await transcribe(store, Buffer.from('opus'), 'audio/webm;codecs=opus'), 'Call Ada at five.');
  assert.equal(heard.at(-1)!.file, 'voice.webm');
  await assert.rejects(transcribe(store, Buffer.from('x'), 'audio/flac'), /cannot be turned into text/);

  await assert.rejects(saveVoice(store, { model: 'nope' }), /404: The model nope does not exist/);
  assert.equal(voiceView(store)!.model, 'gpt-4o-mini-transcribe', 'a setting that fails is not kept');
  await saveVoice(store, { url: `${url}/`, model: 'whisper' });
  assert.equal(heard.at(-1)!.auth, undefined, 'the key stays with the address it was given for');
  assert.deepEqual(voiceView(store), { url: `${url}/`, model: 'whisper', key: false });
  await close();
  service.close();
});
