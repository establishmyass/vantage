import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** A secret comes from a mounted file (production) or an environment variable (development). */
function secret(name: string): string {
  const file = process.env[`${name}_FILE`];
  const value = (file ? readFileSync(file, 'utf8') : (process.env[name] ?? '')).trim();
  if (value.length < 32) throw new Error(`${name} must be set to at least 32 characters (try: openssl rand -hex 32)`);
  return value;
}

export type Config = {
  dataDir: string;
  host: string;
  port: number;
  accessToken: string;
  masterKey: string;
  /** Where the browser reaches us, such as https://example.com. Empty when unknown. */
  origin: string;
  /** True when the browser reaches us over HTTPS, so cookies can be marked Secure. */
  secureCookies: boolean;
};

export function loadConfig(): Config {
  const dataDir = resolve(process.env.VANTAGE_DATA ?? 'data');
  const origin = process.env.VANTAGE_ORIGIN ?? '';
  mkdirSync(dataDir, { recursive: true });
  return {
    dataDir,
    host: process.env.VANTAGE_HOST ?? '127.0.0.1',
    port: Number(process.env.VANTAGE_PORT ?? 8787),
    accessToken: secret('VANTAGE_ACCESS_TOKEN'),
    masterKey: secret('VANTAGE_MASTER_KEY'),
    origin,
    secureCookies: origin.startsWith('https://'),
  };
}
