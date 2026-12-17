import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';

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
  if (response.status === 401 && path !== '/login') showLogin();
  if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
  return result;
}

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
const modelLists = new Map();

const currentSession = () => sessions.find((session) => session.id === current);

// Signing in

function showLogin() {
  source?.close();
  $('settings').close();
  $('app').hidden = true;
  $('login').hidden = false;
  $('token').focus();
}

$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const error = event.target.querySelector('.error');
  error.textContent = '';
  try {
    await api('POST', '/login', { token: $('token').value });
    $('token').value = '';
    await start();
  } catch (failure) {
    error.textContent = failure.message;
  }
};

async function start() {
  state = await api('GET', '/state');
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
  loadModels();
}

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
    setRunning(snapshot.running);
    $('scroller').scrollTop = $('scroller').scrollHeight;
  });
  source.addEventListener('session', (event) => {
    const update = JSON.parse(event.data);
    keepAtBottom(() => {
      if (update.type === 'message') addMessage(update.message);
      else if (update.type === 'delta') addDelta(update.delta);
      else if (update.type === 'reset') clearLive();
      else if (update.type === 'running') setRunning(update.running);
    });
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
  const value = input.command ?? input.query ?? input.task ?? input.content ?? input.prompt ?? input.url ?? Object.values(input)[0] ?? '';
  return (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').slice(0, 200);
};

const FAILED = new Set(['error', 'refusal']);

function addMessage({ message }) {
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
  for (const block of message.content) {
    if (block.type === 'text') {
      transcript.append(message.role === 'user' ? el('div', { className: 'user', textContent: block.text }) : prose(block.text));
    } else if (block.type === 'context' && !block.text.startsWith('Sent at ')) {
      transcript.append(step(block.memoryIds ? 'Remembered' : 'Summary', '', block.text));
    } else if (block.type === 'tool_call') {
      const row = step(block.name, gist(block.input), JSON.stringify(block.input, null, 2), 'busy');
      row.dataset.call = block.id;
      transcript.append(row);
    } else if (block.type === 'tool_result') {
      const row = transcript.querySelector(`[data-call="${CSS.escape(block.callId)}"]`);
      row?.classList.remove('busy');
      row?.classList.toggle('failed', block.isError);
      row?.append(el('pre', { textContent: block.text }));
    }
  }
  setRunning(running);
}

function clearLive() {
  live?.thinking?.remove();
  live?.text?.remove();
  live = undefined;
}

function addDelta({ type, text }) {
  live ??= { thought: '', said: '' };
  $('transcript').querySelector('.working')?.remove();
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

function setRunning(value) {
  running = value;
  $('stop').hidden = !value;
  const transcript = $('transcript');
  transcript.querySelector('.working')?.remove();
  if (value && !live && !transcript.querySelector('.step.busy')) transcript.append(el('div', { className: 'working', role: 'status', textContent: 'Working…' }));
  if (!value) transcript.querySelectorAll('.step.busy').forEach((row) => row.classList.remove('busy'));
}

function showWelcome() {
  const ready = state.connections.length > 0;
  $('transcript').replaceChildren(ready
    ? el('div', { className: 'welcome' }, el('h1', { textContent: 'What are we working on?' }))
    : el('div', { className: 'welcome' },
        el('h1', { textContent: 'Connect a model to begin' }),
        el('p', { className: 'soft', textContent: 'Use your ChatGPT plan, or an API key from Anthropic, OpenAI, xAI, Google or OpenRouter.' }),
        el('button', { className: 'primary', textContent: 'Connect a model', onclick: () => openSettings('models') })));
}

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
  setRunning(false);
  $('transcript').replaceChildren();
  if (!id) showWelcome();
  $('app').classList.remove('menu-open');
  renderSessions();
  connect();
  if (matchMedia('(pointer: fine)').matches) $('input').focus();
}
window.addEventListener('hashchange', () => { if (state) route(); });

function renderSessions() {
  $('sessions').replaceChildren(...sessions.map((session) => {
    const remove = el('button', { className: 'icon', 'aria-label': `Delete ${session.title}` }, icon('close'));
    remove.onclick = async () => {
      if (!confirm(`Delete “${session.title}”? This also cancels its scheduled tasks.`)) return;
      await act(() => api('DELETE', `/sessions/${session.id}`));
      if (session.id === current) location.hash = '';
    };
    const link = el('a', { href: `#/c/${session.id}`, textContent: session.title, title: session.title });
    if (session.id === current) link.setAttribute('aria-current', 'page');
    return el('li', { className: `${session.id === current ? 'current' : ''} ${session.running ? 'running' : ''}` }, link, remove);
  }));
  const session = currentSession();
  $('title').hidden = !session;
  if (session && document.activeElement !== $('title')) $('title').value = session.title;
  document.title = session ? `${session.title} · Vantage` : 'Vantage';
  renderModels();
}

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

function renderModels() {
  const select = $('model');
  const session = currentSession();
  const { lastConnectionId, lastModel } = state.settings;
  const wanted = session ? [session.connectionId, session.model] : select.value ? JSON.parse(select.value) : [lastConnectionId, lastModel];
  const groups = state.connections.map((connection) => {
    const list = [...(modelLists.get(connection.id) ?? [])];
    if (connection.id === wanted[0] && wanted[1] && !list.includes(wanted[1])) list.unshift(wanted[1]);
    return el('optgroup', { label: connection.label }, ...list.map((model) => el('option', { value: JSON.stringify([connection.id, model]), textContent: model })));
  });
  select.replaceChildren(...groups);
  select.hidden = !select.options.length;
  select.value = JSON.stringify(wanted);
  if (select.selectedIndex === -1) {
    const suggested = new Set(state.presets.map((preset) => preset.suggestedModel));
    const best = [...select.options].find((option) => suggested.has(option.textContent)) ?? select.options[0];
    if (session) {
      // Its connection was removed. Say so, and let the user choose.
      select.prepend(el('option', { value: '', textContent: 'Choose a model', disabled: true }));
      select.value = '';
    } else if (best) select.value = best.value;
  }
  updateSend();
}

$('model').onchange = () => {
  const [connectionId, model] = JSON.parse($('model').value);
  Object.assign(state.settings, { lastConnectionId: connectionId, lastModel: model });
  if (current) act(() => api('PATCH', `/sessions/${current}`, { connectionId, model }));
  updateSend();
};

// Composer

const input = $('input');
const updateSend = () => { $('send').disabled = !input.value.trim() || !$('model').value; };

function fit() {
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
  if (!text || $('send').disabled) return;
  input.value = '';
  fit();
  const sent = await act(async () => {
    let id = current;
    if (!id) {
      const [connectionId, model] = JSON.parse($('model').value);
      id = (await api('POST', '/sessions', { connectionId, model })).id;
    }
    await api('POST', `/sessions/${id}/messages`, { text });
    if (id !== current) location.hash = `#/c/${id}`;
    return true;
  });
  if (!sent && !input.value) {
    input.value = text;
    fit();
  }
};
$('stop').onclick = () => act(() => api('POST', `/sessions/${current}/stop`));

// Settings

const when = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const field = (label, control) => el('label', { className: 'stack' }, label, control);

const TABS = {
  models: ['Models', modelsPane],
  behaviour: ['Behaviour', behaviourPane],
  memory: ['Memory', memoryPane],
  scheduled: ['Scheduled', scheduledPane],
  plugins: ['Plugins', pluginsPane],
  usage: ['Usage', usagePane],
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
    ...(state.connections.length ? [el('section', {}, el('h3', { textContent: 'Connected' }), list, listError)] : []),
    el('section', { className: 'group' }, el('h3', { textContent: 'Use your ChatGPT plan' }),
      el('p', { textContent: 'Requests count toward your plan’s limits. No API key needed.' }),
      el('div', { className: 'actions' }, chatgpt), chatgptError),
    el('section', {}, el('h3', { textContent: 'Use an API key' }), form),
    el('section', {}, el('h3', { textContent: 'Claude, Grok and Antigravity plans' }),
      el('p', { textContent: 'These plans only work through their own command-line tools. Install one on the server and Vantage can hand it tasks. The steps are in the README.' })),
  ];
}

async function behaviourPane() {
  const { settings } = state;
  const error = el('p', { className: 'error', role: 'alert' });
  const save = async (change) => {
    error.textContent = '';
    try {
      await api('PUT', '/settings', change);
      Object.assign(settings, change);
    } catch (failure) {
      error.textContent = failure.message;
    }
  };
  const names = { amadeus: ['Amadeus', 'Sharp, curious and dry, after the AI in Steins;Gate.'], blank: ['Blank slate', 'No preset character. One forms over time.'] };
  const personas = state.personas.map((id) => el('label', { className: 'check' },
    el('input', { type: 'radio', name: 'persona', checked: settings.persona === id, onchange: () => save({ persona: id }) }),
    el('div', {}, names[id][0], el('p', { textContent: names[id][1] }))));
  const effort = el('select', { onchange: () => save({ effort: effort.value }) },
    ...[['low', 'Low: fastest and cheapest'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high: slowest and most thorough']].map(([value, textContent]) => el('option', { value, textContent, selected: settings.effort === value })));
  return [
    el('section', { className: 'group' }, el('h3', { textContent: 'Personality' }), ...personas, el('p', { textContent: 'Applies to new chats.' })),
    el('section', { className: 'group' }, el('h3', { textContent: 'Thinking effort' }), effort, el('p', { textContent: 'Used by models that let you choose.' })),
    el('section', { className: 'group' }, el('h3', { textContent: 'Learning' }),
      el('label', { className: 'check' },
        el('input', { type: 'checkbox', checked: settings.reviewMemory, onchange: (event) => save({ reviewMemory: event.target.checked }) }),
        el('div', {}, 'Learn from finished chats', el('p', { textContent: 'Five minutes after a chat goes quiet, its model looks back over it and updates the memory. Costs a little extra.' })))),
    error,
  ];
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
  return removable(await api('GET', '/memories'), (item) => [item.content, `${kinds[item.kind]} · ${when(item.createdAt)}`], 'Forget', '/memories',
    'Nothing yet. Vantage saves what will help in later chats, and you can ask it to remember something.');
}

async function scheduledPane() {
  const repeat = (ms) => (ms ? `, then every ${ms / 60000} min` : '');
  return removable(await api('GET', '/jobs'), (job) => [job.prompt, `${when(job.nextAt)}${repeat(job.everyMs)}`], 'Cancel', '/jobs',
    'Nothing is scheduled. Ask for something like “check this page every hour and tell me when it changes”.');
}

async function pluginsPane() {
  const { plugins, servers, mcp } = await api('GET', '/plugins');
  const config = el('textarea', { value: mcp, spellcheck: false, placeholder: '{\n  "mcpServers": {\n    "browser": {\n      "command": "npx",\n      "args": ["-y", "some-mcp-server"]\n    }\n  }\n}' });
  const button = el('button', { className: 'primary', textContent: 'Save and connect' });
  const error = el('p', { className: 'error', role: 'alert' });
  const form = el('form', {}, field('Configuration', config), el('div', { className: 'actions' }, button), error);
  form.onsubmit = working(button, error, async () => {
    await api('PUT', '/mcp', { config: config.value });
    openSettings('plugins');
  });
  return [
    el('section', {}, el('h3', { textContent: 'Plugins' }), el('ul', { className: 'list' }, ...plugins.map((plugin) =>
      el('li', {}, el('div', {}, plugin.name, el('p', { className: plugin.error ? 'error' : '', textContent: plugin.error ?? plugin.note ?? plugin.tools.join(', ') })))))),
    el('section', {}, el('h3', { textContent: 'MCP servers' }),
      ...(servers.length ? [el('ul', { className: 'list' }, ...servers.map((server) =>
        el('li', {}, el('div', {}, server.name, el('p', { className: server.connected ? '' : 'error', textContent: server.connected ? `${server.tools} tools` : server.error ?? 'Connecting…' })))))] : []),
      form, el('p', { textContent: 'Stored encrypted. New tools show up in new chats.' })),
  ];
}

async function usagePane() {
  const rows = await api('GET', '/usage');
  if (!rows.length) return [el('p', { textContent: 'Nothing used in the last 30 days.' })];
  const number = (value) => value.toLocaleString();
  return [el('section', {}, el('h3', { textContent: 'Tokens in the last 30 days' }), el('table', { className: 'usage' },
    el('thead', {}, el('tr', {}, ...['Model', 'In', 'From cache', 'Out'].map((textContent) => el('th', { textContent, scope: 'col' })))),
    el('tbody', {}, ...rows.map((row) => el('tr', {}, ...[row.model, number(row.input), number(row.cached), number(row.output)].map((textContent) => el('td', { textContent })))))))];
}

start().catch(() => showLogin());
