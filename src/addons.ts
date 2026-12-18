import { join } from 'node:path';
import { CDP_ADDRESS } from './browser.ts';
import { parseMcpConfig } from './plugins/mcp.ts';

// Tools worth having that already exist as MCP servers, set up with a form instead of JSON.
// Each becomes an ordinary entry in the MCP configuration, which stays the one place they live.

type Field = { key: string; label: string; secret?: boolean };
type Addon = { label: string; about: string; fields: Field[]; config: (values: Record<string, string>) => object };

const PLAYWRIGHT = join(import.meta.dirname, '../node_modules/@playwright/mcp/cli.js');

export const ADDONS: Record<string, Addon> = {
  browser: {
    label: 'Browser',
    about: 'A real Chromium that opens pages, clicks, types and fills in forms, for sites that need JavaScript or a login. It keeps its logins, you can watch it live, and you can take control for a password or a code. It comes with Vantage and needs no key.',
    fields: [],
    config: () => ({ command: 'node', args: [PLAYWRIGHT, '--cdp-endpoint', CDP_ADDRESS, '--image-responses', 'omit', '--output-dir', 'downloads'] }),
  },
  trading: {
    label: 'Stock trading (Alpaca)',
    about: 'Prices, positions and orders through Alpaca. It trades with play money until you change ALPACA_PAPER_TRADE in the configuration below. Keys come from the Alpaca dashboard.',
    fields: [{ key: 'key', label: 'API key ID' }, { key: 'secret', label: 'Secret key', secret: true }],
    config: ({ key, secret }) => ({ command: 'uvx', args: ['alpaca-mcp-server'], env: { ALPACA_API_KEY: key!, ALPACA_SECRET_KEY: secret!, ALPACA_PAPER_TRADE: 'true' } }),
  },
  stripe: {
    label: 'Payments (Stripe)',
    about: 'Products, prices, payment links, customers and refunds. Use a restricted key with the agent tag and only the access it needs.',
    fields: [{ key: 'key', label: 'Restricted key', secret: true }],
    config: ({ key }) => ({ url: 'https://mcp.stripe.com', headers: { Authorization: `Bearer ${key}` } }),
  },
  github: {
    label: 'GitHub',
    about: 'Repositories, issues, pull requests and releases. Give the token only the access it needs.',
    fields: [{ key: 'token', label: 'Personal access token', secret: true }],
    config: ({ token }) => ({ url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${token}` } }),
  },
};

/** The MCP configuration with `id` added, its fields checked. */
export function addAddon(json: string, id: string, values: Record<string, unknown>): string {
  const addon = ADDONS[id];
  if (!addon) throw new Error(`There is no add-on named "${id}".`);
  const filled: Record<string, string> = {};
  for (const field of addon.fields) {
    const value = typeof values[field.key] === 'string' ? (values[field.key] as string).trim() : '';
    if (!value) throw new Error(`"${field.label}" is required.`);
    filled[field.key] = value;
  }
  const servers = parseMcpConfig(json);
  return JSON.stringify({ mcpServers: { ...servers, [id]: addon.config(filled) } }, null, 2);
}

export function removeAddon(json: string, id: string): string {
  const { [id]: _, ...rest } = parseMcpConfig(json);
  return JSON.stringify({ mcpServers: rest }, null, 2);
}

/** What the settings page shows: each add-on and whether it is in use, never its keys. */
export function addonsView(json: string) {
  const servers = parseMcpConfig(json);
  return Object.entries(ADDONS).map(([id, addon]) => ({
    id, label: addon.label, about: addon.about, added: id in servers,
    fields: addon.fields.map(({ key, label, secret }) => ({ key, label, secret: !!secret })),
  }));
}

/** The browser add-on once started its own browser that forgot everything. It now joins the one the user can watch. */
export function upgradeAddons(json: string): string {
  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json;
  }
  const browser = parsed?.mcpServers?.browser;
  if (browser?.args?.[0] !== PLAYWRIGHT || !browser.args.includes('--isolated')) return json;
  parsed.mcpServers.browser = ADDONS.browser!.config({});
  return JSON.stringify(parsed, null, 2);
}
