import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';

// Second factor for signing in: time-based codes (RFC 6238) and one-time recovery codes.

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_S = 30;
const DAY = 86_400_000;
const RECOVERY_CODES = 10;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function base32(bytes: Buffer): string {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? []).map((chunk) => BASE32[parseInt(chunk.padEnd(5, '0'), 2)]).join('');
}

function unbase32(text: string): Buffer {
  const bits = [...text.toUpperCase().replace(/[^A-Z2-7]/g, '')].map((char) => BASE32.indexOf(char).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

/** The code for one step. Sign-in here uses the defaults. Other sites' keys may ask for more digits or another hash. */
export function totp(secret: string, step: number, digits = 6, algorithm = 'sha1'): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(algorithm, unbase32(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_S);

export type Enrollment = { secret: string; uri: string; recovery: string[] };

export class TwoFactor {
  #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  /** `off` is only ever chosen on the server, by whoever can run setup.ts there. Until then signing in is refused. */
  get state(): 'unset' | 'on' | 'off' {
    return this.#store.secret('totp') ? 'on' : this.#store.setting('two_factor') === 'off' ? 'off' : 'unset';
  }

  /** From now on the access token alone signs in. The key and the recovery codes are gone, so turning it on again makes new ones. */
  turnOff(): void {
    this.#store.transaction(() => {
      this.#store.deleteSecret('totp');
      this.#store.setSetting('recovery_codes', '[]');
      this.#store.setSetting('two_factor', 'off');
    });
  }

  recoveryLeft(): number {
    return (JSON.parse(this.#store.setting('recovery_codes') ?? '[]') as string[]).length;
  }

  /** A new secret and new recovery codes. The old ones stop working. Shown once, never stored in the clear. */
  enroll(label: string): Enrollment {
    const secret = base32(randomBytes(20));
    const recovery = Array.from({ length: RECOVERY_CODES }, () => base32(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join('-'));
    this.#store.transaction(() => {
      this.#store.setSecret('totp', secret);
      this.#store.setSetting('recovery_codes', JSON.stringify(recovery.map(hash)));
      this.#store.setSetting('totp_step', '0');
      this.#store.setSetting('two_factor', 'on');
      // Every browser signs in again with the new key, including any signed in before there was one.
      this.#store.db.exec('DELETE FROM logins');
    });
    const name = encodeURIComponent(`Vantage:${label}`);
    return { secret, uri: `otpauth://totp/${name}?secret=${secret}&issuer=Vantage&algorithm=SHA1&digits=6&period=${STEP_S}`, recovery };
  }

  /** A code from the authenticator app, a step either side to allow for clock drift, each used once. Or a recovery code. */
  verify(code: string, now = Date.now()): boolean {
    const secret = this.#store.secret('totp');
    if (!secret) return false;
    const digits = code.replace(/\s/g, '');
    if (/^\d{6}$/.test(digits)) {
      const used = Number(this.#store.setting('totp_step') ?? 0);
      const step = [-1, 0, 1].map((offset) => stepAt(now) + offset)
        .find((candidate) => candidate > used && timingSafeEqual(Buffer.from(totp(secret, candidate)), Buffer.from(digits)));
      if (step === undefined) return false;
      this.#store.setSetting('totp_step', String(step));
      return true;
    }
    const codes = JSON.parse(this.#store.setting('recovery_codes') ?? '[]') as string[];
    const given = hash(code.trim().toLowerCase());
    if (!codes.includes(given)) return false;
    this.#store.setSetting('recovery_codes', JSON.stringify(codes.filter((item) => item !== given)));
    return true;
  }
}

/**
 * Slows down guessing: five free tries per key, then 1, 2, 4… minutes between tries, up to a day. A key is an address,
 * or the access token itself once someone has it but not the code. In memory only, as a restart is not in an
 * attacker's hands.
 */
export class Throttle {
  #failures = new Map<string, { count: number; at: number }>();
  #now: () => number;

  constructor(now = Date.now) {
    this.#now = now;
  }

  /** Milliseconds to wait before this key may try again, or zero. */
  wait(key: string): number {
    const failure = this.#failures.get(key);
    if (!failure || failure.count < 5) return 0;
    return Math.max(0, failure.at + Math.min(60_000 * 2 ** (failure.count - 5), DAY) - this.#now());
  }

  fail(key: string): void {
    const now = this.#now();
    const last = this.#failures.get(key);
    this.#failures.set(key, { count: last && now - last.at < DAY ? last.count + 1 : 1, at: now });
    if (this.#failures.size > 10_000) this.#failures.delete(this.#failures.keys().next().value!);
  }

  succeed(key: string): void {
    this.#failures.delete(key);
  }
}
