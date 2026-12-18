import { join } from 'node:path';
import { BROWSER_ENDPOINT } from './browser.ts';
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
    // The address is a key to the browser, so it goes in the environment, which other users cannot read.
    config: () => ({ command: 'node', args: [PLAYWRIGHT, '--image-responses', 'omit', '--output-dir', 'downloads'], env: { PLAYWRIGHT_MCP_CDP_ENDPOINT: BROWSER_ENDPOINT } }),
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
  linear: {
    label: 'Linear',
    about: 'Issues, projects and cycles in Linear. You sign in to Linear once, and the bot works with what you allow there.',
    fields: [],
    config: () => ({ url: 'https://mcp.linear.app/mcp' }),
  },
  notion: {
    label: 'Notion',
    about: 'Search, read and write pages and databases in your Notion workspace. You sign in to Notion and pick what it may see.',
    fields: [],
    config: () => ({ url: 'https://mcp.notion.com/mcp' }),
  },
  sentry: {
    label: 'Sentry',
    about: 'Errors, issues, traces and releases in Sentry, to find out what broke and why. You sign in to Sentry once.',
    fields: [],
    config: () => ({ url: 'https://mcp.sentry.dev/mcp' }),
  },
  vercel: {
    label: 'Vercel',
    about: 'Projects, deployments and their logs on Vercel. You sign in to Vercel once.',
    fields: [],
    config: () => ({ url: 'https://mcp.vercel.com/' }),
  },
  supabase: {
    label: 'Supabase',
    about: 'Projects, tables, SQL, edge functions and logs on Supabase. You sign in to Supabase once.',
    fields: [],
    config: () => ({ url: 'https://mcp.supabase.com/mcp' }),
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

/** An app's MCP address, added by hand. If the app asks for a sign-in, Settings offers one once it connects. */
export function addConnector(json: string, name: string, address: string, clientId = '', clientSecret = ''): string {
  const servers = parseMcpConfig(json);
  if (name in servers) throw new Error(`There is already one named "${name}".`);
  if (!URL.canParse(address) || new URL(address).protocol !== 'https:') throw new Error('Enter the app’s MCP address, starting with https://.');
  if (clientSecret && !clientId) throw new Error('A client secret goes with a client ID.');
  const oauth = clientId ? { clientId, ...(clientSecret ? { clientSecret } : {}) } : undefined;
  const config = JSON.stringify({ mcpServers: { ...servers, [name]: { url: new URL(address).href, ...(oauth ? { oauth } : {}) } } }, null, 2);
  parseMcpConfig(config);
  return config;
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

/**
 * The browser add-on once started its own browser that forgot everything, and later joined the shared one at a port
 * any program could reach. It now joins the shared one at its private address.
 */
export function upgradeAddons(json: string): string {
  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json;
  }
  const browser = parsed?.mcpServers?.browser;
  if (browser?.args?.[0] !== PLAYWRIGHT || !browser.args.some((arg: unknown) => arg === '--isolated' || arg === 'http://127.0.0.1:9222')) return json;
  parsed.mcpServers.browser = ADDONS.browser!.config({});
  return JSON.stringify(parsed, null, 2);
}
