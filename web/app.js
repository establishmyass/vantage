import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';
import { face, looksOf, MARK } from '/faces.js';

// Signing in with ChatGPT returns to 127.0.0.1, and cookies do not cross from localhost, so use one name throughout.
if (location.hostname === 'localhost') location.replace(location.href.replace('//localhost', '//127.0.0.1'));

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child !== undefined && child !== null && child !== false));
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

async function api(method, path, body) {
  const response = await fetch(`/api${path}`, {
    method,
    ...(method !== 'GET' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401 && !path.startsWith('/login')) showLogin();
  if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
  return result;
}

const fileUrl = (path) => `/api/files/${path.split('/').map(encodeURIComponent).join('/')}`;

// Model output is untrusted: it may quote a hostile web page.
const CLEAN = { FORBID_TAGS: ['img', 'picture', 'video', 'audio', 'source', 'svg', 'math', 'style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style', 'class', 'id'] };
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

function prose(text) {
  const node = el('div', { className: 'prose' });
  node.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), CLEAN);
  for (const block of node.querySelectorAll('pre')) {
    const copy = el('button', { type: 'button', className: 'text-button', textContent: 'Copy' });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(block.querySelector('code')?.textContent ?? '');
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    };
    block.append(copy);
  }
  return node;
}

// State

let state;
let sessions = [];
let current = null;
let running = false;
let source;
let live;
let approvals = [];
let tasks = [];
let nextMode;
/** The bot and model the next new chat starts with, once the user picks them. */
let nextBot;
let nextModel;
let nextEffort;
const modelLists = new Map();

const currentSession = () => sessions.find((session) => session.id === current);
/** A chat's bot, or the one a new chat would go to: the first, unless the user picks another. */
const botOf = (session) => state.bots.find((bot) => bot.id === (session ? session.botId : nextBot)) ?? state.bots[0];
const faceOf = (bot, size, mood) => face(looksOf(state.bots).get(bot.id), size, mood);
const waitsForYou = (id) => approvals.some((item) => item.sessionId === id);
const moodOf = (session) => (waitsForYou(session.id) ? 'waiting' : session.running ? 'working' : 'idle');
/** How things stand over all chats. */
const moodOfAll = () => (approvals.length ? 'waiting' : sessions.some((session) => session.running) ? 'working' : 'asleep');
const readyAgents = () => state.agents.filter((agent) => agent.state === 'ready');
const canChat = () => state.connections.length > 0 || readyAgents().length > 0;

const MODES = {
  ask: ['Ask before you go', 'Every action waits for your yes. Subscription agents may look at files without asking.'],
  auto: ['Approve for me', 'A model checks each action against what you asked for. Safe ones go ahead, and you decide the rest.'],
  full: ['Full access', 'Nothing waits. The bot still asks when a decision is yours to make.'],
};

// Times that move on by themselves

function span(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [d, h, m] = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}
const clock = (kind, at) => el('time', { [`data-${kind}`]: at, textContent: span(kind === 'since' ? Date.now() - at : at - Date.now()) });
setInterval(() => {
  for (const node of document.querySelectorAll('[data-since]')) node.textContent = span(Date.now() - node.dataset.since);
  for (const node of document.querySelectorAll('[data-until]')) node.textContent = span(node.dataset.until - Date.now());
}, 1000);

// Signing in

$('login-face').append(face(MARK, 88));
/** Nobody looks while you fill in the token. */
$('token').oninput = () => { $('login-face').firstChild.dataset.mood = $('token').value ? 'asleep' : 'idle'; };

function showLogin() {
  source?.close();
  $('settings').close();
  $('app').hidden = true;
  $('login').hidden = false;
  $('token').focus();
  api('GET', '/login').then(({ twoStep }) => {
    for (const id of ['code', 'code-label', 'use-recovery']) $(id).hidden = !twoStep;
    $('code').required = twoStep;
  }, () => {});
}

$('use-recovery').onclick = () => {
  Object.assign($('code'), { inputMode: 'text', placeholder: 'xxxx-xxxx-xxxx-xxxx', value: '' });
  $('code-label').textContent = 'Recovery code';
  $('use-recovery').hidden = true;
  $('code').focus();
};

// Browsers offer passkeys on a secure page at a name only, never at an IP address.
const passkeysWork = !!window.PublicKeyCredential && isSecureContext && !/^[\d.]*$|^\[/.test(location.hostname);
const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const toBase64url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** The browser's own passkey window, with its refusals in plain words. */
const passkeyWindow = (call) => call.catch((failure) => {
  throw new Error({ NotAllowedError: 'No passkey was used.', InvalidStateError: 'This device already has a passkey for Vantage.' }[failure.name] ?? failure.message);
});

$('passkey').hidden = !passkeysWork;
$('passkey').onclick = async () => {
  const error = $('login-form').querySelector('.error');
  error.textContent = '';
  try {
    const options = await api('POST', '/login/passkey/start');
    const { id, response } = await passkeyWindow(navigator.credentials.get({ publicKey: { ...options, challenge: fromBase64url(options.challenge) } }));
    await api('POST', '/login/passkey', {
      id, clientData: toBase64url(response.clientDataJSON), authenticatorData: toBase64url(response.authenticatorData), signature: toBase64url(response.signature),
    });
    await start();
  } catch (failure) {
    error.textContent = failure.message;
  }
};

$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const error = event.target.querySelector('.error');
  error.textContent = '';
  try {
    await api('POST', '/login', { token: $('token').value, code: $('code').value });
    $('token').value = '';
    $('code').value = '';
    await start();
  } catch (failure) {
    error.textContent = failure.message;
  }
};

// Themes

/** The browser's own bars take the page's colour. */
const tint = () => { document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).backgroundColor; };
tint();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', tint);
function setTheme(theme) {
  if (theme === 'system') {
    localStorage.removeItem('theme');
    delete document.documentElement.dataset.theme;
  } else {
    localStorage.setItem('theme', theme);
    document.documentElement.dataset.theme = theme;
  }
  tint();
}

async function start() {
  state = await api('GET', '/state');
  renderVoice();
  $('login').hidden = true;
  $('app').hidden = false;
  api('PUT', '/settings', { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }).catch(() => {});
  const signin = location.hash.match(/^#signin=(.*)$/);
  if (signin) {
    history.replaceState(null, '', '/');
    const outcome = decodeURIComponent(signin[1]);
    openSettings('models', outcome === 'connected' ? undefined : outcome);
  }
  route();
  renderQuota();
  loadModels();
  checkQuota();
}

// A page left behind may be kept for the Back button, and its stream would hold one of the browser's six connections to us.
window.addEventListener('pagehide', () => source?.close());
window.addEventListener('pageshow', (event) => { if (event.persisted && state && $('login').hidden) connect(); });

const checkQuota = () => api('POST', '/agents/check').catch(() => {});
document.addEventListener('visibilitychange', () => { if (!document.hidden && state && $('login').hidden) checkQuota(); });

// Live updates

function connect() {
  source?.close();
  source = new EventSource(`/api/events${current ? `?session=${current}` : ''}`);
  source.addEventListener('open', () => { $('offline').hidden = true; });
  source.addEventListener('error', () => {
    $('offline').hidden = false;
    // A closed source means the server refused us, which happens when the sign-in has run out.
    if (source.readyState === EventSource.CLOSED) api('GET', '/state').then(() => setTimeout(connect, 2000), () => setTimeout(() => $('login').hidden && connect(), 2000));
  });
  source.addEventListener('sessions', (event) => {
    sessions = JSON.parse(event.data);
    renderSessions();
  });
  source.addEventListener('snapshot', (event) => {
    const snapshot = JSON.parse(event.data);
    if (snapshot.sessionId !== current) return;
    $('transcript').replaceChildren();
    live = undefined;
    snapshot.messages.forEach(addMessage);
    if (snapshot.partial.thinking) addDelta({ type: 'thinking', text: snapshot.partial.thinking });
    if (snapshot.partial.text) addDelta({ type: 'text', text: snapshot.partial.text });
    setRunning(snapshot.running, snapshot.since, snapshot.status);
    renderGoal(snapshot.goal);
    $('scroller').scrollTop = $('scroller').scrollHeight;
    if (!snapshot.running) readVoiced();
  });
  source.addEventListener('session', (event) => {
    const update = JSON.parse(event.data);
    keepAtBottom(() => {
      if (update.type === 'message') addMessage(update.message);
      else if (update.type === 'delta') addDelta(update.delta);
      else if (update.type === 'reset') clearLive();
      else if (update.type === 'running') setRunning(update.running, update.since);
      else if (update.type === 'status') setRunning(running, undefined, update);
      else if (update.type === 'goal') renderGoal(update.goal);
    });
    if (update.type === 'running' && !update.running) readVoiced();
  });
  source.addEventListener('approvals', (event) => {
    approvals = JSON.parse(event.data);
    renderApprovals();
  });
  source.addEventListener('tasks', (event) => {
    tasks = JSON.parse(event.data);
    renderTasks();
  });
  source.addEventListener('agents', (event) => {
    const before = canChat();
    state.agents = JSON.parse(event.data);
    renderQuota();
    renderModels();
    renderAgents();
    if (!current && before !== canChat()) showWelcome();
  });
}

/** Follows new text only while the reader is already at the end. */
function keepAtBottom(change) {
  const scroller = $('scroller');
  const following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  change();
  if (following) scroller.scrollTop = scroller.scrollHeight;
}

// Conversation

function step(title, what, detail, className = '') {
  const summary = el('summary', {}, icon('chevron'), el('b', { textContent: title }), el('span', { className: 'what', textContent: what }));
  return el('details', { className: `step ${className}` }, summary, el('pre', { textContent: detail }));
}

/** The one argument that says most about a call, so the row reads like "shell  ls -la". */
const gist = (input) => {
  const value = input.command ?? input.query ?? input.task ?? input.content ?? input.prompt ?? input.url ?? input.reason ?? Object.values(input)[0] ?? '';
  return (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').slice(0, 200);
};

/** A picture in a step. `rings` go where the bot clicked, in the picture's own pixels. */
function shot(src, alt, rings = []) {
  const image = el('img', { loading: 'lazy', src, alt });
  const figure = el('figure', { className: 'shot' }, image);
  image.onload = () => figure.append(...rings.map(({ x, y }) => {
    const ring = el('i');
    ring.style.left = `${(x / image.naturalWidth) * 100}%`;
    ring.style.top = `${(y / image.naturalHeight) * 100}%`;
    return ring;
  }));
  return figure;
}

/** What the bot saw when it decided to act, with a ring at each target. */
function decidedOn({ observation, actions }) {
  const seen = [...$('transcript').querySelectorAll('.shot[data-picture]')].findLast((item) => item.dataset.picture === observation);
  const rings = [actions].flat().flatMap((action) => (action?.type === 'drag' ? [action.from, action.to] : action && 'x' in action ? [action] : []));
  return seen && rings.length > 0 && shot(seen.querySelector('img').src, 'The page before, with a ring where the bot acts', rings);
}

const FAILED = new Set(['error', 'refusal']);

function addMessage({ id, message }) {
  const transcript = $('transcript');
  clearLive();
  transcript.querySelectorAll('.retry').forEach((button) => button.remove());
  if (message.role === 'notice') {
    const notice = el('div', { className: `notice ${FAILED.has(message.kind) ? 'failed' : ''}`, role: 'status' }, el('span', { textContent: message.text }));
    if (message.kind === 'error') {
      notice.append(el('button', { className: 'text-button retry', textContent: 'Try again', onclick: () => act(() => api('POST', `/sessions/${current}/retry`)) }));
    }
    transcript.append(notice);
    return;
  }
  let said;
  let pictures = 0;
  for (const block of message.content) {
    if (block.type === 'text') {
      transcript.append(message.role === 'user' ? el('div', { className: 'user', textContent: block.text }) : said = prose(block.text));
    } else if (block.type === 'image') {
      transcript.append(el('a', { className: 'picture', href: fileUrl(block.path), target: '_blank' }, el('img', { src: fileUrl(block.path), alt: block.path.split('/').at(-1) })));
    } else if (block.type === 'context' && block.label === 'Attached') {
      const paths = [...block.text.matchAll(/^- (.+) \((\S+) bytes\)$/gm)];
      transcript.append(el('ul', { className: 'files' }, ...paths.map(([, path, bytes]) =>
        el('li', {}, el('a', { href: fileUrl(path), textContent: path.split('/').at(-1) }), el('span', { textContent: size(Number(bytes.replaceAll(',', ''))) })))));
    } else if (block.type === 'context' && !block.text.startsWith('Sent at ')) {
      transcript.append(step(block.label ?? (block.memoryIds ? 'Remembered' : 'Summary'), block.label ? gist({ text: block.text }) : '', block.text));
    } else if (block.type === 'tool_call') {
      const row = step(block.name, gist(block.input), JSON.stringify(block.input, null, 2), 'busy');
      row.dataset.call = block.id;
      if (/(^|__)screen_act$/.test(block.name)) row.append(decidedOn(block.input) || '');
      transcript.append(row);
    } else if (block.type === 'tool_result') {
      const row = transcript.querySelector(`[data-call="${CSS.escape(block.callId)}"]`);
      row?.classList.remove('busy');
      row?.classList.toggle('failed', block.isError);
      row?.append(el('pre', { textContent: block.text }), ...(block.images ?? []).map(() => {
        const picture = shot(`/api/pictures/${id}/${pictures++}`, 'The page as the tool showed it');
        // A later step that acts on this picture finds it by the id screen.ts gave it.
        picture.dataset.picture = block.text.match(/Picture (\w{6}):/)?.[1] ?? '';
        return picture;
      }));
    }
  }
  if (said && state.settings.speech) {
    const button = el('button', { type: 'button', className: 'text-button', textContent: 'Listen' });
    button.onclick = () => {
      unlock();
      act(() => listen(id, button));
    };
    said.append(button);
    if (voiced) voiced.reply = () => listen(id, button);
  }
}

// Reading aloud: a Listen button on each reply, and the answer to something said out loud plays by itself.
// One player for the page: once a tap has started it, a phone lets it play later without one.
const player = new Audio();
/** The button of the reply being read. */
let reading;
/** The chat waiting for an answer to what was said out loud, and how to read its newest reply. */
let voiced;

function stopReading() {
  if (!reading) return;
  reading.textContent = 'Listen';
  reading = undefined;
  player.pause();
  URL.revokeObjectURL(player.src);
  player.removeAttribute('src');
  player.load();
}
player.onended = stopReading;

/** Called in a tap: starts the empty player, which is what lets a phone play a reply that arrives later. */
const unlock = () => { if (!reading) player.play().catch(() => {}); };

/** Plays a reply, or stops it when it is the one playing. */
async function listen(id, button) {
  const again = reading === button;
  stopReading();
  if (again) return;
  reading = button;
  button.textContent = 'Stop';
  try {
    const response = await fetch('/api/speech', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId: id }) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `The server answered ${response.status}.`);
    const audio = await response.blob();
    if (reading !== button) return;
    player.src = URL.createObjectURL(audio);
    await player.play();
  } catch (error) {
    if (reading === button) stopReading();
    throw error;
  }
}

/** Once the bot is done, reads its last reply to what was said out loud. */
function readVoiced() {
  const read = voiced?.reply;
  if (!read) return;
  voiced = undefined;
  act(read);
}

function clearLive() {
  live?.thinking?.remove();
  live?.text?.remove();
  live = undefined;
}

function addDelta({ type, text }) {
  live ??= { thought: '', said: '' };
  if (type === 'thinking') {
    live.thought += text;
    if (!live.thinking) $('transcript').append(live.thinking = step('Thinking', '', '', 'busy'));
    live.thinking.querySelector('pre').textContent = live.thought;
    return;
  }
  live.said += text;
  live.thinking?.classList.remove('busy');
  if (live.drawing) return;
  live.drawing = true;
  // Redrawing once per frame keeps long replies smooth.
  const target = live;
  requestAnimationFrame(() => {
    target.drawing = false;
    if (target !== live) return;
    keepAtBottom(() => {
      const next = prose(target.said);
      if (target.text) target.text.replaceWith(next);
      else $('transcript').append(next);
      target.text = next;
    });
  });
}

let since;
/** The line above the message box: working, for how long, and what it is waiting for. */
function setRunning(value, startedAt = since, status) {
  running = value;
  since = value ? startedAt : undefined;
  $('stop').hidden = !value;
  $('status').hidden = !value;
  if (!value) $('transcript').querySelectorAll('.step.busy').forEach((row) => row.classList.remove('busy'));
  const waiting = approvals.some((item) => item.sessionId === current);
  $('status').classList.toggle('paused', waiting);
  $('status').replaceChildren(...(
    waiting ? ['Waiting for you']
    : status?.text ? [`${status.text} Trying again in `, clock('until', status.until)]
    : since ? ['Working for ', clock('since', since)] : ['Working']));
}

/** Routines, for the start page. Fetched when it opens, since they change only when a chat changes them. */
let routines = [];

/** The start page reports, the way an assistant would on your return: what needs you, what runs, what comes next. */
function renderReport() {
  const heading = $('report');
  if (!heading) return;
  const working = sessions.filter((session) => session.running);
  const many = (count, one, more) => (count === 1 ? one : `${count} ${more}`);
  $('report-face').replaceChildren(faceOf(botOf(), 120, moodOfAll()));
  heading.textContent = approvals.length ? `${many(approvals.length, 'One decision waits', 'decisions wait')} for you.`
    : working.length ? `${many(working.length, 'One chat is', 'chats are')} at work.`
    : 'All quiet.';
  const link = (id) => el('a', { href: `#/c/${id}`, textContent: sessions.find((session) => session.id === id)?.title ?? 'a chat' });
  const active = routines.filter((routine) => !routine.paused && sessions.some((session) => session.id === routine.sessionId));
  const next = active.find((routine) => routine.kind === 'time');
  const listening = active.length - active.filter((routine) => routine.kind === 'time').length;
  const facts = [
    working.length && ['At work on ', ...working.flatMap((session, index) => [index ? ', ' : '', link(session.id)]), '.'],
    next && ['The next scheduled run is in ', clock('until', next.nextAt), ', in ', link(next.sessionId), '.'],
    listening > 0 && [`${many(listening, 'One routine waits', 'routines wait')} for a page, mail or a call.`],
    !approvals.length && !working.length && !active.length && [`Nothing runs and nothing waits for you. Give ${botOf().name} its next job below.`],
  ].filter(Boolean);
  $('facts').replaceChildren(...facts.map((parts) => el('p', {}, ...parts)));
}

function showWelcome() {
  if (canChat()) {
    $('transcript').replaceChildren(el('div', { className: 'welcome' }, el('div', { id: 'report-face' }), el('h1', { id: 'report' }), el('div', { id: 'facts', className: 'facts' })));
    renderReport();
    api('GET', '/routines').then((list) => {
      routines = list;
      renderReport();
    }, () => {});
    return;
  }
  $('transcript').replaceChildren(el('div', { className: 'welcome' }, faceOf(botOf(), 120),
    el('h1', { textContent: 'Connect a model to begin' }),
    el('div', { className: 'facts' }, el('p', { textContent: 'Sign in with a Claude, ChatGPT, Grok or Google AI plan, or use an API key.' })),
    el('button', { className: 'primary', type: 'button', textContent: 'Connect a model', onclick: () => openSettings('models') })));
}

// Waiting for the user. A chat shows its own questions, and the start page shows all of them.

const cards = new Map();

function approvalCard(item) {
  if (item.kind === 'secret') return secretCard(item);
  const error = el('p', { className: 'error', role: 'alert' });
  const answer = async (text) => {
    error.textContent = '';
    node.inert = true;
    await api('POST', `/approvals/${item.id}`, { answer: text }).catch((failure) => {
      error.textContent = failure.message;
      node.inert = false;
    });
  };
  const asksPermission = item.kind === 'permission';
  const buttons = item.options.map((option, index) =>
    el('button', { type: 'button', className: asksPermission && index === 0 ? 'primary' : 'secondary', textContent: option, onclick: () => answer(option) }));
  const own = el('input', { placeholder: item.options.length ? 'Or type another answer' : 'Your answer', 'aria-label': 'Your answer' });
  own.onkeydown = (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (own.value.trim()) answer(own.value.trim());
  };
  const node = el('article', { className: 'card' },
    el('header', {}, el('span', { textContent: asksPermission ? `${item.source} wants to use` : `${item.source} asks` }), el('a', { href: `#/c/${item.sessionId}` })),
    el('h3', { textContent: item.title }),
    item.detail && el('pre', { tabIndex: 0, textContent: item.detail }),
    item.reason && el('p', { className: 'soft', textContent: item.reason }),
    buttons.length > 0 && el('div', { className: 'actions' },
      item.title === 'Take over the browser' && el('button', { type: 'button', className: 'primary', textContent: 'Open the browser', onclick: openBrowser }), ...buttons),
    !asksPermission && own,
    error);
  return node;
}

/** The value goes from this field straight into the vault. The bot only hears that it was saved. */
function secretCard(item) {
  const error = el('p', { className: 'error', role: 'alert' });
  const value = el('input', { type: 'password', autocomplete: 'off', 'aria-label': item.title, placeholder: 'Paste it here' });
  const send = async (body) => {
    error.textContent = '';
    node.inert = true;
    await api('POST', `/approvals/${item.id}`, body).catch((failure) => {
      error.textContent = failure.message;
      node.inert = false;
    });
  };
  const node = el('form', { className: 'card' },
    el('header', {}, el('span', { textContent: `${item.source} asks for a secret` }), el('a', { href: `#/c/${item.sessionId}` })),
    el('h3', { textContent: item.title }),
    el('p', { className: 'soft', textContent: item.detail }),
    value,
    el('p', { className: 'soft', textContent: 'Kept encrypted on this server. The bot uses it by name and never sees it.' }),
    el('div', { className: 'actions' },
      el('button', { className: 'primary', textContent: 'Save' }),
      el('button', { type: 'button', className: 'secondary', textContent: 'Not now', onclick: () => send({ answer: 'Not now' }) })),
    error);
  node.onsubmit = (event) => {
    event.preventDefault();
    if (value.value) send({ secret: value.value });
  };
  return node;
}

function renderApprovals() {
  const shown = approvals.filter((item) => !current || item.sessionId === current);
  for (const [id, node] of cards) {
    if (shown.some((item) => item.id === id)) continue;
    node.remove();
    cards.delete(id);
  }
  // Cards already on screen stay put, so nothing moves under a finger or loses what was typed.
  for (const item of shown) {
    if (!cards.has(item.id)) {
      cards.set(item.id, approvalCard(item));
      keepAtBottom(() => $('approvals').append(cards.get(item.id)));
    }
    const link = cards.get(item.id).querySelector('header a');
    link.textContent = sessions.find((session) => session.id === item.sessionId)?.title ?? '';
    link.hidden = !!current;
  }
  const elsewhere = approvals.length - shown.length;
  $('waiting').hidden = !elsewhere;
  $('waiting').textContent = `${elsewhere} waiting for you`;
  renderSessions();
  if (running) setRunning(true);
}

function renderTasks() {
  const shown = tasks.filter((task) => !current || task.sessionId === current);
  const box = $('tasks');
  box.hidden = !shown.length;
  box.querySelector('summary span').textContent = shown.length === 1 ? '1 background task' : `${shown.length} background tasks`;
  box.querySelector('ul').replaceChildren(...shown.map((task) => el('li', {},
    el('span', { className: 'what', textContent: task.title, title: task.title }),
    clock('since', task.startedAt),
    el('button', { type: 'button', className: 'text-button', textContent: 'Stop', 'aria-label': `Stop ${task.title.slice(0, 80)}`, onclick: () => act(() => api('POST', `/tasks/${task.id}/stop`)) }))));
}

/** What the chat is working towards: one quiet line, with the requirements folded behind it. */
function renderGoal(goal) {
  const box = $('goal');
  box.hidden = !goal;
  if (!goal) return;
  const { state, text, note, requirements } = goal;
  const count = (wanted) => requirements.filter((item) => item.state === wanted).length;
  box.className = `goal ${state} ${state === 'open' && count('unmet') ? 'short' : ''}`;
  box.querySelector('b').textContent = { open: 'Goal', done: 'Goal done', dropped: 'Goal dropped' }[state];
  box.querySelector('.what').textContent = text;
  box.querySelector('.count').textContent = `${count('met')} of ${requirements.length} met`;
  box.querySelector('.note').textContent = note;
  box.querySelector('ol').replaceChildren(...requirements.map((item) => el('li', { className: item.state },
    el('span', { className: 'state', textContent: { open: 'Open', met: 'Met', unmet: 'Not met' }[item.state] }),
    el('span', { className: 'text', textContent: item.text }),
    item.calls.length > 0 && el('button', { type: 'button', className: 'text-button', textContent: 'Proof', 'aria-label': `Show the proof for: ${item.text}`, onclick: () => showCalls(item.calls) }),
    item.reason && el('p', { className: 'why', textContent: item.reason }))));
}

/** Opens tool calls in the conversation and goes to the first. */
function showCalls(ids) {
  const rows = ids.map((id) => $('transcript').querySelector(`[data-call="${CSS.escape(id)}"]`)).filter(Boolean);
  rows.forEach((row) => { row.open = true; });
  rows[0]?.scrollIntoView({ block: 'center' });
}

// Plan usage

const level = (percent) => (percent >= 95 ? 'danger' : percent >= 80 ? 'high' : '');
const bar = (label, percent) => el('progress', { className: level(percent), max: 100, value: percent, 'aria-label': label });

/** The sidebar shows the limit each plan will hit first. Everything else is one click away. */
function renderQuota() {
  const rows = readyAgents().flatMap((agent) => {
    const meter = agent.quota.flatMap((pool) => pool.meters).sort((a, b) => b.usedPercent - a.usedPercent)[0];
    return meter ? [el('span', { className: 'plan' },
      el('span', { textContent: agent.label }),
      el('span', { className: 'soft', textContent: `${left(meter)}% left` }),
      bar(`${agent.label}, ${meter.label}`, meter.usedPercent),
      meter.resetsAt && el('span', { className: 'soft reset' }, 'Resets in ', clock('until', meter.resetsAt)))] : [];
  });
  $('quota').hidden = !rows.length;
  $('quota').replaceChildren(...rows);
  if ($('settings').open && tab === 'usage') $('meters')?.replaceChildren(...quotaCards());
}
$('quota').onclick = () => openSettings('usage');

const left = (meter) => Math.max(0, 100 - Math.round(meter.usedPercent));

const quotaCards = () => readyAgents().map((agent) => el('section', { className: 'group' },
  el('h3', {}, agent.label, el('span', { className: 'soft', textContent: ` ${agent.plan}` })),
  ...(agent.quota.length ? agent.quota.flatMap((pool) => [
    agent.quota.length > 1 && el('p', { textContent: pool.label }),
    ...pool.meters.map((meter) => el('div', { className: 'plan' },
      el('span', { textContent: meter.label }),
      el('span', { className: 'soft', textContent: `${Math.round(meter.usedPercent)}% used, ${left(meter)}% left` }),
      bar(`${agent.label}, ${meter.label}`, meter.usedPercent),
      meter.resetsAt && el('span', { className: 'soft reset' }, 'Resets in ', clock('until', meter.resetsAt)))),
  ].filter(Boolean)) : [el('p', { textContent: 'It has not reported any limits.' })])));

/** Runs a user action and shows any failure where the user is looking. */
async function act(work) {
  try {
    return await work();
  } catch (error) {
    keepAtBottom(() => $('transcript').append(el('div', { className: 'notice failed', role: 'alert' }, el('span', { textContent: error.message }))));
    return undefined;
  }
}

// Chats

function route() {
  const id = location.hash.match(/^#\/c\/([\w-]+)$/)?.[1] ?? null;
  current = id;
  live = undefined;
  if (voiced?.session !== id) voiced = undefined;
  stopReading();
  setRunning(false);
  $('transcript').replaceChildren();
  if (!id) showWelcome();
  $('app').classList.remove('menu-open');
  renderApprovals();
  renderTasks();
  renderGoal(null);
  connect();
  if (matchMedia('(pointer: fine)').matches) $('input').focus();
}
window.addEventListener('hashchange', () => { if (state) route(); });

/** The bots, large for the one a new chat goes to. A tap on another starts one with it. */
function renderBots() {
  const chosen = botOf();
  const button = (bot, size, mood) => {
    const node = el('button', { type: 'button', title: `New chat with ${bot.name}`, 'aria-label': `New chat with ${bot.name}` }, faceOf(bot, size, mood));
    node.onclick = () => {
      nextBot = bot.id;
      // A new chat starts on its bot's model.
      nextModel = undefined;
      renderSessions();
      $('new-chat').click();
    };
    return node;
  };
  const others = state.bots.filter((bot) => bot !== chosen);
  $('bots').replaceChildren(button(chosen, 76, canChat() ? moodOfAll() : 'idle'), el('p', { textContent: chosen.name }),
    ...(others.length ? [el('div', {}, ...others.map((bot) => button(bot, 34)))] : []));
}

function renderSessions() {
  const many = state.bots.length > 1;
  $('sessions').replaceChildren(...sessions.map((session) => {
    const remove = el('button', { className: 'icon', 'aria-label': `Delete ${session.title}` }, icon('close'));
    remove.onclick = async () => {
      if (!confirm(`Delete “${session.title}”? This also cancels its scheduled tasks.`)) return;
      await act(() => api('DELETE', `/sessions/${session.id}`));
      if (session.id === current) location.hash = '';
    };
    const needed = waitsForYou(session.id);
    const bot = botOf(session);
    const link = el('a', { href: `#/c/${session.id}`, title: many ? `${bot.name}: ${session.title}` : session.title }, faceOf(bot, 40, moodOf(session)),
      el('span', { className: 'title', textContent: session.title }),
      el('span', { className: 'last', textContent: needed ? 'Waiting for you' : session.running ? 'Working…' : session.lastWords || bot.name }));
    if (session.id === current) link.setAttribute('aria-current', 'page');
    return el('li', { className: `${session.id === current ? 'current' : ''} ${needed ? 'needed' : session.running ? 'running' : ''}` }, link, remove);
  }));
  const session = currentSession();
  renderBots();
  $('name').hidden = !session;
  if (session) $('name-face').replaceChildren(faceOf(botOf(session), 26, moodOf(session)));
  input.placeholder = `Message ${botOf(session).name}`;
  if (session && document.activeElement !== $('title')) $('title').value = session.title;
  document.title = `${approvals.length ? `(${approvals.length}) ` : ''}${session ? `${session.title} · ` : ''}Vantage`;
  if (!current) renderReport();
  $('mode').value = session?.mode ?? (session ? undefined : nextMode) ?? botOf(session)?.mode ?? state.settings.mode;
  botPicker.hidden = !!session || !many;
  botPicker.replaceChildren(...state.bots.map((bot) => el('option', { value: bot.id, textContent: bot.name })));
  botPicker.value = botOf(session)?.id;
  renderModels();
}

const botPicker = el('select', { id: 'bot', 'aria-label': 'Bot', hidden: true });
$('mode').before(botPicker);
botPicker.onchange = () => {
  nextBot = botPicker.value;
  // A new chat starts on its bot's model.
  nextModel = undefined;
  renderSessions();
};

$('mode').replaceChildren(...Object.entries(MODES).map(([value, [textContent]]) => el('option', { value, textContent })));
$('mode').onchange = () => {
  const mode = $('mode').value;
  if (current) act(() => api('PATCH', `/sessions/${current}`, { mode }));
  else nextMode = mode;
};

$('title').onchange = () => {
  const title = $('title').value.trim();
  if (title) act(() => api('PATCH', `/sessions/${current}`, { title }));
  else $('title').value = currentSession()?.title ?? '';
};
$('title').onkeydown = (event) => { if (event.key === 'Enter' && !event.isComposing) event.target.blur(); };
$('new-chat').onclick = () => {
  if (location.hash) location.hash = '';
  else $('app').classList.remove('menu-open');
  $('input').focus();
};
$('menu').onclick = () => $('app').classList.add('menu-open');
$('scrim').onclick = () => $('app').classList.remove('menu-open');

// Models

async function loadModels() {
  await Promise.all(state.connections.filter(({ id }) => !modelLists.has(id)).map(async ({ id }) => {
    const list = await api('GET', `/connections/${id}/models`).catch(() => undefined);
    if (list) modelLists.set(id, list);
  }));
  renderModels();
}

const AUTO = 'auto';

/** Every model there is to pick, grouped by where it runs. */
const modelGroups = () => [
  ...readyAgents().map((agent) => ({ id: `agent:${agent.id}`, label: agent.label, models: agent.models.length ? agent.models : [{ id: '', name: agent.label }] })),
  ...state.connections.map(({ id, label }) => ({ id, label, models: (modelLists.get(id) ?? []).map(({ id, efforts }) => ({ id, name: id, efforts })) })),
];
const modelOptions = (groups) => groups.map(({ id, label, models }) => el('optgroup', { label }, ...models.map((model) => el('option', { value: JSON.stringify([id, model.id]), textContent: model.name }))));

function renderModels() {
  const select = $('model');
  const session = currentSession();
  const start = botOf()?.model;
  const picked = session ?? nextModel ?? (start ? { ...start, auto: false } : { auto: true });
  const groups = modelGroups();
  const home = groups.find((group) => group.id === picked.connectionId);
  if (home && !home.models.some((model) => model.id === picked.model)) home.models = [{ id: picked.model ?? '', name: picked.model || home.label }, ...home.models];
  const using = session?.auto && home?.models.find((model) => model.id === picked.model)?.name;
  select.replaceChildren(el('option', { value: AUTO, textContent: using ? `Auto · ${using}` : 'Auto' }), ...modelOptions(groups));
  select.hidden = !canChat();
  select.value = picked.auto || (!session && !home) ? AUTO : JSON.stringify([picked.connectionId, picked.model]);
  if (select.selectedIndex === -1) {
    // Its connection was removed. Say so, and let the user choose.
    select.prepend(el('option', { value: '', textContent: 'Choose a model', disabled: true }));
    select.value = '';
  }
  renderEffort(home?.models.find((model) => model.id === picked.model)?.efforts ?? []);
  updateSend();
}

const EFFORTS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
/** The level nearest to the one asked for, as the server picks it. */
const nearestEffort = (wanted, efforts) => {
  const away = (from, to) => Math.abs(Object.keys(EFFORTS).indexOf(from) - Object.keys(EFFORTS).indexOf(to));
  return efforts.toSorted((a, b) => away(a, wanted) - away(b, wanted) || away(a, 'high') - away(b, 'high'))[0];
};

/** Only the levels the picked model has, and nothing for one without a choice. */
function renderEffort(efforts) {
  const session = currentSession();
  $('effort').hidden = !efforts.length || $('model').hidden;
  $('effort').replaceChildren(...efforts.map((value) => el('option', { value, textContent: `${EFFORTS[value]} effort` })));
  $('effort').value = nearestEffort((session ? session.effort : nextEffort) ?? state.settings.effort, efforts) ?? '';
}
$('effort').onchange = () => {
  const effort = $('effort').value;
  if (current) act(() => api('PATCH', `/sessions/${current}`, { effort }));
  else nextEffort = effort;
};

const pickedModel = () => {
  if ($('model').value === AUTO) return { auto: true };
  const [connectionId, model] = JSON.parse($('model').value);
  return { connectionId, model, auto: false };
};

$('model').onchange = () => {
  if (current) act(() => api('PATCH', `/sessions/${current}`, pickedModel()));
  else {
    nextModel = pickedModel();
    renderModels();
  }
  updateSend();
};

// Composer

const input = $('input');
/** Files picked for the next message. They upload when it is sent, since a new chat has nowhere to put them before. */
let attachments = [];
const updateSend = () => { $('send').disabled = (!input.value.trim() && !attachments.length) || !canChat() || !$('model').value; };

const size = (bytes) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
function renderAttachments() {
  $('attachments').hidden = !attachments.length;
  $('attachments').replaceChildren(...attachments.map((file) => el('li', {}, el('span', { textContent: `${file.name} · ${size(file.size)}` }),
    el('button', { type: 'button', className: 'icon-button', 'aria-label': `Remove ${file.name}`, onclick: () => {
      attachments = attachments.filter((other) => other !== file);
      renderAttachments();
    } }, icon('close')))));
  updateSend();
}
function attach(files) {
  attachments = [...attachments, ...files].slice(0, 20);
  renderAttachments();
  input.focus();
}
$('attach').onclick = () => $('files').click();
$('files').onchange = () => {
  attach([...$('files').files]);
  $('files').value = '';
};
input.onpaste = (event) => {
  const files = [...event.clipboardData.files];
  if (!files.length) return;
  event.preventDefault();
  attach(files);
};
$('composer').ondragover = (event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); };
$('composer').ondrop = (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  attach([...event.dataTransfer.files]);
};

async function upload(sessionId, file) {
  const response = await fetch(`/api/sessions/${sessionId}/files`, {
    method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${file.name}: ${result.error ?? `the server answered ${response.status}.`}`);
  return result.path;
}

// Voice: speak instead of typing. The words land in the box, to read over before sending.
let recorder;
/** Whether the words in the box came from the microphone, so the answer is read aloud. */
let fromMicrophone = false;
const renderVoice = () => { $('record').hidden = !state.settings.voice || !window.MediaRecorder; };
$('record').onclick = () => act(async () => {
  if (recorder) return recorder.stop();
  stopReading();
  unlock();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => {
    throw new Error('Vantage cannot use the microphone. Allow it in the browser’s settings for this site.');
  });
  const chunks = [];
  const started = Date.now();
  const placeholder = input.placeholder;
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => chunks.push(event.data);
  const tick = setInterval(() => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    input.placeholder = `Listening, ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}. Tap the microphone to stop.`;
    if (seconds >= 300) recorder?.stop();
  }, 250);
  $('record').classList.add('recording');
  $('record').setAttribute('aria-label', 'Stop and turn into text');
  recorder.onstop = () => act(async () => {
    clearInterval(tick);
    for (const track of stream.getTracks()) track.stop();
    const type = recorder.mimeType.split(';')[0] || 'audio/webm';
    recorder = undefined;
    $('record').classList.remove('recording');
    $('record').setAttribute('aria-label', 'Speak');
    $('record').disabled = true;
    input.placeholder = 'Turning it into text…';
    try {
      const response = await fetch('/api/transcribe', { method: 'POST', headers: { 'content-type': type }, body: new Blob(chunks, { type }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
      if (!result.text) throw new Error('No words came through. Try again closer to the microphone.');
      input.value = [input.value.trim(), result.text].filter(Boolean).join(' ');
      fit();
      fromMicrophone = true;
      input.focus();
    } finally {
      input.placeholder = placeholder;
      $('record').disabled = false;
    }
  });
  recorder.start();
});

function fit() {
  if (!input.value.trim()) fromMicrophone = false;
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  updateSend();
}
input.oninput = fit;
input.onkeydown = (event) => {
  // While an input method is composing, Enter picks a character. On a touch keyboard it starts a new line.
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || matchMedia('(pointer: coarse)').matches) return;
  event.preventDefault();
  $('composer').requestSubmit();
};

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  const sending = attachments;
  const spoken = fromMicrophone && state.settings.speech;
  if ((!text && !sending.length) || $('send').disabled) return;
  if (spoken) unlock();
  input.value = '';
  attachments = [];
  renderAttachments();
  fit();
  const sent = await act(async () => {
    let id = current;
    if (!id) {
      id = (await api('POST', '/sessions', { ...pickedModel(), mode: nextMode, effort: nextEffort, botId: botOf()?.id })).id;
      nextModel = undefined;
      nextEffort = undefined;
    }
    if (spoken) voiced = { session: id };
    const files = [];
    for (const file of sending) files.push(await upload(id, file));
    await api('POST', `/sessions/${id}/messages`, { text, ...(files.length && { files }) });
    if (id !== current) location.hash = `#/c/${id}`;
    return true;
  });
  if (!sent && !input.value) {
    input.value = text;
    attachments = sending;
    renderAttachments();
    fit();
    fromMicrophone = spoken;
  }
};
$('stop').onclick = () => act(() => api('POST', `/sessions/${current}/stop`));

// Browser: the page the bot works in, live. Taking control lets the user click and type in it, then hand it back.

let browserStream;
let browserView = { holder: 'bot', tabs: [], active: null };
const held = () => browserView.holder === 'user';

function openBrowser() {
  if (!$('browser').open) $('browser').showModal();
  if (browserStream) return;
  $('browser-note').textContent = 'Opening the browser…';
  browserStream = new EventSource('/api/browser/stream');
  browserStream.addEventListener('frame', (event) => {
    const first = !$('browser-frame').getAttribute('src');
    $('browser-frame').src = `data:image/jpeg;base64,${JSON.parse(event.data)}`;
    $('browser-note').textContent = '';
    // On a phone the page is wider than the screen. Most sites center their content.
    if (first) $('browser-frame').decode().then(() => { $('browser-screen').scrollLeft = ($('browser-screen').scrollWidth - $('browser-screen').clientWidth) / 2; }, () => {});
  });
  browserStream.addEventListener('view', (event) => renderBrowser(JSON.parse(event.data)));
  browserStream.addEventListener('failed', (event) => { $('browser-note').textContent = `The browser did not start. ${JSON.parse(event.data)}`; });
}

function renderBrowser(view) {
  browserView = view;
  const active = view.tabs.find((tab) => tab.id === view.active);
  $('browser-url').readOnly = !held();
  if (document.activeElement !== $('browser-url')) $('browser-url').value = !active || active.url === 'about:blank' ? '' : active.url;
  $('browser-url').placeholder = held() ? 'Type an address' : '';
  $('browser-control').textContent = held() ? 'Hand back' : 'Take control';
  $('browser-control').className = held() ? 'primary' : 'secondary';
  $('browser-back').disabled = $('browser-reload').disabled = !held();
  $('browser-type').hidden = !held();
  $('browser-screen').classList.toggle('held', held());
  $('browser-frame').alt = active ? `The page ${active.title || active.url}` : '';
  $('browser-tabs').replaceChildren(...(view.tabs.length > 1 ? view.tabs.map((tab) => el('button', {
    role: 'tab', 'aria-selected': String(tab.id === view.active), textContent: tab.title || tab.url, title: tab.url,
    onclick: () => browse('/browser/tab', { id: tab.id }),
  })) : []));
}

const browse = (path, body) => api('POST', path, body).then(() => { $('browser-note').textContent = ''; }, (error) => { $('browser-note').textContent = error.message; });
$('open-browser').onclick = () => {
  $('app').classList.remove('menu-open');
  openBrowser();
};
$('close-browser').onclick = () => $('browser').close();
$('browser').onclose = () => {
  browserStream?.close();
  browserStream = undefined;
  $('browser-frame').removeAttribute('src');
};
$('browser-control').onclick = () => browse(held() ? '/browser/return' : '/browser/take').then(() => $('browser-screen').focus());
$('browser-back').onclick = () => browse('/browser/back');
$('browser-reload').onclick = () => browse('/browser/reload');
$('browser-go').onsubmit = (event) => {
  event.preventDefault();
  if (held() && $('browser-url').value.trim()) browse('/browser/navigate', { url: $('browser-url').value.trim() });
  $('browser-screen').focus();
};

/** Where on the page, as a share of its width and height, so the server can map it whatever size the picture is shown. */
const point = (event) => {
  const frame = $('browser-frame');
  const box = frame.getBoundingClientRect();
  // The picture is fitted inside the box, with bars on two sides.
  const scale = Math.min(box.width / frame.naturalWidth, box.height / frame.naturalHeight);
  const width = frame.naturalWidth * scale;
  const height = frame.naturalHeight * scale;
  return { x: (event.clientX - box.left - (box.width - width) / 2) / width, y: (event.clientY - box.top - (box.height - height) / 2) / height };
};
$('browser-frame').onclick = (event) => { if (held()) browse('/browser/input', { type: 'click', ...point(event), count: event.detail || 1 }); };
$('browser-frame').oncontextmenu = (event) => {
  if (!held()) return;
  event.preventDefault();
  browse('/browser/input', { type: 'click', ...point(event), button: 'right' });
};
let wheel = null;
$('browser-frame').addEventListener('wheel', (event) => {
  if (!held()) return;
  event.preventDefault();
  // Wheels fire many times a second. Sum them and send a few.
  if (!wheel) setTimeout(() => {
    browse('/browser/input', { type: 'scroll', ...wheel });
    wheel = null;
  }, 80);
  wheel = { ...point(event), dx: (wheel?.dx ?? 0) + event.deltaX, dy: (wheel?.dy ?? 0) + event.deltaY };
}, { passive: false });
$('browser-screen').onkeydown = (event) => {
  if (!held() || event.isComposing || ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
  event.preventDefault();
  const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  browse('/browser/input', { type: 'key', key: event.key, code: event.code, modifiers });
};
$('browser-screen').onpaste = (event) => {
  if (!held()) return;
  event.preventDefault();
  browse('/browser/input', { type: 'text', text: event.clipboardData.getData('text') });
};
$('browser-type').onsubmit = (event) => {
  event.preventDefault();
  if ($('browser-text').value) browse('/browser/input', { type: 'text', text: $('browser-text').value });
  $('browser-text').value = '';
};
$('browser-enter').onclick = () => browse('/browser/input', { type: 'key', key: 'Enter', code: 'Enter' });

// Settings

const when = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const field = (label, control) => el('label', { className: 'stack' }, label, control);

const TABS = {
  models: ['Models', modelsPane],
  bots: ['Bots', botsPane],
  permissions: ['Permissions', permissionsPane],
  behaviour: ['Behaviour', behaviourPane],
  alerts: ['Alerts', alertsPane],
  memory: ['Memory', memoryPane],
  routines: ['Routines', routinesPane],
  tools: ['Tools', toolsPane],
  usage: ['Usage', usagePane],
  account: ['Account', accountPane],
};
let tab = 'models';

async function openSettings(name, problem) {
  tab = name ?? tab;
  if (!$('settings').open) $('settings').showModal();
  $('tabs').replaceChildren(...Object.entries(TABS).map(([key, [label]]) => {
    const button = el('button', { textContent: label, onclick: () => openSettings(key) });
    button.setAttribute('aria-current', String(key === tab));
    return button;
  }));
  const shown = tab;
  const nodes = await TABS[tab][1]().catch((error) => [el('p', { className: 'error', textContent: error.message })]);
  if (shown !== tab) return;
  $('pane').replaceChildren(...(problem ? [el('p', { className: 'error', role: 'alert', textContent: problem })] : []), ...nodes);
}
$('open-settings').onclick = () => openSettings();
$('close-settings').onclick = () => $('settings').close();
$('settings').onclick = (event) => { if (event.target === $('settings')) $('settings').close(); };

async function refreshState() {
  state = await api('GET', '/state');
  renderVoice();
  await loadModels();
  if (!current) showWelcome();
}

/** Wires a button or form so it cannot be pressed twice and reports its own failure. */
function working(button, error, work) {
  return async (event) => {
    event?.preventDefault();
    error.textContent = '';
    button.disabled = true;
    try {
      await work();
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      button.disabled = false;
    }
  };
}

async function signInWithChatGpt(connectionId) {
  const { url } = await api('POST', '/chatgpt/start', { connectionId });
  if (location.hostname === '127.0.0.1') {
    location.href = url;
    return;
  }
  window.open(url, '_blank', 'noopener');
  const address = el('input', { placeholder: 'http://127.0.0.1…', autocomplete: 'off', required: true });
  const button = el('button', { className: 'primary', textContent: 'Finish' });
  const error = el('p', { className: 'error', role: 'alert' });
  const form = el('form', {},
    el('h3', { textContent: 'Finish signing in' }),
    el('p', { textContent: 'After you approve, your browser will show a page that cannot be reached. Copy its whole address and paste it here.' }),
    address, el('div', { className: 'actions' }, button), error);
  form.onsubmit = working(button, error, async () => {
    await api('POST', '/chatgpt/finish', { url: address.value });
    await refreshState();
    openSettings('models');
  });
  $('pane').prepend(form);
  address.focus();
}

/** Text from a vendor's own sign-in program, with its links made clickable. */
const linked = (text) => text.split(/(https:\/\/[^\s"'<>]+)/).map((part, index) => (index % 2 ? el('a', { href: part, target: '_blank', rel: 'noopener noreferrer', textContent: part }) : part));
const codes = new Map();

function agentRow(agent) {
  const error = el('p', { className: 'error', role: 'alert', textContent: agent.job ? '' : agent.error ?? '' });
  const action = (label, name, className = 'text-button') => {
    const button = el('button', { type: 'button', className, textContent: label });
    button.onclick = working(button, error, () => api('POST', `/agents/${agent.id}/${name}`));
    return button;
  };
  const status = { missing: 'Not installed', 'signed-out': 'Not signed in', ready: agent.models.length ? `Signed in, ${agent.models.length} models` : 'Signed in' }[agent.state];
  const head = el('div', { className: 'row' },
    el('div', {}, agent.label, el('p', { textContent: `${agent.plan} · ${status}` })),
    !agent.job && el('div', { className: 'actions' },
      ...agent.state === 'missing' ? [action('Install', 'install')]
        : agent.state === 'signed-out' ? [action('Sign in', 'login')]
        : [action('Check', 'check'), action('Sign in again', 'login'), action('Update', 'install')]));
  if (!agent.job) {
    codes.delete(agent.id);
    return el('li', { className: 'stacked' }, head, error);
  }
  if (!codes.has(agent.id)) codes.set(agent.id, el('input', { autocomplete: 'off', placeholder: 'Paste the code here, if it asks for one', 'aria-label': `Code for ${agent.label}` }));
  const code = codes.get(agent.id);
  const send = el('button', { className: 'secondary', textContent: 'Send' });
  const form = el('form', { className: 'inline' }, code, send);
  form.onsubmit = working(send, error, async () => {
    await api('POST', `/agents/${agent.id}/input`, { text: code.value });
    code.value = '';
  });
  return el('li', { className: 'stacked' }, head,
    el('pre', { className: 'output', role: 'log' }, ...linked(agent.job.output || (agent.job.kind === 'install' ? 'Installing…' : 'Starting the sign-in…'))),
    agent.job.kind === 'login' && form,
    el('div', { className: 'actions' }, action('Cancel', 'cancel')), error);
}

function renderAgents() {
  const list = $('agents');
  if (!list) return;
  const typing = list.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' ? document.activeElement : undefined;
  list.replaceChildren(...state.agents.map(agentRow));
  if (typing?.isConnected) typing.focus();
}

async function modelsPane() {
  const listError = el('p', { className: 'error', role: 'alert' });
  const list = el('ul', { className: 'list' }, ...state.connections.map((connection) => {
    const remove = el('button', { className: 'text-button danger', textContent: 'Remove' });
    remove.onclick = working(remove, listError, async () => {
      if (!confirm(`Remove ${connection.label}? Chats that use it will need another model.`)) return;
      const { revoked } = await api('DELETE', `/connections/${connection.id}`);
      modelLists.delete(connection.id);
      await refreshState();
      openSettings('models', revoked ? undefined : 'Removed here, but OpenAI did not confirm it. To be sure, disconnect Vantage in your ChatGPT settings too.');
    });
    const again = el('button', { className: 'text-button', textContent: 'Sign in again' });
    again.onclick = working(again, listError, () => signInWithChatGpt(connection.id));
    return el('li', {},
      el('div', {}, connection.label, el('p', { textContent: new URL(connection.baseUrl).host })),
      el('div', { className: 'actions' }, connection.auth === 'chatgpt' && again, remove));
  }));

  const chatgpt = el('button', { className: 'secondary', textContent: 'Sign in with ChatGPT' });
  const chatgptError = el('p', { className: 'error', role: 'alert' });
  chatgpt.onclick = working(chatgpt, chatgptError, () => signInWithChatGpt());

  const provider = el('select', {}, ...state.presets.map((preset) => el('option', { value: preset.id, textContent: preset.label })), el('option', { value: '', textContent: 'Another server' }));
  const key = el('input', { type: 'password', autocomplete: 'off', required: true });
  const address = el('input', { type: 'url', placeholder: 'http://host:8080/v1' });
  const protocol = el('select', {}, el('option', { value: 'chat', textContent: 'OpenAI Chat Completions' }), el('option', { value: 'responses', textContent: 'OpenAI Responses' }), el('option', { value: 'anthropic', textContent: 'Anthropic Messages' }));
  const limit = el('input', { type: 'number', min: 2000, value: 32000 });
  const custom = el('div', { className: 'group' }, field('Address', address), field('Format', protocol), field('Summarise a chat once it reaches this many tokens', limit));
  const keyField = field('API key', key);
  const sync = () => {
    custom.hidden = provider.value !== '';
    address.required = provider.value === '';
    key.required = provider.value !== '';
    keyField.firstChild.textContent = provider.value ? 'API key' : 'API key, if it needs one';
  };
  provider.onchange = sync;
  sync();
  const button = el('button', { className: 'primary', textContent: 'Connect' });
  const error = el('p', { className: 'error', role: 'alert' });
  const form = el('form', {}, field('Provider', provider), custom, keyField, el('div', { className: 'actions' }, button), error);
  form.onsubmit = working(button, error, async () => {
    const { connection, models } = await api('POST', '/connections', provider.value
      ? { preset: provider.value, key: key.value }
      : { baseUrl: address.value, protocol: protocol.value, contextLimit: Number(limit.value), ...(key.value && { key: key.value }) });
    modelLists.set(connection.id, models);
    await refreshState();
    openSettings('models');
  });

  return [
    el('section', {}, el('h3', { textContent: 'Subscriptions' }),
      el('p', { textContent: 'Each plan runs through its maker’s own program, installed on your server and signed in by you. Vantage never sees your password. For Claude’s plan usage it reads the saved login, without changing it.' }),
      el('ul', { className: 'list', id: 'agents' }, ...state.agents.map(agentRow))),
    ...(state.connections.length ? [el('section', {}, el('h3', { textContent: 'Connected' }), list, listError)] : []),
    el('section', { className: 'group' }, el('h3', { textContent: 'ChatGPT plan without Codex' }),
      el('p', { textContent: 'Connects to OpenAI directly. Requests count toward your plan’s limits, which OpenAI only shows on its own site this way.' }),
      el('div', { className: 'actions' }, chatgpt), chatgptError),
    el('section', {}, el('h3', { textContent: 'Use an API key' }), form),
  ];
}

/** Saves a setting the moment it changes, and says so if that fails. */
function saver(error) {
  return async (change) => {
    error.textContent = '';
    try {
      await api('PUT', '/settings', change);
      Object.assign(state.settings, change);
      renderSessions();
    } catch (failure) {
      error.textContent = failure.message;
    }
  };
}

/** Rules in the user's own words, which "Approve for me" follows. */
function rulesSections(save) {
  const rules = state.settings.rules;
  const change = async (next) => {
    await save({ rules: next });
    openSettings('permissions');
  };
  const section = (kind, title, about, placeholder) => {
    const add = el('input', { 'aria-label': title, placeholder, maxLength: 300, autocomplete: 'off' });
    const form = el('form', { className: 'add-rule' }, add, el('button', { className: 'secondary', textContent: 'Add' }));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (add.value.trim()) change({ ...rules, [kind]: [...rules[kind], add.value.trim()] });
    };
    return el('section', { className: 'group' }, el('h3', { textContent: title }), el('p', { textContent: about }),
      rules[kind].length > 0 && el('ul', { className: 'list' }, ...rules[kind].map((rule, index) => el('li', {}, el('div', { textContent: rule }),
        el('button', { type: 'button', className: 'text-button danger', textContent: 'Delete', onclick: () => change({ ...rules, [kind]: rules[kind].filter((_, at) => at !== index) }) })))),
      form);
  };
  return [
    section('allow', 'Approve for me: go ahead with', 'Write what the bot may do without asking, in your own words. Used when a chat is on “Approve for me”.', 'Reading and sorting my email'),
    section('ask', 'Approve for me: always ask me before', 'These win over everything else, including the rules above.', 'Deleting anything outside the workspace'),
  ];
}

async function permissionsPane() {
  const { settings } = state;
  const error = el('p', { className: 'error', role: 'alert' });
  const save = saver(error);
  const limit = (label, key, hint) => field(label, el('input', {
    type: 'number', min: 1, step: 1, inputMode: 'numeric', placeholder: 'No limit', value: settings[key] ?? '',
    onchange: (event) => save({ [key]: event.target.value ? Number(event.target.value) : null }), title: hint,
  }));
  return [
    el('section', { className: 'group' }, el('h3', { textContent: 'How much may it do by itself?' }),
      ...Object.entries(MODES).map(([id, [name, about]]) => el('label', { className: 'check' },
        el('input', { type: 'radio', name: 'mode', checked: settings.mode === id, onchange: () => save({ mode: id }) }),
        el('div', {}, name, el('p', { textContent: about })))),
      el('p', { textContent: 'The same rule covers the main chat and every agent it hands work to. You can set another one for a single chat next to the message box.' })),
    ...rulesSections(save),
    el('section', { className: 'group' }, el('h3', { textContent: 'Limits' }),
      el('p', { textContent: 'There are none unless you set one. At a limit the bot pauses and asks if it should go on.' }),
      limit('Steps in one go', 'limitSteps', 'Model replies and tool calls since your last message'),
      limit('Tokens in 24 hours', 'limitTokens', 'Across all chats')),
    error,
  ];
}

const PERSONAS = { amadeus: ['Amadeus', 'Sharp, curious and dry, after the AI in Steins;Gate.'], blank: ['Blank slate', 'No preset character. One forms over time.'] };
/** What each built-in plugin lets a bot do. Installed plugins and add-ons go by their own names. */
const PLUGINS = {
  memory: 'Memory', routines: 'Routines', shell: 'Commands on the server', web: 'Web search and pages', email: 'Email', skills: 'Skills',
  secrets: 'Passwords and keys', computer: 'Seeing and using the browser, and handing it to you', notify: 'Alerts to you', delegate: 'Other models', bots: 'Other bots', goals: 'Goals',
};
/** What to say under a bot once the pane has been drawn again after a change. */
let botNote;

async function botsPane() {
  const { plugins, servers } = await api('GET', '/plugins');
  // The loop's own tools come with every bot.
  const choices = [
    ...plugins.filter((plugin) => plugin.tools.length && !['control', 'mcp'].includes(plugin.name)).map((plugin) => [plugin.name, PLUGINS[plugin.name] ?? plugin.name]),
    ...servers.map((server) => [server.name, server.name]),
  ];
  const shown = botNote;
  botNote = undefined;
  const reopen = async (key, text) => {
    botNote = text && { key, text };
    await refreshState();
    renderSessions();
    openSettings('bots');
  };

  const editor = (bot) => {
    const key = bot?.id ?? 'new';
    const error = el('p', { className: 'error', role: 'alert' });
    const name = el('input', { required: true, maxLength: 40, autocomplete: 'off', value: bot?.name ?? '' });
    const personas = state.personas.map((id) => el('label', { className: 'check' },
      el('input', { type: 'radio', name: `persona-${key}`, value: id, checked: (bot?.persona ?? 'blank') === id }),
      el('div', {}, PERSONAS[id][0], el('p', { textContent: PERSONAS[id][1] }))));
    const instructions = el('textarea', { className: 'plain', value: bot?.instructions ?? '', placeholder: 'What this bot is for, what matters to you, and how you like things done' });
    const model = el('select', {}, el('option', { value: AUTO, textContent: 'Let Vantage pick' }), ...modelOptions(modelGroups()));
    const saved = bot?.model && JSON.stringify([bot.model.connectionId, bot.model.model]);
    model.value = saved || AUTO;
    if (saved && model.value !== saved) model.prepend(el('option', { value: saved, textContent: `${bot.model.model || 'Its model'} (not available now)`, selected: true }));
    const mode = el('select', {}, el('option', { value: '', textContent: 'As set under Permissions' }), ...Object.entries(MODES).map(([value, [textContent]]) => el('option', { value, textContent })));
    mode.value = bot?.mode ?? '';
    const all = el('input', { type: 'checkbox', checked: !bot?.tools });
    const boxes = choices.map(([id, label]) => [id, label, el('input', { type: 'checkbox', checked: !bot?.tools || bot.tools.includes(id) })]);
    const list = el('div', { className: 'group', hidden: all.checked }, ...boxes.map(([, label, box]) => el('label', { className: 'check' }, box, el('div', { textContent: label }))));
    all.onchange = () => { list.hidden = all.checked; };
    const save = el('button', { className: 'primary', textContent: bot ? 'Save' : 'Add bot' });
    const heir = state.bots.find((other) => other.id !== bot?.id);
    const remove = bot && heir && el('button', { type: 'button', className: 'text-button danger', textContent: 'Delete' });
    const form = el('form', {},
      field('Name', name),
      el('div', { className: 'group' }, el('h4', { textContent: 'Personality' }), ...personas),
      field('Standing instructions', instructions),
      el('div', { className: 'pair' }, field('Model for new chats', model), field('Permissions', mode)),
      el('div', { className: 'group' }, el('h4', { textContent: 'Tools' }),
        el('label', { className: 'check' }, all, el('div', {}, 'All of them', el('p', { textContent: 'Including ones you add later.' }))), list),
      el('div', { className: 'actions' }, save, remove),
      el('p', { role: 'status', textContent: shown?.key === key ? shown.text : '' }), error);
    form.onsubmit = working(save, error, async () => {
      const [connectionId, picked] = model.value === AUTO ? [] : JSON.parse(model.value);
      const body = {
        name: name.value, persona: form.querySelector(`input[name="persona-${key}"]:checked`).value, instructions: instructions.value,
        mode: mode.value || null, model: connectionId === undefined ? null : { connectionId, model: picked },
        // A name not listed here, such as a plugin that failed to start, stays as it was.
        tools: all.checked ? null : [...boxes.filter(([, , box]) => box.checked).map(([id]) => id), ...(bot?.tools ?? []).filter((id) => !choices.some(([choice]) => choice === id))],
      };
      const done = bot ? await api('PUT', `/bots/${bot.id}`, body) : await api('POST', '/bots', body);
      await reopen(done.id, bot ? 'Saved. New chats with it use these settings.' : 'Added. Pick it next to the message box when you start a chat.');
    });
    if (remove) {
      remove.onclick = working(remove, error, async () => {
        if (!confirm(`Delete ${bot.name}? Its chats move to ${heir.name}. What it learned stays, for every bot to use.`)) return;
        await api('DELETE', `/bots/${bot.id}`);
        if (nextBot === bot.id) nextBot = undefined;
        await reopen();
      });
    }
    return form;
  };

  return [
    el('p', { textContent: 'Each bot has its own name, character, instructions, model, permissions, tools and memory. What they learn about you, they share. Bots can hand work to each other. New chats go to the first one unless you pick another, and Telegram, Slack and Discord always do.' }),
    el('section', {},
      ...state.bots.map((bot, index) => el('details', { className: 'channel', open: shown?.key === bot.id },
        el('summary', {}, icon('chevron'), faceOf(bot, 32), bot.name, index === 0 && el('span', { className: 'badge on', textContent: 'First' })), editor(bot))),
      el('details', { className: 'channel' }, el('summary', {}, icon('chevron'), 'Add a bot'), editor())),
  ];
}

async function behaviourPane() {
  const { settings } = state;
  const error = el('p', { className: 'error', role: 'alert' });
  const save = saver(error);
  const effort = el('select', { onchange: () => save({ effort: effort.value }) },
    ...[['low', 'Low: fastest and cheapest'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max: slowest and most thorough']].map(([value, textContent]) => el('option', { value, textContent, selected: settings.effort === value })));
  return [
    el('section', { className: 'group' }, el('h3', { textContent: 'Thinking effort' }), effort, el('p', { textContent: 'For chats where you have not picked one next to the model. A model without this level uses the nearest one it has. Subscription agents use their own setting.' })),
    el('section', { className: 'group' }, el('h3', { textContent: 'Learning' }),
      el('label', { className: 'check' },
        el('input', { type: 'checkbox', checked: settings.reviewMemory, onchange: (event) => save({ reviewMemory: event.target.checked }) }),
        el('div', {}, 'Learn from finished chats', el('p', { textContent: 'Five minutes after a chat goes quiet, its model looks back over it and updates the memory. Costs a little extra.' })))),
    error,
  ];
}

const CHANNELS = {
  email: ['Email', 'Through any mail server, such as your email provider’s. Port 465 is encrypted from the start, 587 switches to it.', [
    ['host', 'Mail server', 'smtp.example.com'], ['port', 'Port', '465', 'number'], ['user', 'User name', 'Often the email address'],
    ['password', 'Password', 'An app password, if the provider has them', 'password'], ['from', 'From', 'vantage@example.com', 'email'], ['to', 'To', 'you@example.com', 'email'],
  ]],
  webhook: ['Webhook', 'A POST with JSON to any address. Slack and Discord show it as a message.', [
    ['url', 'Address', 'https://hooks.slack.com/services/…', 'url'],
  ]],
  sms: ['Text message', 'Through Twilio, which charges per message. Use numbers with a + and the country code.', [
    ['sid', 'Account SID', 'AC…'], ['token', 'Auth token', '', 'password'], ['from', 'From', '+15551234567', 'tel'], ['to', 'To', '+15557654321', 'tel'],
  ]],
  telegram: ['Telegram', 'Chat with the bot from Telegram, answer its questions with a tap, and get alerts there. In Telegram, ask @BotFather for a new bot, then paste the token it gives you.', [
    ['token', 'Bot token', '123456789:AAH…', 'password'],
  ]],
  slack: ['Slack', 'Chat with the bot from Slack, answer its questions with a tap, and get alerts there. Make a Slack app as the README shows, then paste its two tokens.', [
    ['appToken', 'App-level token', 'xapp-…', 'password'], ['botToken', 'Bot token', 'xoxb-…', 'password'],
  ]],
  discord: ['Discord', 'Chat with the bot from Discord, answer its questions with a tap, and get alerts there. Make a Discord bot as the README shows, then paste its token.', [
    ['token', 'Bot token', '', 'password'],
  ]],
};
/** Never sent back from the server: left empty, the saved one stays. */
const SECRET_FIELDS = new Set(['password', 'url', 'token', 'appToken', 'botToken']);
/** How to pair each chat app, and where to write to it once paired. */
const PAIRING = {
  telegram: (bot) => bot.paired
    ? el('p', { className: 'soft' }, 'Paired. Write to ', el('a', { href: `https://t.me/${bot.bot}`, target: '_blank', rel: 'noopener', textContent: `@${bot.bot}` }), ' in Telegram.')
    : el('p', {}, 'Now open ', el('a', { href: `https://t.me/${bot.bot}?start=${bot.pairing}`, target: '_blank', rel: 'noopener', textContent: `t.me/${bot.bot}` }),
      ' where you use Telegram and press Start. Only the account that does this can use the bot.'),
  slack: (bot) => bot.paired
    ? el('p', { className: 'soft', textContent: `Paired. Write to @${bot.bot} in ${bot.team}.` })
    : el('p', {}, `Now open a direct message with @${bot.bot} in ${bot.team} and send it this code: `, el('code', { textContent: bot.pairing }),
      '. Only the account that does this can use the bot.'),
  discord: (bot) => bot.paired
    ? el('p', { className: 'soft', textContent: `Paired. Write to @${bot.bot} in Discord.` })
    : el('p', {}, 'Now ', el('a', { href: `https://discord.com/oauth2/authorize?client_id=${bot.app}&scope=bot`, target: '_blank', rel: 'noopener', textContent: 'add the bot to a server of yours' }),
      `, then send @${bot.bot} this code in a direct message: `, el('code', { textContent: bot.pairing }), '. Only the account that does this can use the bot.'),
};
const OPTIONAL_FIELDS = new Set(['user', 'password']);
/** What to say under a channel once the pane has been drawn again after a change. */
let alertNote;

async function alertsPane() {
  const saved = state.settings.alerts;
  const channel = ([id, [name, about, fields]]) => {
    const on = !!saved[id];
    const error = el('p', { className: 'error', role: 'alert' });
    const note = el('p', { role: 'status' });
    const inputs = fields.map(([key, label, placeholder, type = 'text']) => {
      const secret = SECRET_FIELDS.has(key);
      return field(label, el('input', {
        name: key, type, autocomplete: 'off', spellcheck: false,
        placeholder: secret && on ? `${key === 'url' ? saved[id].url : 'Saved'}. Leave empty to keep it.` : placeholder,
        value: secret ? '' : saved[id]?.[key] ?? '', required: !OPTIONAL_FIELDS.has(key) && !(secret && on),
      }));
    });
    const save = el('button', { className: 'primary', textContent: on ? 'Save' : 'Turn on' });
    const test = el('button', { type: 'button', className: 'secondary', textContent: 'Send a test' });
    const off = el('button', { type: 'button', className: 'text-button danger', textContent: 'Turn off' });
    if (alertNote?.id === id) note.textContent = alertNote.text;
    const bot = PAIRING[id] && saved[id];
    const pairing = bot && PAIRING[id](bot);
    const form = el('form', {}, el('p', { textContent: about }), pairing,
      ...(id === 'email' ? [0, 2, 4].map((start) => el('div', { className: 'pair' }, ...inputs.slice(start, start + 2))) : inputs),
      el('div', { className: 'actions' }, save, ...(on ? [test, off] : [])), note, error);
    const reopen = (text) => {
      alertNote = text && { id, text };
      openSettings('alerts');
    };
    form.onsubmit = working(save, error, async () => {
      const body = Object.fromEntries([...new FormData(form)].filter(([key, value]) => value !== '' || !SECRET_FIELDS.has(key)));
      state.settings.alerts = await api('PUT', `/alerts/${id}`, body);
      reopen('Saved. Send a test to make sure it arrives.');
    });
    test.onclick = working(test, error, async () => {
      note.textContent = '';
      await api('POST', `/alerts/${id}/test`);
      note.textContent = 'Sent. It should arrive within a minute.';
    });
    off.onclick = working(off, error, async () => {
      state.settings.alerts = await api('PUT', `/alerts/${id}`, { off: true });
      reopen();
    });
    return el('details', { className: 'channel', open: on || alertNote?.id === id },
      el('summary', {}, icon('chevron'), name, el('span', { className: `badge${on ? ' on' : ''}`, textContent: !on ? 'Off' : bot && !bot.paired ? 'Not paired' : 'On' })), form);
  };
  const nodes = [
    el('p', { textContent: 'When the bot waits for your answer, hits an error or gets stuck, it tells you here too, so you hear of it with the app closed. One message per chat and kind every two minutes at most.' }),
    el('section', {}, ...Object.entries(CHANNELS).map(channel)),
  ];
  alertNote = undefined;
  return nodes;
}

async function accountPane() {
  const theme = localStorage.getItem('theme') ?? 'system';
  const themes = el('div', { className: 'segmented', role: 'radiogroup', 'aria-label': 'Appearance' },
    ...[['system', 'Automatic'], ['dark', 'Dark'], ['light', 'Light']].map(([value, label]) =>
      el('label', {}, el('input', { type: 'radio', name: 'theme', value, checked: theme === value, onchange: () => setTheme(value) }), label)));
  const left = state.settings.recoveryCodes;
  const error = el('p', { className: 'error', role: 'alert' });
  const signOut = el('button', { className: 'secondary', textContent: 'Sign out' });
  const passkeys = await api('GET', '/passkeys');
  const name = el('input', { required: true, maxLength: 60, placeholder: 'My phone', autocomplete: 'off' });
  const code = el('input', state.settings.twoStep ? { required: true, inputMode: 'numeric', maxLength: 24, placeholder: '123456', autocomplete: 'one-time-code' }
    : { required: true, type: 'password', autocomplete: 'off' });
  const add = el('button', { className: 'primary', textContent: 'Add a passkey' });
  const addError = el('p', { className: 'error', role: 'alert' });
  const addPasskey = el('form', {}, el('div', { className: 'pair' }, field('Name', name), field(state.settings.twoStep ? 'Code from your authenticator app' : 'Access token', code)),
    el('div', { className: 'actions' }, add), addError);
  addPasskey.onsubmit = working(add, addError, async () => {
    const options = await api('POST', '/passkeys/start', { code: code.value });
    const { response } = await passkeyWindow(navigator.credentials.create({ publicKey: {
      ...options, challenge: fromBase64url(options.challenge), user: { ...options.user, id: fromBase64url(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((item) => ({ ...item, id: fromBase64url(item.id) })),
    } }));
    await api('POST', '/passkeys', {
      name: name.value, clientData: toBase64url(response.clientDataJSON), authenticatorData: toBase64url(response.getAuthenticatorData()),
      publicKey: toBase64url(response.getPublicKey()), algorithm: response.getPublicKeyAlgorithm(),
    });
    openSettings('account');
  });
  signOut.onclick = working(signOut, error, async () => {
    await api('POST', '/logout');
    showLogin();
  });
  return [
    el('section', { className: 'group' }, el('h3', { textContent: 'Appearance' }), themes, el('p', { textContent: 'Automatic follows this device.' })),
    el('section', { className: 'group' }, el('h3', { textContent: 'Two-step sign-in' }), ...(state.settings.twoStep ? [
      el('p', { textContent: `On. Signing in takes the access token and a code from your authenticator app. ${left} of 10 recovery codes left${left < 3 ? ', so make new ones soon' : ''}.` }),
      el('p', {}, 'For a new or lost phone, or new recovery codes, run this on the server: ', el('code', { textContent: 'as-vantage podman exec -it vantage node src/setup.ts --new-2fa' })),
    ] : [
      el('p', {}, el('strong', { textContent: 'Off.' }), ' Anyone who has the access token can sign in. To ask for a code from an authenticator app as well, run this on the server: ', el('code', { textContent: 'as-vantage podman exec -it vantage node src/setup.ts --new-2fa' })),
    ])),
    (passkeysWork || passkeys.length > 0) && el('section', { className: 'group' }, el('h3', { textContent: 'Passkeys' }),
      el('p', { textContent: 'Sign in with your fingerprint, face or screen lock instead of the access token and code. Removing one also signs out your other browsers.' }),
      ...removable(passkeys, (key) => [key.name, `Added ${when(key.createdAt)}${key.usedAt ? `, last used ${when(key.usedAt)}` : ''}`], 'Remove', '/passkeys', 'None yet.'),
      passkeysWork && addPasskey),
    el('section', { className: 'group' }, el('h3', { textContent: 'This browser' }), el('p', { textContent: 'Stays signed in for 30 days.' }), el('div', { className: 'actions' }, signOut), error),
  ].filter(Boolean);
}

/** A list whose rows can each be removed. */
function removable(items, describe, label, path, empty) {
  const error = el('p', { className: 'error', role: 'alert' });
  if (!items.length) return [el('p', { textContent: empty })];
  return [error, el('ul', { className: 'list' }, ...items.map((item) => {
    const button = el('button', { className: 'text-button danger', textContent: label });
    const [title, detail] = describe(item);
    const row = el('li', {}, el('div', {}, title, el('p', { textContent: detail })), button);
    button.onclick = working(button, error, async () => {
      await api('DELETE', `${path}/${item.id}`);
      row.remove();
    });
    return row;
  }))];
}

async function memoryPane() {
  const kinds = { profile: 'About you', fact: 'Fact', lesson: 'Lesson' };
  const whose = (item) => state.bots.length > 1 && (state.bots.find((bot) => bot.id === item.botId)?.name ?? 'Every bot');
  return removable(await api('GET', '/memories'), (item) => [item.content, [kinds[item.kind], whose(item), when(item.createdAt)].filter(Boolean).join(' · ')], 'Forget', '/memories',
    'Nothing yet. Vantage saves what will help in later chats, and you can ask it to remember something.');
}

const TRIGGERS = {
  time: (routine) => `${routine.everyMs ? `Every ${minutes(routine.everyMs)}` : 'Once'}. Next ${when(routine.nextAt)}.`,
  webhook: () => 'When its address is called.',
  watch: (routine) => `When ${routine.config.url} changes. Looks every ${minutes(routine.everyMs)}.`,
  mail: (routine) => `When mail comes${routine.config.from?.length ? ` from ${routine.config.from.join(', ')}` : ''}. Looks every ${minutes(routine.everyMs)}.`,
};
const minutes = (ms) => (ms === 604_800_000 ? 'week' : ms === 86_400_000 ? 'day' : ms === 3_600_000 ? 'hour'
  : !(ms % 86_400_000) ? `${ms / 86_400_000} days` : !(ms % 3_600_000) ? `${ms / 3_600_000} hours` : `${ms / 60_000} min`);

async function routinesPane() {
  const [list, saved] = await Promise.all([api('GET', '/routines'), api('GET', '/workflows')]);
  if (!list.length) return [el('p', { textContent: 'No routines yet. Ask for something like “every morning at 8, brief me on the news”, “tell me when this page changes”, or “when Dana emails, draft a reply”.' }), workflowsGroup(saved)];
  const error = el('p', { className: 'error', role: 'alert' });
  const action = (label, work, danger) => {
    const button = el('button', { className: `text-button${danger ? ' danger' : ''}`, type: 'button', textContent: label });
    button.onclick = working(button, error, work);
    return button;
  };
  const rows = list.map((routine) => {
    const chat = sessions.find((session) => session.id === routine.sessionId);
    const last = routine.runs[0];
    const status = [
      routine.paused ? 'Paused.' : TRIGGERS[routine.kind](routine),
      last ? `Last ran ${when(last.at)}, ${last.why.toLowerCase()}.` : 'Has not run yet.',
    ].join(' ');
    const details = el('div', {}, routine.config.workflow ? `Runs the workflow “${routine.config.workflow}”.` : routine.prompt, el('p', { textContent: status }));
    if (chat) details.append(el('p', {}, 'In ', el('a', { href: `#/c/${chat.id}`, textContent: chat.title, onclick: () => $('settings').close() }), '.'));
    if (routine.error) details.append(el('p', { className: 'error', textContent: `The last look failed: ${routine.error}` }));
    if (routine.kind === 'webhook') {
      const address = el('code', { textContent: `${location.origin}/hooks/${routine.id}` });
      const key = el('code', { textContent: '••••••••' });
      const show = action('Show key', async () => {
        key.textContent = (await api('GET', `/routines/${routine.id}/key`)).key;
        show.remove();
      });
      details.append(el('p', {}, 'Address ', address), el('p', {}, 'Key ', key, ' ', show),
        el('p', { textContent: 'Send the key as “Authorization: Bearer <key>”, or add ?key=<key> to the address. For GitHub, put the key in the webhook’s Secret field.' }));
    }
    const redraw = async (work) => {
      await work();
      openSettings('routines');
    };
    const buttons = el('div', { className: 'actions' },
      action('Run now', () => redraw(() => api('POST', `/routines/${routine.id}/run`))),
      action(routine.paused ? 'Resume' : 'Pause', () => redraw(() => api('PUT', `/routines/${routine.id}`, { paused: !routine.paused }))),
      action('Delete', () => redraw(() => api('DELETE', `/routines/${routine.id}`)), true));
    return el('li', {}, details, buttons);
  });
  return [error, el('ul', { className: 'list' }, ...rows), workflowsGroup(saved)];
}

/** A step's input the way a permission card shows it: the command alone if that is all there is. */
const said = (input) => {
  const values = Object.values(input);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : JSON.stringify(input);
};

/** Chores saved from a chat: their steps, a field for each value that changes, and what the last run returned. */
function workflowsGroup(saved) {
  const error = el('p', { className: 'error', role: 'alert' });
  const rows = saved.map((workflow) => {
    const inputs = workflow.params.map((param) => [param.name, el('input', { required: true })]);
    const output = el('pre', { className: 'output', role: 'log', hidden: true });
    const run = el('button', { className: 'text-button', type: 'submit', textContent: 'Run' });
    const remove = el('button', { className: 'text-button danger', type: 'button', textContent: 'Delete' });
    const form = el('form', {}, ...inputs.map(([, input], index) => field(workflow.params[index].description, input)), el('div', { className: 'actions' }, run, remove));
    form.onsubmit = working(run, error, async () => {
      const sessionId = current ?? sessions[0]?.id;
      if (!sessionId) throw new Error('Start a chat first. A run asks there when a step needs your OK.');
      output.hidden = false;
      output.textContent = 'Running…';
      const result = await api('POST', `/workflows/${workflow.id}/run`, { sessionId, arguments: Object.fromEntries(inputs.map(([name, input]) => [name, input.value])) })
        .catch((failure) => { output.hidden = true; throw failure; });
      output.textContent = result.text;
      if (!result.ok) error.textContent = `“${workflow.name}” stopped at a step that failed.`;
    });
    remove.onclick = working(remove, error, async () => {
      await api('DELETE', `/workflows/${workflow.id}`);
      openSettings('routines');
    });
    const steps = workflow.steps.map((step, index) => el('p', {}, `${index + 1}. ${step.tool} `, el('code', { textContent: said(step.input) })));
    return el('li', { className: 'stacked' }, el('div', {}, workflow.name, el('p', { textContent: workflow.description }), ...steps), form, output);
  });
  return el('section', { className: 'group' }, el('h3', { textContent: 'Workflows' }),
    el('p', { textContent: 'Chores the bot did once and saved. They run again step by step without a model, so they cost nothing. Ask the bot to save one after a chore, or to run one on a schedule. Run uses the open chat’s permissions, and asks there if a step needs your OK.' }),
    ...(saved.length ? [error, el('ul', { className: 'list' }, ...rows)] : [el('p', { textContent: 'None yet.' })]));
}

/** What to say in a Tools section once the pane has been drawn again after a change. */
let toolsNote;
/** The section whose app the user went off to sign in to, in another tab. */
let signingIn;
window.addEventListener('focus', () => {
  if (!signingIn || !$('settings').open || tab !== 'tools') return;
  toolsNote = { key: signingIn, text: '' };
  signingIn = undefined;
  openSettings('tools');
});

const serverBadge = (server) => (server?.connected ? 'On' : server?.signIn ? 'Sign in' : server?.error ? 'Off' : 'Starting');

async function toolsPane() {
  const tools = await api('GET', '/tools');
  const shown = toolsNote;
  toolsNote = undefined;
  const reopen = (key, text) => {
    toolsNote = text && { key, text };
    openSettings('tools');
  };
  const block = (key, name, badge, on, ...body) => el('details', { className: 'channel', open: shown?.key.split(':')[0] === key },
    el('summary', {}, icon('chevron'), name, el('span', { className: `badge${on ? ' on' : ''}`, textContent: badge })), ...body);
  const input = (name, label, options = {}) => field(label, el('input', { name, autocomplete: 'off', spellcheck: false, ...options }));
  /** A form whose empty fields are left out, so a saved secret stays as it is. */
  const form = (key, children, label, submit, extras = []) => {
    const error = el('p', { className: 'error', role: 'alert' });
    const save = el('button', { className: 'primary', textContent: label });
    const buttons = extras.map(([text, action]) => {
      const button = el('button', { type: 'button', className: 'text-button danger', textContent: text });
      button.onclick = working(button, error, action);
      return button;
    });
    const node = el('form', {}, ...children, el('div', { className: 'actions' }, save, ...buttons),
      el('p', { role: 'status', textContent: shown?.key === key ? shown.text : '' }), error);
    node.onsubmit = working(save, error, () => submit(Object.fromEntries([...new FormData(node)].filter(([, value]) => value !== ''))));
    return node;
  };
  const saved = 'Saved. Leave empty to keep it.';
  /** How a server is doing, with a way to sign in to it when it asks, and to take it out. */
  const serverRows = (key, name, server) => {
    const status = el('p', { className: server?.error && !server.signIn ? 'error' : 'soft', textContent: server?.connected ? `Connected, with ${server.tools} tools.` : server?.error ?? 'Starting…' });
    const remove = async () => {
      await api('DELETE', `/addons/${name}`);
      reopen(key);
    };
    if (!server?.signIn) return [status, form(key, [], 'Check again', async () => reopen(key), [['Remove', remove]])];
    const error = el('p', { className: 'error', role: 'alert' });
    const removeButton = el('button', { type: 'button', className: 'text-button danger', textContent: 'Remove' });
    removeButton.onclick = working(removeButton, error, remove);
    const signIn = el('a', { className: 'primary', href: server.signIn, target: '_blank', rel: 'noopener', textContent: 'Sign in', onclick: () => { signingIn = key; } });
    return [status, el('div', { className: 'actions' }, signIn, removeButton), error];
  };

  const brave = tools.search.brave;
  const search = block('search', 'Web search', brave ? 'Brave' : 'Keyless', true,
    el('p', { textContent: 'The bot searches the web and reads pages as text. Without a key it reads DuckDuckGo’s results page, slowly, and that can turn a server away. A Brave Search API key makes search dependable.' }),
    form('search', [input('key', 'Brave Search API key', { type: 'password', required: !brave, placeholder: brave ? saved : '' })], 'Save',
      async ({ key }) => {
        if (key) await api('PUT', '/tools/search', { key });
        reopen('search', 'Saved. The key works.');
      },
      brave ? [['Remove key', async () => { await api('PUT', '/tools/search', { off: true }); reopen(); }]] : []));

  const voice = tools.voice;
  const aloud = tools.speech;
  const speech = block('voice', 'Voice', voice || aloud ? 'On' : 'Off', !!(voice || aloud),
    el('p', { textContent: 'Speak instead of typing, in the app and with voice notes in Telegram. Any service with OpenAI’s speech-to-text API works: OpenAI with gpt-4o-mini-transcribe, Groq at https://api.groq.com/openai/v1 with whisper-large-v3-turbo, or a Whisper server of your own.' }),
    form('voice', [
      input('url', 'Address', { type: 'url', required: true, value: voice?.url ?? 'https://api.openai.com/v1' }),
      input('key', 'API key', { type: 'password', placeholder: voice?.key ? saved : 'Not needed for a server of your own' }),
      input('model', 'Model', { required: true, value: voice?.model ?? 'gpt-4o-mini-transcribe' }),
    ], voice ? 'Save' : 'Turn on', async (values) => {
      await api('PUT', '/tools/voice', values);
      state.settings.voice = true;
      renderVoice();
      reopen('voice', 'It works. The microphone is next to the message box.');
    }, voice ? [['Turn off', async () => {
      await api('PUT', '/tools/voice', { off: true });
      state.settings.voice = false;
      renderVoice();
      reopen();
    }]] : []),
    el('p', { textContent: 'Hear replies read aloud. Each reply gets a Listen button, and the answer to something you said out loud plays by itself, here and as a voice note in Telegram. Any service with OpenAI’s text-to-speech API works: Kokoro-FastAPI on a server of your own, with the model kokoro and a voice such as af_heart, or OpenAI with gpt-4o-mini-tts and a voice such as coral, until OpenAI retires it in January 2027.' }),
    form('voice:speech', [
      input('url', 'Address', { type: 'url', required: true, value: aloud?.url ?? voice?.url ?? 'https://api.openai.com/v1' }),
      input('key', 'API key', { type: 'password', placeholder: aloud?.key ? saved : 'Leave empty to use the key above for the same address' }),
      el('div', { className: 'pair' },
        input('model', 'Model', { required: true, value: aloud?.model ?? '', placeholder: 'kokoro' }),
        input('voice', 'Voice', { required: true, value: aloud?.voice ?? '', placeholder: 'af_heart' })),
    ], aloud ? 'Save' : 'Turn on', async (values) => {
      await api('PUT', '/tools/speech', values);
      state.settings.speech = true;
      connect();
      reopen('voice:speech', 'It works. Each reply has a Listen button now.');
    }, aloud ? [['Turn off', async () => {
      await api('PUT', '/tools/speech', { off: true });
      state.settings.speech = false;
      stopReading();
      connect();
      reopen();
    }]] : []));

  const mail = tools.email;
  const email = block('email', 'Email', mail ? mail.address : 'Off', !!mail,
    el('p', { textContent: 'One mailbox the bot reads, searches, sorts and answers from. Sending, moving and marking mail asks you first, unless the chat has full access. Many providers want an app password here.' }),
    form('email', [
      el('div', { className: 'pair' },
        input('address', 'Email address', { type: 'email', required: true, value: mail?.address ?? '' }),
        input('password', 'Password', { type: 'password', required: !mail, placeholder: mail ? saved : 'An app password, if the provider has them' })),
      el('div', { className: 'pair' },
        input('imapHost', 'IMAP server', { required: true, value: mail?.imapHost ?? '', placeholder: 'imap.example.com' }),
        input('imapPort', 'Port', { type: 'number', value: mail?.imapPort ?? 993 })),
      el('div', { className: 'pair' },
        input('smtpHost', 'SMTP server', { required: true, value: mail?.smtpHost ?? '', placeholder: 'smtp.example.com' }),
        input('smtpPort', 'Port', { type: 'number', value: mail?.smtpPort ?? 465 })),
      input('user', 'User name, if not the address', { value: mail && mail.user !== mail.address ? mail.user : '' }),
    ], mail ? 'Save' : 'Turn on',
    async (body) => {
      await api('PUT', '/tools/email', body);
      reopen('email', 'Signed in to both servers and saved.');
    },
    mail ? [['Turn off', async () => { await api('PUT', '/tools/email', { off: true }); reopen(); }]] : []));

  const addons = tools.addons.map((addon) => {
    const key = `addon-${addon.id}`;
    const server = tools.servers.find((item) => item.name === addon.id);
    if (!addon.added) {
      return block(key, addon.label, 'Off', false, el('p', { textContent: addon.about }),
        form(key, addon.fields.map((item) => input(item.key, item.label, { type: item.secret ? 'password' : 'text', required: true })), 'Add',
          async (values) => {
            await api('PUT', `/addons/${addon.id}`, values);
            reopen(key, 'Added. New chats can use it.');
          }));
    }
    return block(key, addon.label, serverBadge(server), !!server?.connected, el('p', { textContent: addon.about }), ...serverRows(key, addon.id, server));
  });

  const own = tools.servers.filter((server) => !tools.addons.some((addon) => addon.id === server.name));
  const connectors = block('connectors', 'Other apps', own.length ? String(own.length) : 'None', own.some((server) => server.connected),
    el('p', { textContent: 'Any app with an MCP address, such as https://mcp.example.com/mcp. If it asks you to sign in, a button appears here.' }),
    ...own.flatMap((server) => [el('h4', { textContent: server.name }), ...serverRows(`connectors:${server.name}`, server.name, server)]),
    own.length > 0 && el('h4', { textContent: 'Add another' }),
    form('connectors', [
      input('name', 'Name', { required: true, pattern: '[A-Za-z0-9_-]{1,24}', title: 'Up to 24 letters, digits, - or _', placeholder: 'support-desk' }),
      input('url', 'MCP address', { type: 'url', required: true, placeholder: 'https://' }),
      el('details', { className: 'more' }, el('summary', {}, icon('chevron'), 'The app wants Vantage registered first'),
        el('p', { textContent: `Register Vantage there as an OAuth app, with ${location.origin}/connectors/callback as its return address. Then fill in what it gives you.` }),
        input('clientId', 'Client ID'), input('clientSecret', 'Client secret, if it gave one', { type: 'password' })),
    ], 'Add', async ({ name, url, clientId, clientSecret }) => {
      await api('POST', '/connectors', { name, url, clientId, clientSecret });
      reopen('connectors', 'Added. If it asks you to sign in, a button appears above.');
    }));

  const skillError = el('p', { className: 'error', role: 'alert' });
  const skills = el('ul', { className: 'list' }, ...tools.skills.map((skill) => {
    const row = el('li', {}, el('div', {}, skill.name, el('p', { textContent: skill.description })));
    if (skill.own) {
      const remove = el('button', { className: 'text-button danger', textContent: 'Delete' });
      remove.onclick = working(remove, skillError, async () => {
        await api('DELETE', `/skills/${skill.name}`);
        row.remove();
      });
      row.append(remove);
    }
    return row;
  }));

  const { plugins, mcp } = await api('GET', '/plugins');
  const config = el('textarea', { value: mcp, spellcheck: false, placeholder: '{\n  "mcpServers": {\n    "name": {\n      "command": "npx",\n      "args": ["-y", "some-mcp-server"]\n    }\n  }\n}' });
  const configButton = el('button', { className: 'primary', textContent: 'Save and connect' });
  const configError = el('p', { className: 'error', role: 'alert' });
  const configForm = el('form', {}, field('MCP servers, in the usual mcpServers JSON', config), el('div', { className: 'actions' }, configButton), configError);
  configForm.onsubmit = working(configButton, configError, async () => {
    await api('PUT', '/mcp', { config: config.value });
    openSettings('tools');
  });

  const names = await api('GET', '/secrets');
  const secretError = el('p', { className: 'error', role: 'alert' });
  const secrets = block('secrets', 'Secrets', names.length ? String(names.length) : 'None', names.length > 0,
    el('p', { textContent: 'Passwords and keys the bot uses by name, such as {{secret:GITHUB_TOKEN}} in a command or in an add-on’s settings. It never sees the values, and they are hidden again in anything a tool returns. The bot asks for one when it needs it.' }),
    el('p', { textContent: 'For sites that want a code from an authenticator app, save the text key the site shows under “Can’t scan the QR code?”. The bot then signs in with the current code by itself.' }),
    names.length > 0 && el('ul', { className: 'list' }, ...names.map((name) => {
      const remove = el('button', { type: 'button', className: 'text-button danger', textContent: 'Delete' });
      remove.onclick = working(remove, secretError, async () => { await api('DELETE', `/secrets/${name}`); reopen('secrets', `Deleted ${name}.`); });
      return el('li', {}, el('div', {}, el('code', { textContent: name })), remove);
    })),
    secretError,
    form('secrets', [el('div', { className: 'pair' },
      input('name', 'Name', { required: true, pattern: '[A-Z][A-Z0-9_]{0,63}', placeholder: 'GITHUB_TOKEN', title: 'Capital letters, digits and _' }),
      input('value', 'Value', { type: 'password', required: true }))], 'Add',
    async ({ name, value }) => {
      await api('PUT', `/secrets/${name}`, { value });
      reopen('secrets', `Saved ${name}.`);
    }));

  const solver = tools.captcha;
  const solverName = solver.services.find((item) => item.id === solver.service)?.label;
  const captcha = block('captcha', 'CAPTCHAs', solverName ?? 'Off', !!solverName,
    el('p', { textContent: 'When a page asks to prove it is a person, the bot can have a solving service answer and carry on, instead of handing the browser to you. It works for reCAPTCHA and Cloudflare Turnstile. The service charges a little for each one.' }),
    el('p', { textContent: 'Some sites forbid this in their terms, and the services set limits in theirs. Whether to use one is your call.' }),
    form('captcha', [el('div', { className: 'pair' },
      field('Service', el('select', { name: 'service' }, ...solver.services.map(({ id, label }) => el('option', { value: id, textContent: label, selected: id === solver.service })))),
      input('key', 'API key', { type: 'password', required: !solverName, placeholder: solverName ? saved : '' }))],
    solverName ? 'Save' : 'Turn on', async (values) => {
      const { balance } = await api('PUT', '/tools/captcha', values);
      reopen('captcha', `Saved. The key works${typeof balance === 'number' ? `, and $${balance.toFixed(2)} is left` : ''}.`);
    }, solverName ? [['Turn off', async () => { await api('PUT', '/tools/captcha', { off: true }); reopen(); }]] : []));

  return [
    el('p', { textContent: 'What the bot works with beyond the chat. Each tool that changes something outside Vantage asks first, unless the chat has full access.' }),
    el('section', {}, search, speech, email, secrets, captcha),
    el('section', {}, el('h3', { textContent: 'Add-ons' }), ...addons, connectors),
    el('section', {}, el('h3', { textContent: 'Skills' }),
      el('p', { textContent: 'Steps the bot follows for a kind of task. Some come with Vantage. The bot writes its own as it learns, and you can ask it to.' }),
      skills, skillError),
    el('details', { className: 'channel', open: shown?.key === 'advanced' }, el('summary', {}, icon('chevron'), 'Advanced'),
      el('ul', { className: 'list' }, ...plugins.map((plugin) =>
        el('li', {}, el('div', {}, plugin.name, el('p', { className: plugin.error ? 'error' : '', textContent: plugin.error ?? plugin.note ?? plugin.tools.join(', ') }))))),
      configForm, el('p', { textContent: 'Stored encrypted. Add-ons above are entries here too. New tools show up in new chats.' })),
  ];
}

async function usagePane() {
  checkQuota();
  const rows = await api('GET', '/usage');
  const plans = [
    el('div', { id: 'meters', className: 'meters' }, ...quotaCards()),
    state.connections.some((connection) => connection.auth === 'chatgpt') && el('p', {}, 'Limits of the direct ChatGPT connection are ', el('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener noreferrer', textContent: 'on OpenAI’s site' }), '.'),
  ].filter(Boolean);
  if (!rows.length) return [...plans, el('p', { textContent: 'Nothing used in the last 30 days.' })];
  const number = (value) => value.toLocaleString();
  return [...plans, el('section', {}, el('h3', { textContent: 'Tokens in the last 30 days' }), el('table', { className: 'usage' },
    el('thead', {}, el('tr', {}, ...['Model', 'In', 'From cache', 'Out'].map((textContent) => el('th', { textContent, scope: 'col' })))),
    el('tbody', {}, ...rows.map((row) => el('tr', {}, ...[row.model, number(row.input), number(row.cached), number(row.output)].map((textContent) => el('td', { textContent })))))))];
}

start().catch(() => showLogin());
