import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import type { Store } from './store.ts';

// Passkeys (WebAuthn) as a way to sign in. Attestation "none": the browser hands over the public key itself, so there is
// no CBOR to read, and nothing vouches for the device. That is why only a signed-in browser may add one.

const CHALLENGE_MS = 5 * 60_000;
const MAX_CHALLENGES = 10_000;
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

/** COSE algorithm numbers, the hash each signs with, and the keys that fit. */
const ALGORITHMS = new Map<number, { hash: string | null; fits: (key: KeyObject) => boolean }>([
  [-8, { hash: null, fits: (key) => key.asymmetricKeyType === 'ed25519' }],
  [-7, { hash: 'sha256', fits: (key) => key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' }],
  [-257, { hash: 'sha256', fits: (key) => key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 }],
]);

function bytes(body: Record<string, unknown>, key: string): Buffer {
  const value = body[key];
  if (typeof value !== 'string' || !/^[\w-]{1,20000}$/.test(value)) throw new Error(`"${key}" is missing.`);
  return Buffer.from(value, 'base64url');
}

export type Passkey = { id: string; name: string; createdAt: number; usedAt: number | null };
type Saved = { rp_id: string; public_key: Uint8Array; algorithm: number; sign_count: number };

export class Passkeys {
  #store: Store;
  /** Challenges handed out and not yet used: one try each, then gone. */
  #challenges = new Map<string, { type: string; expires: number }>();

  constructor(store: Store) {
    this.#store = store;
    store.migrate('passkeys', [`
      CREATE TABLE passkeys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        rp_id TEXT NOT NULL,
        public_key BLOB NOT NULL,
        algorithm INTEGER NOT NULL,
        sign_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      ) STRICT;
    `]);
  }

  list(): Passkey[] {
    return this.#store.db.prepare('SELECT id, name, created_at AS createdAt, used_at AS usedAt FROM passkeys ORDER BY created_at').all() as Passkey[];
  }

  remove(id: string): void {
    this.#store.db.prepare('DELETE FROM passkeys WHERE id = ?').run(id);
  }

  /** What `navigator.credentials.create()` needs, with bytes in base64url. */
  creationOptions(origin: string) {
    return {
      challenge: this.#challenge('webauthn.create'),
      rp: { id: new URL(origin).hostname, name: 'Vantage' },
      user: { id: Buffer.from('vantage').toString('base64url'), name: 'vantage', displayName: 'Vantage' },
      pubKeyCredParams: [...ALGORITHMS.keys()].map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
      excludeCredentials: this.list().map(({ id }) => ({ type: 'public-key', id })),
      timeout: CHALLENGE_MS,
    };
  }

  /** What `navigator.credentials.get()` needs. No list of passkeys: the browser offers the ones it holds for this site. */
  requestOptions(origin: string) {
    return { challenge: this.#challenge('webauthn.get'), rpId: new URL(origin).hostname, userVerification: 'required', timeout: CHALLENGE_MS };
  }

  /** Saves a passkey the browser just made on `origin`. */
  register(origin: string, name: string, body: Record<string, unknown>): void {
    const clientData = bytes(body, 'clientData');
    const authData = bytes(body, 'authenticatorData');
    const { rpId, flags, signCount } = this.#check('webauthn.create', origin, clientData, authData);
    // After the 37 bytes every kind shares: the device model (16), the credential ID's length (2), the ID, then its key.
    const length = authData.length >= 55 ? authData.readUInt16BE(53) : 0;
    if (!(flags & AT) || !length || authData.length < 55 + length) throw new Error('The passkey came back incomplete. Try again.');
    const algorithm = Number(body.algorithm);
    let key: KeyObject | undefined;
    try {
      key = createPublicKey({ key: bytes(body, 'publicKey'), format: 'der', type: 'spki' });
    } catch {
      // Refused below.
    }
    if (!key || !ALGORITHMS.get(algorithm)?.fits(key)) throw new Error('This passkey uses a kind of key Vantage does not take. Try another device or password manager.');
    const { changes } = this.#store.db.prepare('INSERT OR IGNORE INTO passkeys VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(
      authData.subarray(55, 55 + length).toString('base64url'), name, rpId, key.export({ format: 'der', type: 'spki' }), algorithm, signCount, Date.now());
    if (!changes) throw new Error('This passkey is already saved.');
  }

  /** Returns only when the body is a genuine assertion, on `origin`, by a saved passkey. Throws otherwise. */
  signIn(origin: string, body: Record<string, unknown>): void {
    const clientData = bytes(body, 'clientData');
    const authData = bytes(body, 'authenticatorData');
    const signature = bytes(body, 'signature');
    const { rpId, signCount } = this.#check('webauthn.get', origin, clientData, authData);
    const id = String(body.id);
    const saved = this.#store.db.prepare('SELECT rp_id, public_key, algorithm, sign_count FROM passkeys WHERE id = ?').get(id) as Saved | undefined;
    if (!saved || saved.rp_id !== rpId) throw new Error('Vantage does not know this passkey. Sign in with the access token and code, then add it under Settings, Account.');
    const key = createPublicKey({ key: Buffer.from(saved.public_key), format: 'der', type: 'spki' });
    if (!verify(ALGORITHMS.get(saved.algorithm)!.hash, Buffer.concat([authData, sha256(clientData)]), key, signature)) throw new Error('That passkey did not work.');
    // Synced passkeys always count 0. One that counts and does not go up has been copied.
    if ((signCount || saved.sign_count) && signCount <= saved.sign_count) {
      throw new Error('This passkey may have been copied. Remove it under Settings, Account, and add it again.');
    }
    this.#store.db.prepare('UPDATE passkeys SET sign_count = ?, used_at = ? WHERE id = ?').run(signCount, Date.now(), id);
  }

  #challenge(type: string): string {
    const now = Date.now();
    // Anyone may ask for one to sign in, so the oldest go first and only so many are kept.
    for (const [key, { expires }] of this.#challenges) {
      if (expires > now && this.#challenges.size < MAX_CHALLENGES) break;
      this.#challenges.delete(key);
    }
    const challenge = randomBytes(32).toString('base64url');
    this.#challenges.set(challenge, { type, expires: now + CHALLENGE_MS });
    return challenge;
  }

  /** What both kinds share: our challenge, the page it ran on, and the device's word that the user was there and proved it. */
  #check(type: string, origin: string, clientData: Buffer, authData: Buffer) {
    let client: Record<string, unknown> = {};
    try {
      client = Object(JSON.parse(clientData.toString('utf8')));
    } catch {
      // Has no challenge, so it is refused below.
    }
    const challenge = String(client.challenge);
    const issued = this.#challenges.get(challenge);
    this.#challenges.delete(challenge);
    if (!issued || issued.expires < Date.now() || issued.type !== type || client.type !== type) throw new Error('This has expired or was already used. Try again.');
    if (client.origin !== origin || client.crossOrigin === true) throw new Error(`This passkey was used on another site, not ${origin}.`);
    const rpId = new URL(origin).hostname;
    if (authData.length < 37 || !authData.subarray(0, 32).equals(sha256(rpId))) throw new Error('This passkey belongs to another site.');
    const flags = authData[32]!;
    if ((flags & (UP | UV)) !== (UP | UV)) throw new Error('Your device did not check that it was you. Use a passkey that asks for your fingerprint, face or PIN.');
    return { rpId, flags, signCount: authData.readUInt32BE(33) };
  }
}
