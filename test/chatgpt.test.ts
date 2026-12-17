import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ChatGptAuth } from '../src/providers/chatgpt.ts';
import { openStore, readBody } from './support.ts';

/** Plays OpenAI's sign-in server, and checks what a real one would. */
async function fakeIssuer() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const issuer = { url: '', subject: 'user-1', nonce: '', audience: 'oaiapp_issued', challenge: '', refreshes: [] as string[], refreshError: '', revoked: [] as string[], close: () => server.close() };
  const server = createServer(async (request, response) => {
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/.well-known/jwks.json') return json(200, { keys: [jwk] });
    if (request.url === '/.well-known/openid-configuration') return json(200, { revocation_endpoint: `${issuer.url}/revoke` });
    const form = new URLSearchParams(await readBody(request));
    if (request.url === '/revoke') {
      issuer.revoked.push(form.get('token')!);
      return json(200, {});
    }
    if (form.get('client_id') !== 'oaiapp_issued' || form.get('resource') !== 'https://api.test/v1') return json(400, { error: 'invalid_client' });
    if (form.get('grant_type') === 'refresh_token') {
      issuer.refreshes.push(form.get('refresh_token')!);
      if (issuer.refreshError) return json(400, { error: issuer.refreshError });
      return json(200, { access_token: `access-${issuer.refreshes.length + 1}`, refresh_token: `refresh-${issuer.refreshes.length + 1}`, expires_in: 3600 });
    }
    const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
    if (challenge !== issuer.challenge) return json(400, { error: 'invalid_grant' });
    const id_token = await new SignJWT({ nonce: issuer.nonce, email: 'okabe@lab.test' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer.url).setAudience(issuer.audience).setSubject(issuer.subject)
      .setIssuedAt().setExpirationTime('1h').sign(privateKey);
    json(200, { access_token: 'access-1', refresh_token: 'refresh-1', id_token, expires_in: 3600 });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return issuer;
}

async function setup() {
  const issuer = await fakeIssuer();
  const store = openStore();
  const auth = new ChatGptAuth(store, { issuer: issuer.url, resource: 'https://api.test/v1' });
  /** Goes through the browser part and returns the callback's query. */
  const approve = (scope = 'openid chatgpt.tokens.use.direct', reauthorize?: string) => {
    const url = new URL(auth.start(8787, reauthorize));
    issuer.challenge = url.searchParams.get('code_challenge')!;
    issuer.nonce = url.searchParams.get('nonce')!;
    return { url, query: new URLSearchParams({ code: 'c', scope, state: url.searchParams.get('state')!, client_id: 'oaiapp_issued' }) };
  };
  return { issuer, store, auth, approve, close: () => { issuer.close(); store.db.close(); } };
}

const expire = (store: ReturnType<typeof openStore>, id: string) =>
  store.setConnectionSecret(id, JSON.stringify({ ...JSON.parse(store.connectionSecret(id)), expiresAt: 0 }));

test('signing in with ChatGPT follows OpenAI’s documented flow and works once per link', async () => {
  const { issuer, store, auth, approve, close } = await setup();
  const { url, query } = approve();
  assert.equal(url.pathname, '/api/accounts/authorize');
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8787/oauth/callback');
  assert.match(url.searchParams.get('ext_agent_host_id')!, /^urn:uuid:/);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');

  const connection = await auth.finish(query);
  assert.equal(connection.label, 'ChatGPT (okabe@lab.test)');
  assert.equal(await auth.accessToken(connection.id), 'access-1');
  await assert.rejects(auth.finish(query), /expired or was already used/);

  const again = approve(undefined, connection.id);
  assert.equal(again.url.searchParams.get('client_id'), 'oaiapp_issued');
  issuer.subject = 'someone-else';
  await assert.rejects(auth.finish(again.query), /different ChatGPT account/);
  assert.equal(store.connections().length, 1);
  assert.equal(await auth.revoke(connection.id), true);
  assert.deepEqual(issuer.revoked, ['refresh-1']);
  close();
});

test('a sign-in that is forged, for another app, or without plan access is refused', async () => {
  const { issuer, store, auth, approve, close } = await setup();
  const forged = approve();
  issuer.nonce = 'from-another-request';
  await assert.rejects(auth.finish(forged.query), /different request/);
  const foreign = approve();
  issuer.audience = 'another-app';
  await assert.rejects(auth.finish(foreign.query), /aud/);
  issuer.audience = 'oaiapp_issued';
  await assert.rejects(auth.finish(approve('openid email').query), /did not allow/);
  await assert.rejects(auth.finish(new URLSearchParams({ code: 'c', state: 'made-up' })), /expired/);
  const declined = approve();
  await assert.rejects(auth.finish(new URLSearchParams({ error: 'access_denied', state: declined.query.get('state')! })), /access_denied/);
  assert.equal(store.connections().length, 0);
  close();
});

test('tokens refresh once however many chats ask, and a dead sign-in says so', async () => {
  const { issuer, store, auth, approve, close } = await setup();
  const { id } = await auth.finish(approve().query);
  expire(store, id);
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => auth.accessToken(id))), ['access-2', 'access-2', 'access-2']);
  assert.deepEqual(issuer.refreshes, ['refresh-1']);
  expire(store, id);
  await auth.accessToken(id);
  assert.deepEqual(issuer.refreshes, ['refresh-1', 'refresh-2'], 'the rotated token is the one used next');

  expire(store, id);
  issuer.refreshError = 'refresh_token_reused';
  await assert.rejects(auth.accessToken(id), { message: /Sign in again/, retryable: false });
  assert.ok(store.connection(id), 'the connection stays, ready to sign in again');
  close();
});
