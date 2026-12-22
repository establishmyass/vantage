import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import type { Plugin } from '../plugins.ts';
import type { Store } from '../store.ts';

// Reading the web without a browser: search, then pages as Markdown, which models read well and which is short.

export type SearchResult = { title: string; url: string; snippet: string };

const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 5_000_000;
const DEFAULT_CHARACTERS = 20_000;

/** DuckDuckGo sends results through a redirect. The real address rides along in `uddg`. */
function unwrapDuck(href: string): string {
  const url = URL.parse(href, 'https://duckduckgo.com');
  const real = url?.hostname.endsWith('duckduckgo.com') ? url.searchParams.get('uddg') : null;
  return real && URL.canParse(real) ? real : href;
}

export function parseDuck(html: string): SearchResult[] {
  const { document } = parseHTML(html);
  return [...document.querySelectorAll('.result:not(.result--ad)')].flatMap((item) => {
    const link = item.querySelector('a.result__a');
    const href = link?.getAttribute('href');
    if (!link || !href) return [];
    return [{ title: link.textContent.trim(), url: unwrapDuck(href), snippet: (item.querySelector('.result__snippet')?.textContent ?? '').replace(/\s+/g, ' ').trim() }];
  });
}

/** Asked in quick succession, DuckDuckGo turns a server away. So searches wait for each other, with a pause between them. Once turned away, they leave it alone for a while. */
export const PACE = { gapMs: 3000, restMs: 15_000, closedMs: 600_000 };
let turn: Promise<void> = Promise.resolve();
let closedUntil = 0;
const TURNED_AWAY = 'The search page is turning this server away for now, and searches stay off for up to ten minutes so that it lets go. Go on without search: open sites you know with web_fetch or in the browser. Do not work around it through other search sites. For the user: a Brave Search key, under Settings, Tools, makes search dependable.';

async function inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const before = turn;
  const { promise, resolve } = Promise.withResolvers<void>();
  turn = promise;
  await before;
  try {
    signal.throwIfAborted();
    return await work();
  } finally {
    setTimeout(resolve, signal.aborted ? 0 : PACE.gapMs);
  }
}

// shortcut: keyless search reads a results page, which can change or turn a server away; a Brave key is the steady path.
async function searchDuck(query: string, count: number, signal: AbortSignal): Promise<SearchResult[]> {
  const url = `https://html.duckduckgo.com/html/?${new URLSearchParams({ q: query })}`;
  if (Date.now() < closedUntil) throw new Error(TURNED_AWAY);
  return inTurn(signal, async () => {
    if (Date.now() < closedUntil) throw new Error(TURNED_AWAY);
    for (let tries = 0; ; tries++) {
      const response = await fetch(url, { headers: { 'user-agent': BROWSER, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
      // It answers 202 with a puzzle for people when it wants a pause. That is respected, not solved.
      const page = await response.text();
      const results = response.status === 200 ? parseDuck(page) : [];
      if (results.length) return results.slice(0, count);
      if (response.status === 200 && /class="[^"]*no-results/.test(page)) return [];
      if (tries) {
        closedUntil = Date.now() + PACE.closedMs;
        throw new Error(TURNED_AWAY);
      }
      await sleep(PACE.restMs, undefined, { signal });
    }
  });
}

async function searchBrave(query: string, count: number, key: string, signal: AbortSignal): Promise<SearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count) })}`;
  const response = await fetch(url, { headers: { accept: 'application/json', 'x-subscription-token': key }, signal });
  if (!response.ok) throw new Error(`Brave Search answered ${response.status}${response.status === 401 || response.status === 422 ? ': check the key under Settings, Tools' : ''}.`);
  const body = await response.json() as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
  const plain = (text = '') => text.replace(/<[^>]+>/g, '').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return (body.web?.results ?? []).map((item) => ({ title: plain(item.title), url: item.url ?? '', snippet: plain(item.description) }));
}

const NOTHING_READABLE = '(Nothing readable came with this page. It probably builds its content with JavaScript, so open it in the browser, with the browser add-on or with screen_look and screen_act. Do not dig through its scripts.)';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
turndown.remove(['script', 'style', 'noscript', 'iframe', 'form', 'button']);
// Pictures cost tokens and say little as text. Their description stays.
turndown.addRule('images', {
  filter: 'img',
  replacement: (_content, node) => {
    const alt = (node as unknown as { getAttribute(name: string): string | null }).getAttribute('alt');
    return alt ? `[image: ${alt}]` : '';
  },
});

/** The readable part of a page as Markdown, with links made absolute so they can be followed. */
export function readable(html: string, address: string): { title: string; markdown: string } {
  const { document } = parseHTML(html);
  for (const link of document.querySelectorAll('a[href]')) {
    const absolute = URL.parse(link.getAttribute('href')!, address);
    if (absolute) link.setAttribute('href', absolute.href);
  }
  const title = document.querySelector('title')?.textContent.trim() ?? '';
  const article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0]).parse();
  const body = article?.content ?? document.body?.innerHTML ?? html;
  return { title: article?.title || title, markdown: turndown.turndown(body).replace(/\n{3,}/g, '\n\n').trim() };
}

async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_BYTES) throw new Error(`The page is ${Math.round(declared / 1e6)} MB, more than the 5 MB this reads. Download it with the shell instead.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('The page is more than the 5 MB this reads. Download it with the shell instead.');
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** This server, its containers and the network it sits in. web_fetch runs without asking, so it stays out of them. */
const PRIVATE = new BlockList();
for (const [network, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) PRIVATE.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(network, bits, 'ipv6');

/** shortcut: checks the address before connecting, so a name that resolves differently a moment later slips past; pin the address in the connection if that matters. */
async function publicOnly(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  for (const { address, family } of addresses) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (mapped ? PRIVATE.check(mapped, 'ipv4') : PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4')) {
      throw new Error(`${url.host} is on this server or its private network, which web_fetch does not open. Use the shell for it.`);
    }
  }
}

export async function fetchPage(address: string, signal: AbortSignal, privateToo = false): Promise<{ title: string; url: string; text: string }> {
  const within = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  let url = new URL(address);
  let response: Response;
  // Redirects are followed by hand, so each address on the way is checked.
  for (let hops = 0; ; hops++) {
    if (!privateToo) await publicOnly(url);
    response = await fetch(url, {
      redirect: 'manual', signal: within,
      headers: { 'user-agent': BROWSER, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-language': 'en-US,en;q=0.9' },
    });
    const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!next) break;
    await response.body?.cancel();
    if (hops === 5) throw new Error('The page redirects more than five times.');
    url = new URL(next, url);
  }
  if (response.status === 403 || response.status === 429) {
    throw new Error(`The site turned this request away (${response.status}). Many sites that block scripts let a real browser through: use the browser add-on if it is there, or curl in the shell.`);
  }
  if (!response.ok) throw new Error(`The page answered ${response.status} ${response.statusText}.`);
  const type = response.headers.get('content-type') ?? '';
  if (!/html|text|json|xml|javascript/.test(type) && type) {
    await response.body?.cancel();
    throw new Error(`This is a ${type.split(';')[0]} file, which is not shown as text. Download it with the shell (curl -o) to work with it.${type.includes('pdf') ? ' Then read it with pdftotext -layout.' : ''}`);
  }
  const body = await readBody(response);
  if (!/html/.test(type) && !/^\s*<(!doctype html|html)/i.test(body)) return { title: '', url: url.href, text: body };
  const { title, markdown } = readable(body, url.href);
  return { title, url: url.href, text: markdown };
}

export const web: Plugin = {
  name: 'web',
  setup({ store, setTools }) {
    setTools([
      {
        name: 'web_search',
        kernelOnly: true,
        safe: true,
        description: 'Search the web. Gives titles, addresses and snippets. Read a result in full with web_fetch. Use plain words: operators such as site: can return unrelated results. Search again with other words when the first results miss.',
        input: {
          type: 'object', additionalProperties: false, required: ['query'],
          properties: {
            query: { type: 'string', minLength: 1, maxLength: 400 },
            count: { type: 'integer', minimum: 1, maximum: 20, description: 'How many results. Default 8' },
          },
        },
        async run({ query, count = 8 }: { query: string; count?: number }, { signal }) {
          const key = braveKey(store);
          const results = key ? await searchBrave(query, count, key, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])) : await searchDuck(query, count, signal);
          if (!results.length) return 'No results.';
          return results.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`).join('\n');
        },
      },
      {
        name: 'web_fetch',
        kernelOnly: true,
        safe: true,
        description: 'Read a web page as Markdown, or a text or JSON file as it is. Pages that need a login, a click or JavaScript to show their content need the browser instead, if it is added. Long pages come in parts: ask for the next part with `start`.',
        input: {
          type: 'object', additionalProperties: false, required: ['url'],
          properties: {
            url: { type: 'string', pattern: '^https?://' },
            start: { type: 'integer', minimum: 0, description: 'Character to start from, for the next part of a long page. Default 0' },
            max_characters: { type: 'integer', minimum: 1000, maximum: 100_000, description: `Default ${DEFAULT_CHARACTERS}` },
          },
        },
        async run({ url, start = 0, max_characters = DEFAULT_CHARACTERS }: { url: string; start?: number; max_characters?: number }, { signal }) {
          const page = await fetchPage(url, signal);
          const part = page.text.slice(start, start + max_characters);
          const end = start + part.length;
          const more = end < page.text.length ? `\n\n[Characters ${start}–${end} of ${page.text.length}. For more, call again with start: ${end}.]` : '';
          return `${page.title ? `# ${page.title}\n` : ''}${page.url}\n\n${part || NOTHING_READABLE}${more}`;
        },
      },
    ]);
  },
};

export const braveKey = (store: Store): string | undefined => store.secret('brave_search') || undefined;

/** One real search, so a wrong key shows up when it is saved. */
export const checkBraveKey = async (key: string): Promise<void> => void await searchBrave('vantage', 1, key, AbortSignal.timeout(TIMEOUT_MS));
