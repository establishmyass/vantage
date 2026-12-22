import assert from 'node:assert/strict';
import { chmodSync, existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ADDONS } from '../src/addons.ts';
import { Browser, browserTools } from '../src/browser.ts';
import { McpPlugin } from '../src/plugins/mcp.ts';
import { decodePng } from '../src/png.ts';
import { prepareFolders } from '../src/sandbox.ts';
import type { Action } from '../src/screen.ts';
import type { Picture, ToolResult } from '../src/types.ts';
import { asked } from './permissions.test.ts';
import { fakeModel, kernel, tempDir } from './support.ts';

// Needs the real browser, which only the production image has.
const real = { skip: !existsSync('/usr/bin/chromium') || process.getuid?.() !== 0 };

/** A shop drawn on a canvas: nothing in it is an element, so only sight finds its button. */
const CANVAS = `<!doctype html><title>Till</title><style>body{margin:0}canvas{display:block}</style><canvas id="c" width="1280" height="700"></canvas><script>
const pen = c.getContext('2d');
const draw = (colour, word) => { pen.fillStyle = colour; pen.fillRect(300, 200, 120, 40); pen.fillStyle = '#fff'; pen.font = '20px sans-serif'; pen.fillText(word, 335, 227); };
draw('#c00', 'Pay');
c.onmousedown = ({ offsetX: x, offsetY: y }) => { if (x >= 300 && x < 420 && y >= 200 && y < 240) { draw('#080', 'Paid'); fetch('/hit?paid'); } };
</script>`;

/** One of each control. Everything stands at a fixed place. */
const DESK = `<!doctype html><title>Desk</title><style>body{margin:0;height:3000px}body>*{position:absolute;box-sizing:border-box}
button{width:120px;height:40px}.lit:hover{background:#c00;color:#fff;transition:background .15s}</style>
<input id="field" style="left:20px;top:20px;width:300px;height:40px;font-size:20px">
<button id="dead" class="lit" style="left:20px;top:100px">Dead</button>
<button id="ask" style="left:20px;top:160px" onclick="fetch('/hit?'+confirm('Delete it all?'))">Delete</button>
<a href="/canvas" style="left:20px;top:220px;font-size:24px">Till</a>
<a href="/canvas" target="_blank" style="left:20px;top:260px;font-size:24px">Till in a tab</a>
<a href="/slow" style="left:20px;top:300px;font-size:24px">Slow</a>
<div id="card" draggable="true" ondragstart="event.dataTransfer.setData('text','card')" style="left:400px;top:100px;width:80px;height:40px;background:#8af">card</div>
<div id="box" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='got '+event.dataTransfer.getData('text')" style="left:600px;top:100px;width:200px;height:100px;background:#eee">empty</div>
<input id="range" type="range" value="0" style="left:400px;top:20px;width:300px;height:30px;margin:0">
<p id="news" style="left:900px;top:20px;margin:0;width:200px;height:40px">Old news</p>`;

/** Rows whose buttons look the same, so only the other end of a row tells which it is. */
const INBOX = `<!doctype html><meta charset="utf-8"><title>Inbox</title><style>body{margin:0;font:16px sans-serif}div{height:40px;position:relative}button{position:absolute;left:1100px;top:4px;width:100px;height:32px}</style><body><script>
const names = ['Spam offer', 'Newsletter'];
const draw = () => { document.body.innerHTML = ''; for (const name of names) { const row = document.createElement('div'); row.textContent = name; const button = document.createElement('button'); button.textContent = 'Delete'; button.onclick = () => fetch('/hit?' + encodeURIComponent(name)); row.append(button); document.body.append(row); } };
draw();
</script>`;

/** A price, and two fields in a frame. */
const FORM = `<!doctype html><meta charset="utf-8"><title>Form</title><style>body{margin:0}#price{position:absolute;left:20px;top:300px;font:20px sans-serif}iframe{position:absolute;left:20px;top:20px;width:400px;height:200px}</style>
<p id="price">€1.000</p><iframe srcdoc='<input id="one" style="position:absolute;left:10px;top:10px"><input id="two" style="position:absolute;left:10px;top:90px">'></iframe>`;

/** Something that never stands still, with a button under it. */
const FILM = `<!doctype html><title>Film</title><style>body{margin:0}canvas{display:block}</style><canvas id="c" width="400" height="300" onclick="fetch('/hit?stopped')"></canvas><script>
const pen = c.getContext('2d'); let n = 0;
setInterval(() => { pen.fillStyle = 'hsl(' + (n += 37) + ' 90% 50%)'; pen.fillRect(0, 0, 400, 300); }, 40);
</script>`;

/** As hard to compress as a photo. */
const PHOTO = `<!doctype html><title>Photo</title><style>body{margin:0}canvas{display:block}</style><canvas id="c" width="1280" height="600" onclick="fetch('/hit?photo')"></canvas><script>
const pen = c.getContext('2d'); const image = pen.createImageData(1280, 600);
for (let at = 0; at < image.data.length; at++) image.data[at] = at % 4 === 3 ? 255 : Math.random() * 256;
pen.putImageData(image, 0, 0);
</script>`;

/** A browser, a site it can open, and the tools as a model would call them. */
async function desk(t: TestContext, mode = 'full') {
  const hits: string[] = [];
  const site = createServer(async (request, response) => {
    if (request.url!.startsWith('/hit?')) hits.push(request.url!.slice(5));
    if (request.url === '/slow') await sleep(1000);
    response.setHeader('content-type', 'text/html');
    response.end({ '/canvas': CANVAS, '/film': FILM, '/photo': PHOTO, '/desk': DESK, '/inbox': INBOX, '/form': FORM }[request.url!] ?? `<!doctype html><title>Page ${request.url}</title>`);
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const dataDir = tempDir();
  chmodSync(dataDir, 0o755);
  prepareFolders(dataDir);
  const browser = new Browser(dataDir);
  const mcp = new McpPlugin('', browser);
  const system = await kernel({ plugins: [browserTools(browser), mcp], dataDir });
  t.after(async () => { await system.close(); site.closeAllConnections(); site.close(); });
  const session = system.store.createSession('', '', { mode });
  const call = (name: string, input: object = {}) => system.host.run({ type: 'tool_call', id: 'c', name, input: input as Record<string, unknown> }, { sessionId: session.id, signal: AbortSignal.timeout(60_000) });
  const look = async () => {
    const seen = await call('screen_look');
    assert.equal(seen.isError, false, seen.text);
    return seen;
  };
  const act = (seen: ToolResult, ...actions: Action[]) => call('screen_act', { observation: idOf(seen), reason: 'Try it', actions });
  /** Goes to a page and shows it. */
  const open = async (path: string) => {
    const opened = await act(await look(), { type: 'open', url: `${base}${path}` });
    assert.equal(opened.isError, false, opened.text);
    return opened;
  };
  return { ...system, session, browser, mcp, base, hits, call, look, act, open };
}

const idOf = ({ text }: ToolResult) => /\bPicture ([0-9a-f]{6}):/.exec(text)![1]!;
const pictureOf = ({ images }: ToolResult): Picture => {
  assert.equal(images?.length, 1);
  assert.equal(images![0]!.mediaType, 'image/png');
  return images![0]!;
};
/** The colour at a point of the picture that came with a result. */
const colour = (result: ToolResult, x: number, y: number): number[] => {
  const { width, data } = decodePng(Buffer.from(pictureOf(result).data, 'base64'));
  return [...data.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)];
};
const RED = [204, 0, 0];
const GREEN = [0, 136, 0];

test('the bot sees the page, presses a button that is only pixels, and cannot act on what it saw before', real, async (t) => {
  const { open, act, look, hits, base } = await desk(t);
  const before = await open('/canvas');
  const seen = await look();
  assert.match(seen.text, new RegExp(`Picture [0-9a-f]{6}: “Till” at ${base}/canvas, 1280 by \\d+ pixels\\.$`));
  assert.equal(idOf(seen), idOf(before), 'a picture that shows nothing new keeps its id');
  assert.deepEqual(colour(seen, 310, 210), RED);

  const paid = await act(seen, { type: 'click', x: 360, y: 220 });
  assert.equal(paid.isError, false);
  assert.match(paid.text, /^Done: Click at 360, 220\. The page changed between 300, 200 and 420, 240\.\n\nPicture/);
  assert.notEqual(idOf(paid), idOf(seen));
  assert.deepEqual(colour(paid, 310, 210), GREEN, 'the new picture shows what the click did');
  assert.deepEqual(hits, ['paid']);

  const stale = await act(seen, { type: 'click', x: 360, y: 220 });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /^Not done, because the page has changed around 360, 220 or beside it since\. Nothing was clicked or typed\./);
  assert.equal(idOf(stale), idOf(paid), 'the refusal carries the page as it is now');
  assert.deepEqual(colour(stale, 310, 210), GREEN);
  assert.deepEqual(hits, ['paid'], 'nothing was pressed twice');
  assert.equal((await act(paid, { type: 'click', x: 900, y: 500 })).isError, false, 'the new picture is one it can act on');
});

test('typing, keys, a slider, a dropped card, scrolling and a closer look', real, async (t) => {
  const { open, act, look, call, browser } = await desk(t);
  let seen = await open('/desk');
  const text = 'a.b(c)\'d-e#f$g%h&i!"é漢🙂';
  seen = await act(seen, { type: 'click', x: 100, y: 40 }, { type: 'type', text });
  assert.match(seen.text, /^Done: Click at 100, 40; Type \d+ characters\. The page changed/);
  assert.equal(await browser.evaluate('field.value'), text, 'every character arrives as itself');
  seen = await act(seen, { type: 'key', keys: 'ctrl+a' }, { type: 'key', keys: 'Backspace' }, { type: 'type', text: 'new' }, { type: 'key', keys: 'Home' }, { type: 'type', text: 'a ' });
  assert.equal(await browser.evaluate('field.value'), 'a new');

  seen = await act(seen, { type: 'drag', from: { x: 408, y: 35 }, to: { x: 550, y: 35 } });
  assert.ok(Math.abs(Number(await browser.evaluate('range.value')) - 50) < 8, 'the slider followed');
  seen = await act(seen, { type: 'drag', from: { x: 440, y: 120 }, to: { x: 700, y: 150 } });
  assert.equal(await browser.evaluate('box.textContent'), 'got card', 'a card the page itself lets go of lands too');

  const near = await call('screen_look', { observation: idOf(seen), region: { x: 600, y: 100, width: 200, height: 100 } });
  assert.match(near.text, new RegExp(`^Part of picture ${idOf(seen)}, from 600, 100 to 800, 200, 6\\.4 times as large`));
  const { width, height } = decodePng(Buffer.from(pictureOf(near).data, 'base64'));
  assert.deepEqual([width, height], [1280, 640]);
  assert.deepEqual(colour(near, 1000, 600), [238, 238, 238], 'it shows the box, enlarged');

  const down = await act(seen, { type: 'scroll', x: 900, y: 400, dy: 500 });
  assert.match(down.text, /The page scrolled\.\n\nPicture .* Scrolled 500 of \d+ pixels down\./);
  assert.match((await act(seen, { type: 'click', x: 80, y: 120 })).text, /^Not done, because the page has scrolled since/);
  assert.equal(idOf(await look()), idOf(down));
  await browser.evaluate('scrollTo(0, 0)');
  assert.match((await call('screen_look', { observation: 'nope00', region: { x: 0, y: 0, width: 10, height: 10 } })).text, /no longer kept/);
});

test('an action is refused when the page is not what the picture showed, and only then', real, async (t) => {
  const { open, act, look, browser, base } = await desk(t);
  const dead: Action = { type: 'click', x: 80, y: 120 };
  let seen = await open('/desk');
  await browser.evaluate('news.textContent = "Something else entirely"');
  assert.equal((await act(seen, dead)).isError, false, 'a change elsewhere does not matter');

  seen = await look();
  await browser.evaluate('dead.textContent = "Launch"');
  assert.match((await act(seen, dead)).text, /^Not done, because the page has changed around 80, 120 or beside it since/);
  await browser.evaluate('dead.textContent = "Dead"');

  seen = await look();
  await browser.evaluate('history.pushState(null, "", "/desk?step=2")');
  assert.match((await act(seen, dead)).text, /^Not done, because the page is at another address now/);

  // A text cursor blinks in the field, right where the next click goes.
  seen = await act(await look(), { type: 'click', x: 60, y: 40 });
  for (let round = 0; round < 4; round++) {
    await sleep(170);
    seen = await act(seen, { type: 'click', x: 60, y: 40 });
    assert.equal(seen.isError, false, seen.text);
  }
  await browser.evaluate('range.focus()');
  assert.match((await act(seen, { type: 'type', text: 'x' })).text, /^Not done, because the keyboard types into something else now/);

  // The pointer lights up a button. The picture from before shows it dark, and it is still the same button.
  const dark = await act(await look(), { type: 'move', x: 900, y: 500 });
  const lit = await act(dark, { type: 'move', x: 80, y: 120 });
  assert.deepEqual(colour(lit, 30, 130), RED);
  assert.equal((await act(dark, dead)).isError, false, 'what lights up under the pointer is no change');

  seen = await look();
  await browser.evaluate(`void open('${base}/other')`);
  await sleep(300);
  const elsewhere = await act(seen, dead);
  assert.match(elsewhere.text, /^Not done, because another tab is in front now.*“Page \/other”.* 1 more tab is open behind it\.$/s);
});

test('a click that changes nothing says so, and a bot that keeps trying it is stopped', real, async (t) => {
  const { open, act, connect, store, agent, permissions } = await desk(t);
  const seen = await open('/desk');
  const nothing = await act(seen, { type: 'click', x: 80, y: 120 });
  assert.equal(nothing.isError, false);
  assert.match(nothing.text, /^Done: Click at 80, 120\. Nothing visible changed\./, 'lighting up under the pointer is not an effect');

  const newest = (body: any) => /Picture ([0-9a-f]{6}):/.exec(JSON.stringify(body.messages.at(-1)))![1]!;
  const model = await fakeModel('anthropic', [
    { calls: [{ name: 'screen_look' }] },
    ...Array.from({ length: 8 }, () => (body: any) => ({ calls: [{ name: 'screen_act', input: { observation: newest(body), reason: 'Press it', actions: [{ type: 'click', x: 80, y: 120 }] } }] })),
  ]);
  t.after(model.close);
  const session = store.createSession(connect(model, 'anthropic').id, 'test-model', { mode: 'full' });
  agent.send(session.id, 'Press the button');
  const [question] = await asked(permissions);
  assert.match(question!.title, /repeated the same step 6 times/);
  permissions.answer(question!.id, 'Stop');
  await agent.idle(session.id);
});

test('a batch stops where the page moves on, and says what was done', real, async (t) => {
  const { open, act, look, call, hits, browser } = await desk(t);
  const rest: Action[] = [{ type: 'click', x: 360, y: 220 }, { type: 'click', x: 360, y: 220 }];
  let seen = await open('/desk');
  const moved = await act(seen, { type: 'click', x: 30, y: 235 }, ...rest);
  assert.equal(moved.isError, true);
  assert.match(moved.text, /^Stopped after 1 of 3 actions \(Click at 30, 235\), because the page moved to another address\. The rest was not done\..*“Till”/s);
  assert.deepEqual(hits, [], 'nothing was pressed on a page the bot had not seen');

  seen = await open('/desk');
  const slow = await act(seen, { type: 'click', x: 30, y: 315 }, ...rest);
  assert.match(slow.text, /^Stopped after 1 of 3 actions .*“Page \/slow”/s, 'a page that takes its time is waited for');

  seen = await open('/desk');
  const tab = await act(seen, { type: 'click', x: 30, y: 275 }, ...rest);
  assert.match(tab.text, /^Stopped after 1 of 3 actions .*another tab came to the front.*“Till”/s);
  assert.deepEqual(colour(tab, 310, 210), RED);
  assert.deepEqual(hits, []);

  seen = await open('/desk');
  const no = await act(seen, { type: 'click', x: 80, y: 180 });
  assert.match(no.text, /The page asked “Delete it all\?”, and the answer was Cancel\./);
  const yes = await call('screen_act', { observation: idOf(no), reason: 'Delete it', actions: [{ type: 'click', x: 80, y: 180 }], dialogs: 'accept' });
  assert.match(yes.text, /and the answer was OK\./);
  assert.deepEqual(hits, ['false', 'true']);

  for (const [actions, why] of [
    [[{ type: 'click', x: 5000, y: 5 }], /5000, 5 is outside the picture, which is 1280 by \d+ pixels\. Nothing was done\./],
    [[{ type: 'open', url: 'https://example.com' }, { type: 'wait', seconds: 1 }], /has to be the last action/],
    [[{ type: 'open', url: 'file:///etc/passwd' }], /Only web addresses/],
    [[{ type: 'key', keys: 'Hyper+Q' }], /There is no key "Hyper\+Q"/],
    [[{ type: 'click', x: 5 }], /Invalid arguments/],
    [[], /Invalid arguments/],
  ] as [Action[], RegExp][]) {
    const wrong = await act(await look(), ...actions);
    assert.ok(wrong.isError && why.test(wrong.text), wrong.text);
  }
  const lost = await act({ ...seen, text: 'Picture 000000:' }, { type: 'click', x: 80, y: 120 });
  assert.match(lost.text, /^Not done, because that picture is no longer kept/);
  assert.equal(pictureOf(lost).mediaType, 'image/png');
  assert.equal(browser.view().tabs.length, 2);
});

test('a page full of photos and one that never stands still can be seen and used', real, async (t) => {
  const { open, act, look, hits } = await desk(t);
  const photo = await open('/photo');
  assert.equal(photo.images![0]!.mediaType, 'image/jpeg');
  assert.ok(photo.images![0]!.data.length < 1_500_000, 'a heavy page is sent as a lighter picture');
  assert.deepEqual((await look()).images, photo.images, 'and is still known to be the same');
  assert.equal((await act(photo, { type: 'click', x: 640, y: 300 })).isError, false);

  const film = await open('/film');
  assert.match(film.text, /Parts of it keep moving\.$/);
  const stopped = await act(film, { type: 'click', x: 200, y: 150 });
  assert.equal(stopped.isError, false, stopped.text);
  assert.deepEqual(hits, ['photo', 'stopped']);
});

test('the user’s hold on the browser comes before the bot’s sight and hands', real, async (t) => {
  const { open, act, call, browser, store, session, hits } = await desk(t);
  const seen = await open('/canvas');
  browser.take();
  for (const refused of [await call('screen_look'), await act(seen, { type: 'click', x: 360, y: 220 }), await call('screen_look', { observation: idOf(seen), region: { x: 0, y: 0, width: 50, height: 50 } })]) {
    assert.match(refused.text, /^The user has taken control of the browser/);
    assert.equal(refused.images, undefined, 'the bot does not watch the user');
  }
  assert.deepEqual(hits, []);
  browser.giveBack();
  assert.match(store.inbox(session.id)[0]!.text, /handed the browser back/);

  setTimeout(() => browser.take(), 700);
  const halfway = await act(seen, { type: 'wait', seconds: 2 }, { type: 'click', x: 360, y: 220 });
  assert.equal(halfway.isError, true);
  assert.match(halfway.text, /^Stopped after 1 of 2 actions \(Wait 2 s\), because the user took control.*You will get a message here when they hand it back\.$/s);
  assert.equal(halfway.images, undefined);
  assert.deepEqual(hits, []);
});

test('an action asks first, in words the person can judge, and is checked again once they allow it', real, async (t) => {
  const { open, call, permissions, browser, secrets, session, hits } = await desk(t);
  const seen = await open('/canvas');
  permissions.setMode(session.id, 'ask');
  assert.equal((await call('screen_look')).isError, false, 'looking does not ask');
  const pay = () => call('screen_act', { observation: idOf(seen), reason: 'Press the Pay button', actions: [{ type: 'click', x: 360, y: 220 }, { type: 'type', text: '{{secret:PIN}}' }, { type: 'key', keys: 'Enter' }] });
  secrets.save('PIN', '493817');

  const first = pay();
  const [request] = await asked(permissions);
  assert.deepEqual([request!.title, request!.detail], ['screen_act', 'Press the Pay button\n\n1. Click at 360, 220\n2. Type “{{secret:PIN}}”\n3. Press Enter']);
  permissions.answer(request!.id, 'Deny');
  assert.match((await first).text, /The user said no/);

  const second = pay();
  const [again] = await asked(permissions);
  await browser.evaluate("draw('#00c', 'Sell')");
  permissions.answer(again!.id, 'Allow');
  assert.match((await second).text, /^Not done, because the page has changed around 360, 220 or beside it since/);
  assert.deepEqual(hits, []);
});

test('what a target belongs to counts too: its row, its price, and the field inside a frame', real, async (t) => {
  const { open, act, look, browser, hits } = await desk(t);
  const top: Action = { type: 'click', x: 1150, y: 20 };
  const inbox = await open('/inbox');
  await browser.evaluate("names.unshift('Contract'); draw()");
  assert.match((await act(inbox, top)).text, /^Not done, because the page has changed around 1150, 20/);
  assert.deepEqual(hits, [], 'the row that moved up is not deleted');
  assert.equal((await act(await look(), top)).isError, false);
  assert.deepEqual(hits, ['Contract']);

  let seen = await open('/form');
  await browser.evaluate("price.textContent = '€1,000'");
  assert.match((await act(seen, { type: 'click', x: 700, y: 330 })).text, /^Not done/, 'a comma for a full stop is a change');
  const field = (id: string) => `document.querySelector('iframe').contentDocument.getElementById('${id}')`;
  seen = await act(await look(), { type: 'click', x: 60, y: 40 });
  await browser.evaluate(`${field('two')}.focus()`);
  assert.match((await act(seen, { type: 'type', text: 'hello' })).text, /^Not done, because the keyboard types into something else now/);
  seen = await act(await look(), { type: 'type', text: 'hello' });
  assert.equal(seen.isError, false, seen.text);
  assert.deepEqual(await browser.evaluate(`[${field('one')}.value, ${field('two')}.value]`), ['', 'hello']);
});

test('a batch ends when the user takes over, even if they hand back before it goes on', real, async (t) => {
  const { open, act, browser, hits } = await desk(t);
  const seen = await open('/canvas');
  setTimeout(() => { browser.take(); browser.giveBack(); }, 900);
  const over = await act(seen, { type: 'wait', seconds: 2 }, { type: 'click', x: 360, y: 220 });
  assert.equal(over.isError, true);
  assert.match(over.text, /^Stopped after 1 of 2 actions .*because the user took control.*Look again before you go on\.$/s);
  assert.deepEqual(hits, []);

  const field = await act(await open('/desk'), { type: 'click', x: 100, y: 40 });
  await browser.evaluate('field.oninput = () => { const start = performance.now(); while (performance.now() - start < 5); }');
  setTimeout(() => browser.take(), 1500);
  const typed = await act(field, { type: 'type', text: 'x'.repeat(4000) });
  assert.match(typed.text, /during action 1 \(Type 4000 characters\), which may have taken effect in part/);
});

test('sight follows the tab the browser add-on goes to', real, async (t) => {
  const { open, call, look, mcp, browser, base } = await desk(t);
  await open('/desk');
  await mcp.configure(JSON.stringify({ mcpServers: { browser: ADDONS.browser!.config({}) } }));
  assert.ok(!(await call('browser__browser_tabs', { action: 'new', url: `${base}/canvas` })).isError);
  assert.match((await look()).text, /“Till”/);
  const listed = await call('browser__browser_tabs', { action: 'list' });
  const index = Number(/(\d+):[^\n]*Desk/.exec(listed.text)?.[1]);
  assert.ok(!(await call('browser__browser_tabs', { action: 'select', index })).isError, listed.text);
  assert.match((await look()).text, /“Desk”/);
  assert.equal(browser.view().tabs.find(({ id }) => id === browser.view().active)?.title, 'Desk', 'and so does the live view');
});

test('what the user types in the live view arrives as they typed it', real, async (t) => {
  const { open, act, browser } = await desk(t);
  await act(await open('/desk'), { type: 'click', x: 100, y: 40 });
  const watching = new AbortController();
  await browser.watch(() => {}, watching.signal);
  browser.take();
  for (const key of 'p.(w)-#$%&\'"!') await browser.input({ type: 'key', key });
  assert.equal(await browser.evaluate('field.value'), 'p.(w)-#$%&\'"!');
  watching.abort();
});
