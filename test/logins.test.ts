import assert from 'node:assert/strict';
import { test } from 'node:test';
import { totpCode } from '../src/secrets.ts';
import { base32 } from '../src/security.ts';
import { echo, kernel } from './support.ts';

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
