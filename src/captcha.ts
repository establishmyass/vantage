import { setTimeout as sleep } from 'node:timers/promises';
import type { Browser } from './browser.ts';
import { errorText } from './log.ts';
import type { Plugin } from './plugins.ts';
import type { Store } from './store.ts';

/**
 * CAPTCHAs answered by a solving service the user picks, so the bot need not hand the browser over for each one. The
 * three services share one JSON API: createTask, then getTaskResult until the answer is ready. None of them lists
 * hCaptcha any more, so that one still goes to the user.
 */

type Kind = 'recaptcha' | 'recaptcha3' | 'turnstile';
type Service = { label: string; url: string; tasks: Record<Kind, string> };
export type CaptchaSetup = { service: string; key: string };
/** What the page holds, as the script below finds it. */
type Found = { kind: Kind | 'hcaptcha' | 'enterprise'; sitekey: string; url: string; invisible?: boolean; action?: string };

export const SERVICES: Record<string, Service> = {
  '2captcha': { label: '2Captcha', url: 'https://api.2captcha.com', tasks: { recaptcha: 'RecaptchaV2TaskProxyless', recaptcha3: 'RecaptchaV3TaskProxyless', turnstile: 'TurnstileTaskProxyless' } },
  capsolver: { label: 'CapSolver', url: 'https://api.capsolver.com', tasks: { recaptcha: 'ReCaptchaV2TaskProxyLess', recaptcha3: 'ReCaptchaV3TaskProxyLess', turnstile: 'AntiTurnstileTaskProxyLess' } },
  anticaptcha: { label: 'Anti-Captcha', url: 'https://api.anti-captcha.com', tasks: { recaptcha: 'RecaptchaV2TaskProxyless', recaptcha3: 'RecaptchaV3TaskProxyless', turnstile: 'TurnstileTaskProxyless' } },
};

const NAMES: Record<Found['kind'], string> = {
  recaptcha: 'reCAPTCHA', recaptcha3: 'reCAPTCHA v3', turnstile: 'Cloudflare Turnstile', hcaptcha: 'hCaptcha', enterprise: 'reCAPTCHA Enterprise',
};

const HAND_OVER = 'Hand the browser to the user with browser_handoff.';
const HELD = 'The user has taken control of the browser. Leave it to them, and try again once they hand it back.';

export const captchaSetup = (store: Store): CaptchaSetup | undefined => JSON.parse(store.secret('captcha') || 'null') ?? undefined;

/** The settings page sees which service, never the key. */
export const captchaView = (store: Store) => ({
  service: captchaSetup(store)?.service ?? null,
  services: Object.entries(SERVICES).map(([id, { label }]) => ({ id, label })),
});

/** One request to the service. Anything but a clean answer becomes an error that names the service's reason. */
async function ask({ service, key }: CaptchaSetup, method: string, body: object, signal: AbortSignal): Promise<any> {
  const { label, url } = SERVICES[service]!;
  const response = await fetch(`${url}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientKey: key, ...body }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const reply = await response.json().catch(() => ({})) as { errorId?: number; errorCode?: string; errorDescription?: string };
  if (!response.ok || reply.errorId) {
    const reason = [reply.errorCode, reply.errorDescription].filter(Boolean).join(': ') || `status ${response.status}`;
    throw new Error(`${label} said ${reason}.`);
  }
  return reply;
}

/** Saves the service after checking the key against its balance, which is returned. */
export async function saveCaptcha(store: Store, change: { service?: string; key?: string }): Promise<number | undefined> {
  const saved = captchaSetup(store);
  const service = change.service ?? saved?.service ?? '';
  if (!Object.hasOwn(SERVICES, service)) throw new Error(`Pick one of ${Object.values(SERVICES).map((item) => item.label).join(', ')}.`);
  const key = change.key?.trim() || (saved?.service === service ? saved.key : '');
  if (!key) throw new Error(`Paste the API key from your ${SERVICES[service]!.label} account.`);
  const { balance } = await ask({ service, key }, 'getBalance', {}, AbortSignal.timeout(30_000));
  store.setSecret('captcha', JSON.stringify({ service, key }));
  return typeof balance === 'number' ? balance : undefined;
}

// Both scripts run in the page, so they are plain JavaScript in strings.
const FIND = `(() => {
  const param = (src, name) => { const url = URL.parse(src, location.href); return url && (url.searchParams.get(name) || new URLSearchParams(url.hash.slice(1)).get(name)); };
  const frame = (part) => [...document.querySelectorAll('iframe')].find((item) => item.src.includes(part));
  const enterprise = !!document.querySelector('script[src*="/recaptcha/enterprise"], iframe[src*="/recaptcha/enterprise/"]');
  const found = (kind, sitekey, extra) => sitekey ? { kind: enterprise && kind.startsWith('recaptcha') ? 'enterprise' : kind, sitekey, url: location.href, ...extra } : null;
  const widget = document.querySelector('[data-sitekey]');
  if (widget) {
    const kind = widget.matches('.cf-turnstile, [class*=turnstile]') ? 'turnstile' : widget.matches('.h-captcha, [class*=hcaptcha]') ? 'hcaptcha' : 'recaptcha';
    return found(kind, widget.dataset.sitekey, { invisible: widget.dataset.size === 'invisible', action: kind === 'turnstile' ? widget.dataset.action : undefined });
  }
  const turnstile = frame('challenges.cloudflare.com');
  if (turnstile) return found('turnstile', turnstile.src.match(/0x[\\w-]{16,}/)?.[0]);
  const hcaptcha = frame('hcaptcha.com');
  if (hcaptcha) return found('hcaptcha', param(hcaptcha.src, 'sitekey'));
  const v3 = document.querySelector('script[src*="/recaptcha/"][src*="render="]');
  const render = v3 && param(v3.src, 'render');
  if (render && render !== 'explicit') return found('recaptcha3', render);
  const anchor = frame('/recaptcha/api2/anchor') || frame('/recaptcha/enterprise/anchor');
  return anchor ? found('recaptcha', param(anchor.src, 'k'), { invisible: param(anchor.src, 'size') === 'invisible' }) : null;
})()`;

const PUT = `((kind, token) => {
  const fields = [...document.querySelectorAll(kind === 'turnstile' ? '[name="cf-turnstile-response"]' : '[name="g-recaptcha-response"]')];
  for (const field of fields) field.value = token;
  // v3 has no widget: the page asks for an answer when it sends, and now gets this one.
  if (kind === 'recaptcha3' && window.grecaptcha) grecaptcha.execute = () => Promise.resolve(token);
  const callbacks = new Map();
  const add = (callback) => {
    const run = typeof callback === 'function' ? callback : window[callback];
    if (typeof run === 'function') callbacks.set(run, typeof callback === 'string' ? callback : run.name || 'its callback');
  };
  add(document.querySelector('[data-sitekey]')?.dataset.callback);
  // A widget drawn from a script keeps its callback in reCAPTCHA's own settings.
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) return;
    seen.add(node);
    try {
      if ('sitekey' in node && 'callback' in node) add(node.callback);
      for (const value of Object.values(node)) walk(value, depth + 1);
    } catch {
      // A window from another site, which may not be looked into.
    }
  };
  if (kind === 'recaptcha') walk(window.___grecaptcha_cfg?.clients, 0);
  for (const run of callbacks.keys()) run(token);
  return { fields: fields.length, ran: [...callbacks.values()] };
})`;

/** Has the service solve what the page holds, and returns the answer. */
async function solve(setup: CaptchaSetup, found: Found, kind: Kind, signal: AbortSignal, { pollMs, timeoutMs }: { pollMs: number; timeoutMs: number }): Promise<string> {
  const { label, tasks } = SERVICES[setup.service]!;
  const task = {
    type: tasks[kind], websiteURL: found.url, websiteKey: found.sitekey,
    ...(found.invisible && { isInvisible: true }),
    ...(kind === 'recaptcha3' && { minScore: 0.7 }),
    ...(found.action && (setup.service === 'capsolver' ? { metadata: { action: found.action } } : { action: found.action })),
  };
  const { taskId } = await ask(setup, 'createTask', { task }, signal);
  if (!taskId) throw new Error(`${label} did not take the task.`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`${label} did not solve it in time.`);
    await sleep(pollMs, undefined, { signal });
    const { status, solution } = await ask(setup, 'getTaskResult', { taskId }, signal);
    if (status !== 'ready') continue;
    const token = solution?.gRecaptchaResponse ?? solution?.token;
    if (typeof token !== 'string' || !token) throw new Error(`${label} answered without a solution.`);
    return token;
  }
}

/** Gives the bot `browser_captcha`, which finds the CAPTCHA on the browser's page, has the service solve it and puts the answer in. */
export const captchaTools = (browser: Pick<Browser, 'holder' | 'evaluate'>, timing = { pollMs: 5000, timeoutMs: 180_000 }): Plugin => ({
  name: 'captcha',
  setup({ store, setTools }) {
    setTools([{
      name: 'browser_captcha',
      description: 'Solve the CAPTCHA on the browser’s current page through the solving service the user set up: reCAPTCHA v2 and v3 and Cloudflare Turnstile. It finds it, gets the answer from the service, puts it in the page and runs the page’s own callback. It can take a few minutes. Take a new snapshot afterwards. If it says it cannot, hand the browser to the user with browser_handoff.',
      input: { type: 'object', additionalProperties: false, properties: {} },
      async run(_, { signal }) {
        // Asked again after the wait for the service, as the user may have taken the browser meanwhile.
        const held = () => browser.holder === 'user';
        if (held()) return HELD;
        const setup = captchaSetup(store);
        if (!setup) return `No CAPTCHA solving service is set up, so this one cannot be solved here. ${HAND_OVER} The user can set one up under Settings, Tools.`;
        const found = await browser.evaluate(FIND) as Found | null;
        if (!found?.sitekey) return `Found no CAPTCHA with a site key on this page. Take a snapshot to check. If one is there, it is a kind this tool cannot solve. ${HAND_OVER}`;
        const { kind } = found;
        if (kind === 'hcaptcha' || kind === 'enterprise') return `This page has ${NAMES[kind]}, which the solving services do not take. ${HAND_OVER}`;
        const token = await solve(setup, found, kind, signal, timing).catch((error) => { throw new Error(`${errorText(error)} ${HAND_OVER}`); });
        if (held()) return HELD;
        const solved = `${SERVICES[setup.service]!.label} solved the ${NAMES[kind]}.`;
        const put = await browser.evaluate(`${PUT}(${JSON.stringify(kind)}, ${JSON.stringify(token)})`).catch((error) => {
          throw new Error(`${solved} But the page failed as it took the answer: ${errorText(error)} Take a new snapshot.`);
        }) as { fields: number; ran: string[] };
        if (kind === 'recaptcha3') return `${solved} The page gets the answer the next time it checks, so go on, such as by sending the form. Take a new snapshot to see how it went.`;
        const done = [put.fields && `put the answer in ${put.fields === 1 ? 'its field' : `${put.fields} fields`}`, put.ran.length && `ran ${put.ran.join(', ')}`].filter(Boolean);
        if (!done.length) return `${solved} But the page has no field for the answer and no callback, so it may not take it. Take a new snapshot. If it still asks, hand the browser to the user with browser_handoff.`;
        return `${solved} It ${done.join(' and ')}. Take a new snapshot to see where the page is now.`;
      },
    }]);
  },
});
