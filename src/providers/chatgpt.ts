import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Connection, Store } from '../store.ts';
import { ProviderError } from './errors.ts';

/**
 * Sign in with ChatGPT for open-source, self-hosted clients: the flow OpenAI documents for using a ChatGPT plan
 * outside its own apps. https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 */
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const ATTEMPT_TTL_MS = 10 * 60_000;
const REFRESH_EARLY_MS = 5 * 60_000;
/** The grant itself is dead. Anything else is treated as temporary and the tokens are kept. */
const DEAD_GRANT = /invalid_grant|invalid_refresh_token|token_expired|refresh_token_(expired|invalidated|reused)/;

export type Endpoints = { issuer: string; resource: string };
const PRODUCTION: Endpoints = { issuer: 'https://auth.openai.com', resource: 'https://api.openai.com/v1' };

type Tokens = {
  clientId: string; subject: string; email: string; idToken: string;
  accessToken: string; refreshToken: string; expiresAt: number;
};
type Attempt = { verifier: string; nonce: string; redirectUri: string; startedAt: number; reauthorize?: string };
type TokenResponse = { access_token: string; refresh_token?: string; id_token?: string; expires_in: number; scope?: string };

const token = () => randomBytes(32).toString('base64url');

export class ChatGptAuth {
  #store: Store;
  #endpoints: Endpoints;
  #attempts = new Map<string, Attempt>();
  #refreshing = new Map<string, Promise<string>>();

  constructor(store: Store, endpoints: Endpoints = PRODUCTION) {
    this.#store = store;
    this.#endpoints = endpoints;
  }

  /** Returns the URL to open. `port` is the loopback port the browser already reaches Vantage on. */
  start(port: number, reauthorize?: string): string {
    for (const [state, attempt] of this.#attempts) {
      if (Date.now() - attempt.startedAt > ATTEMPT_TTL_MS) this.#attempts.delete(state);
    }
    const state = token();
    const attempt: Attempt = {
      verifier: token(), nonce: token(), redirectUri: `http://127.0.0.1:${port}/oauth/callback`, startedAt: Date.now(),
      ...(reauthorize && { reauthorize }),
    };
    this.#attempts.set(state, attempt);
    const saved = reauthorize ? this.#tokens(reauthorize) : undefined;
    const url = new URL('/api/accounts/authorize', this.#endpoints.issuer);
    url.search = new URLSearchParams({
      client_id: saved?.clientId ?? REGISTRATION_CLIENT,
      agent_name_hint: 'Vantage',
      ext_agent_host_id: this.#hostId(),
      response_type: 'code',
      redirect_uri: attempt.redirectUri,
      scope: SCOPES,
      resource: this.#endpoints.resource,
      state,
      nonce: attempt.nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      ...(saved && { id_token_hint: saved.idToken, login_hint: saved.email }),
    }).toString();
    return url.href;
  }

  /** Takes the callback's query. `state` proves it belongs to a sign-in started here, and works once. */
  async finish(query: URLSearchParams): Promise<Connection> {
    const state = query.get('state') ?? '';
    const attempt = this.#attempts.get(state);
    this.#attempts.delete(state);
    if (!attempt || Date.now() - attempt.startedAt > ATTEMPT_TTL_MS) {
      throw new Error('This sign-in link has expired or was already used. Start again from Settings.');
    }
    if (query.get('error')) throw new Error(query.get('error_description') ?? query.get('error')!);
    const code = query.get('code');
    const clientId = query.get('client_id') ?? (attempt.reauthorize ? this.#tokens(attempt.reauthorize).clientId : null);
    if (!code || !clientId) throw new Error('OpenAI did not return a sign-in code.');

    const response = await this.#exchange({
      grant_type: 'authorization_code', client_id: clientId, code,
      code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: this.#endpoints.resource,
    });
    if (!response.id_token || !response.refresh_token) throw new Error('OpenAI returned an incomplete sign-in.');
    const { payload } = await jwtVerify(
      response.id_token,
      createRemoteJWKSet(new URL('/.well-known/jwks.json', this.#endpoints.issuer)),
      { issuer: this.#endpoints.issuer, audience: clientId },
    );
    if (payload.nonce !== attempt.nonce || !payload.sub) throw new Error('OpenAI returned a sign-in for a different request.');
    const granted = response.scope ?? query.get('scope') ?? '';
    if (!granted.split(/[\s+]/).includes(PLAN_SCOPE)) {
      throw new Error('You signed in, but did not allow Vantage to use your ChatGPT plan. Start again and allow it, or add an API key instead.');
    }

    const email = String(payload.email ?? 'ChatGPT');
    const tokens: Tokens = {
      clientId, subject: payload.sub, email, idToken: response.id_token,
      accessToken: response.access_token, refreshToken: response.refresh_token,
      expiresAt: Date.now() + response.expires_in * 1000,
    };
    if (attempt.reauthorize) {
      if (this.#tokens(attempt.reauthorize).subject !== tokens.subject) {
        throw new Error('That is a different ChatGPT account. Add it as a new connection instead.');
      }
      this.#store.setConnectionSecret(attempt.reauthorize, JSON.stringify(tokens));
      return this.#store.connection(attempt.reauthorize)!;
    }
    return this.#store.addConnection(
      { label: `ChatGPT (${email})`, protocol: 'responses', baseUrl: this.#endpoints.resource, auth: 'chatgpt', contextLimit: 160_000 },
      JSON.stringify(tokens),
    );
  }

  /** A usable access token. Refresh tokens rotate, so refreshes for one connection never overlap. */
  async accessToken(connectionId: string): Promise<string> {
    const saved = this.#tokens(connectionId);
    if (saved.expiresAt - Date.now() > REFRESH_EARLY_MS) return saved.accessToken;
    const running = this.#refreshing.get(connectionId);
    if (running) return running;
    const refresh = this.#refresh(connectionId, saved).finally(() => this.#refreshing.delete(connectionId));
    this.#refreshing.set(connectionId, refresh);
    return refresh;
  }

  async #refresh(connectionId: string, saved: Tokens): Promise<string> {
    const response = await this.#exchange({
      grant_type: 'refresh_token', client_id: saved.clientId, refresh_token: saved.refreshToken, resource: this.#endpoints.resource,
    });
    this.#store.setConnectionSecret(connectionId, JSON.stringify({
      ...saved,
      idToken: response.id_token ?? saved.idToken,
      accessToken: response.access_token,
      refreshToken: response.refresh_token ?? saved.refreshToken,
      expiresAt: Date.now() + response.expires_in * 1000,
    } satisfies Tokens));
    return response.access_token;
  }

  /** Returns false when OpenAI could not confirm it, so the user can be told to disconnect there too. */
  async revoke(connectionId: string): Promise<boolean> {
    try {
      const saved = this.#tokens(connectionId);
      const discovery = await fetch(new URL('/.well-known/openid-configuration', this.#endpoints.issuer), { signal: AbortSignal.timeout(10_000) });
      const { revocation_endpoint } = (await discovery.json()) as { revocation_endpoint: string };
      const response = await fetch(revocation_endpoint, {
        method: 'POST',
        body: new URLSearchParams({ token: saved.refreshToken, token_type_hint: 'refresh_token', client_id: saved.clientId }),
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async #exchange(form: Record<string, string>): Promise<TokenResponse> {
    let response: Response;
    try {
      response = await fetch(new URL('/api/accounts/oauth/token', this.#endpoints.issuer), {
        method: 'POST', body: new URLSearchParams(form), signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new ProviderError('Could not reach OpenAI to sign in.', true);
    }
    if (response.ok) return (await response.json()) as TokenResponse;
    const body = await response.text();
    if (DEAD_GRANT.test(body)) throw new ProviderError('Your ChatGPT sign-in has ended. Sign in again from Settings.', false);
    throw new ProviderError(`OpenAI sign-in failed (${response.status}).`, response.status >= 500 || response.status === 429);
  }

  #tokens(connectionId: string): Tokens {
    return JSON.parse(this.#store.connectionSecret(connectionId));
  }

  #hostId(): string {
    const saved = this.#store.setting('chatgpt_host_id');
    if (saved) return saved;
    const id = `urn:uuid:${randomUUID()}`;
    this.#store.setSetting('chatgpt_host_id', id);
    return id;
  }
}
