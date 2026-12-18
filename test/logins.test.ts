import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captchaTools, captchaView, saveCaptcha } from '../src/captcha.ts';
import { totpCode } from '../src/secrets.ts';
import { base32 } from '../src/security.ts';
import { echo, fakeSolver, kernel, openStore } from './support.ts';

const call = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_call' as const, id: 'c1', name, input });
const context = () => ({ sessionId: 's', signal: AbortSignal.timeout(30_000) });

test('sign-in codes match the RFC 6238 test vectors, from a text key or an otpauth address', () => {
  const keys = { SHA1: '12345678901234567890', SHA256: '12345678901234567890123456789012', SHA512: '1234567890123456789012345678901234567890123456789012345678901234' };
  const vectors: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [seconds, ...codes] of vectors) {
    for (const [index, [algorithm, key]] of Object.entries(keys).entries()) {
      const uri = `otpauth://totp/Example:alice%40example.com?secret=${base32(Buffer.from(key))}&issuer=Example&algorithm=${algorithm}&digits=8&period=30`;
      assert.equal(totpCode(uri, seconds * 1000), codes[index], `${algorithm} at ${seconds}`);
    }
  }
  const sha1 = base32(Buffer.from(keys.SHA1));
  assert.equal(totpCode(sha1.toLowerCase().match(/.{4}/g)!.join(' '), 59_000), '287082', 'a text key in groups, as sites show it, gives six digits');
  assert.equal(totpCode(`otpauth://totp/x?secret=${sha1}&period=60`, 119_000), totpCode(sha1, 59_000), 'a longer period makes longer steps');
  for (const wrong of ['hunter2!', 'ABCDEFGH', `otpauth://hotp/x?secret=${sha1}&counter=1`, `otpauth://totp/x?secret=${sha1}&algorithm=MD5`, `otpauth://totp/x?secret=${sha1}&digits=4`]) {
    assert.throws(() => totpCode(wrong), /Can’t scan the QR code/, wrong);
  }
});

test('a tool input gets the current code from a saved key, and the code is hidden in what comes back', async () => {
  const typed: string[] = [];
  const { host, secrets, close } = await kernel({ tools: [echo(typed)] });
  const key = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example';
  secrets.save('EXAMPLE_2FA', key);
  secrets.save('PASSWORD', 'hunter2-correct!');
  const before = totpCode(key);
  const result = await host.run(call('echo', { value: 'pass {{secret:PASSWORD}} code {{totp:EXAMPLE_2FA}}' }), context());
  assert.match(typed[0]!, /^pass hunter2-correct! code \d{6}$/);
  assert.ok([before, totpCode(key)].includes(typed[0]!.slice(-6)), 'the code is the current one');
  assert.equal(result.text, 'echo: pass {{secret:PASSWORD}} code {{totp:EXAMPLE_2FA}}', 'the model sees names, never the values');
  const wrong = await host.run(call('echo', { value: '{{totp:PASSWORD}}' }), context());
  assert.ok(wrong.isError);
  assert.match(wrong.text, /PASSWORD: It does not hold an authenticator key/);
  await close();
});

test('the solving service is checked before it is saved, and its key never reaches the page', async (t) => {
  const requests = fakeSolver(t, (_, { clientKey }) => (clientKey === 'good-key' ? { errorId: 0, balance: 4.5 } : { errorId: 1, errorCode: 'ERROR_KEY_DOES_NOT_EXIST', errorDescription: 'Account authorization key not found' }));
  const store = openStore();
  await assert.rejects(saveCaptcha(store, { service: '__proto__', key: 'x' }), /Pick one of 2Captcha, CapSolver, Anti-Captcha/);
  await assert.rejects(saveCaptcha(store, { service: '2captcha' }), /Paste the API key/);
  await assert.rejects(saveCaptcha(store, { service: '2captcha', key: 'bad-key' }), /2Captcha said ERROR_KEY_DOES_NOT_EXIST: Account authorization key not found/);
  assert.equal(captchaView(store).service, null, 'a key that fails is not kept');
  assert.equal(await saveCaptcha(store, { service: 'anticaptcha', key: 'good-key' }), 4.5);
  assert.equal(await saveCaptcha(store, { service: 'anticaptcha' }), 4.5, 'an empty key keeps the saved one');
  assert.deepEqual(requests.at(-1), { method: 'getBalance', body: { clientKey: 'good-key' } });
  assert.equal(captchaView(store).service, 'anticaptcha');
  assert.doesNotMatch(JSON.stringify(captchaView(store)), /good-key/);
});

test('without a service, on a page with no CAPTCHA or one the services do not take, the tool says so and the bot hands over', async (t) => {
  const requests = fakeSolver(t, () => ({ errorId: 0 }));
  const pages: unknown[] = [null, { kind: 'hcaptcha', sitekey: 'h-key', url: 'https://example.com/' }];
  const browser = { holder: 'bot' as 'bot' | 'user', evaluate: async () => pages.shift() };
  const { host, store, close } = await kernel({ plugins: [captchaTools(browser)] });
  const run = async () => (await host.run(call('browser_captcha'), context())).text;
  assert.match(await run(), /No CAPTCHA solving service is set up.*browser_handoff/);
  store.setSecret('captcha', JSON.stringify({ service: '2captcha', key: 'k' }));
  assert.match(await run(), /Found no CAPTCHA with a site key on this page.*browser_handoff/);
  assert.match(await run(), /This page has hCaptcha, which the solving services do not take.*browser_handoff/);
  browser.holder = 'user';
  assert.match(await run(), /The user has taken control/);
  assert.deepEqual(requests, [], 'the service was never asked');
  await close();
});

test('a service error, a failed request or a slow answer ends the tool with the reason and a hand-over', async (t) => {
  const replies: (object | Response)[] = [];
  fakeSolver(t, (method) => (method === 'createTask' ? { errorId: 0, taskId: 7 } : replies.shift() ?? { errorId: 0, status: 'processing' }));
  const browser = { holder: 'bot' as const, evaluate: async () => ({ kind: 'recaptcha', sitekey: 'r-key', url: 'https://example.com/' }) };
  const { host, store, close } = await kernel({ plugins: [captchaTools(browser, { pollMs: 5, timeoutMs: 100 })] });
  store.setSecret('captcha', JSON.stringify({ service: 'capsolver', key: 'k' }));
  const run = () => host.run(call('browser_captcha'), context());
  replies.push({ errorId: 0, status: 'processing' }, { errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE', errorDescription: 'Workers could not solve it' });
  let result = await run();
  assert.ok(result.isError);
  assert.match(result.text, /CapSolver said ERROR_CAPTCHA_UNSOLVABLE: Workers could not solve it\. Hand the browser to the user with browser_handoff/);
  replies.push(new Response('Bad gateway', { status: 502 }));
  assert.match((await run()).text, /CapSolver said status 502\. Hand the browser/);
  replies.push({ errorId: 0, status: 'ready', solution: {} });
  assert.match((await run()).text, /CapSolver answered without a solution/);
  result = await run();
  assert.ok(result.isError);
  assert.match(result.text, /CapSolver did not solve it in time\. Hand the browser/);
  await close();
});
