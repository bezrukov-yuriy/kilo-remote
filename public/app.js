/**
 * Kilo Remote — the web app served by the bridge to Kilo Code sessions.
 *
 * A vanilla ES module without a build step. Markup uses only createElement/textContent: agent text,
 * titles, and command output are untrusted data and never reach HTML.
 * Screens: PIN, session list (`#/`), session (`#/s?dir=&id=`), new session (`#/new`).
 * Live updates — one EventSource('/api/events') per screen; the bridge does not send token deltas,
 * so the page re-fetches data (the list at most every 500 ms, messages at most every 1000 ms).
 * Notifications about finished turns and agent questions live in notify.js: both screens pass
 * the re-read statuses there; events from other instances (a second VS Code window) are tracked too.
 * Installation as an app (the service worker and the "Install app" button) lives in pwa.js.
 */

import { announce, notificationPermission, projectOf, requestNotifications, toast, trackSessions } from './notify.js';
import { createInstallPrompt, isStandalone, registerServiceWorker } from './pwa.js';

const app = document.getElementById('app');

// ─── DOM ──────────────────────────────────────────────────────────────────────

/** An element with attributes and children; `class`, `text`, `dataset`, `on*` get special handling. */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') {
      for (const [name, data] of Object.entries(value)) node.dataset[name] = data;
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of [children].flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function clear(node) {
  node.replaceChildren();
}

// ─── API ──────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A request to the bridge; a 401 response moves the page to the PIN screen. */
async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'No connection to the bridge');
  }
  if (response.status === 401 && !path.startsWith('/api/pin')) {
    showPin();
    throw new ApiError(401, 'unauthorized', 'PIN required');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = data && typeof data === 'object' ? data : {};
    throw new ApiError(response.status, String(detail.error ?? 'error'), String(detail.message ?? `Error ${response.status}`));
  }
  return data;
}

// ─── Time ─────────────────────────────────────────────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function plural(count, forms) {
  const tens = Math.abs(count) % 100;
  const ones = tens % 10;
  if (tens > 10 && tens < 20) return forms[2];
  if (ones > 1 && ones < 5) return forms[1];
  if (ones === 1) return forms[0];
  return forms[2];
}

function hoursMinutes(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "today, 14:05" → "29 December, 14:05" for older dates. */
function formatMoment(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${hoursMinutes(ms)}`;
}

/** Relative time: "just now", "5 minutes ago", "yesterday, 21:10". */
function formatAgo(ms, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} ${plural(minutes, ['minute', 'minutes', 'minutes'])} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${plural(hours, ['hour', 'hours', 'hours'])} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return `yesterday, ${hoursMinutes(ms)}`;
  if (days < 7) return `${days} ${plural(days, ['day', 'days', 'days'])} ago`;
  return formatMoment(ms);
}

// ─── Text ─────────────────────────────────────────────────────────────────────

/** Paragraphs, ```…``` code blocks and `code` in a string — text nodes only. */
function renderRich(text) {
  const fragment = document.createDocumentFragment();
  const blocks = String(text ?? '').split('```');
  blocks.forEach((block, index) => {
    if (index % 2 === 1) {
      const newline = block.indexOf('\n');
      const code = newline === -1 ? block : block.slice(newline + 1);
      fragment.append(el('pre', { class: 'codeblock' }, el('code', { text: code.replace(/\n$/, '') })));
      return;
    }
    for (const paragraph of block.split(/\n\s*\n/)) {
      const trimmed = paragraph.trim();
      if (trimmed) fragment.append(el('p', { class: 'para' }, inlineCode(trimmed)));
    }
  });
  return fragment;
}

function inlineCode(text) {
  const fragment = document.createDocumentFragment();
  text.split('`').forEach((piece, index) => {
    fragment.append(index % 2 ? el('code', { class: 'inline-code', text: piece }) : document.createTextNode(piece));
  });
  return fragment;
}

const TOOL_ICON = { completed: '✓', running: '⟳', error: '✕', pending: '◌' };

/** One line about a tool call: `bash · npm test · ✓ 12 s`. */
function toolSummary(tool, state) {
  const metadata = state?.metadata ?? {};
  const input = state?.input ?? {};
  const candidate = state?.title || metadata.command || metadata.description || input.command || input.filePath || input.file_path || input.path
    || (typeof input === 'object' && Object.keys(input).length ? Object.keys(input).slice(0, 3).join(', ') : '');
  const summary = String(candidate).replace(/\s+/g, ' ').trim();
  const status = TOOL_ICON[state?.status] ? state.status : 'pending';
  const start = Number(state?.time?.start);
  const end = Number(state?.time?.end);
  const seconds = start && end ? `${Math.max(1, Math.round((end - start) / 1000))} s` : '';
  return { status, text: `${tool} · ${summary.length > 60 ? `${summary.slice(0, 60)}…` : summary || '—'}`, seconds };
}

const STATUS_LABEL = { busy: 'Running', waiting: 'Waiting for a reply', idle: 'Finished' };

/** The status label from the point of view of a session row. */
function statusEl(row) {
  const label = row.status === 'waiting' && row.pending > 1 ? `Waiting for a reply · ${row.pending}` : STATUS_LABEL[row.status] ?? row.status;
  return el('span', { class: `status status-${row.status}` }, label);
}

// ─── Event stream ─────────────────────────────────────────────────────────────

let stream = null;

function closeStream() {
  if (stream) {
    stream.close();
    stream = null;
  }
}

/** EventSource: `bridge.open` on every (re)connect; a drop shows the "No connection" banner. */
function openStream(handler, offline) {
  closeStream();
  const source = new EventSource('/api/events');
  source.onopen = () => {
    if (offline) offline.hidden = true;
    handler({ type: 'bridge.open' });
  };
  source.onerror = () => {
    if (offline) offline.hidden = false;
  };
  source.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (event && typeof event.type === 'string') handler(event);
  };
  stream = source;
}

// ─── Utilities ────────────────────────────────────────────────────────────────

/** At most once per `ms`; intermediate calls collapse into a single next call. */
function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  return () => {
    const remaining = ms - (Date.now() - last);
    if (remaining <= 0) {
      if (timer) clearTimeout(timer);
      timer = null;
      last = Date.now();
      fn();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn();
      }, remaining);
    }
  };
}

/** Does not run `fn` in parallel: a call made while running is remembered and runs afterwards. */
function singleFlight(fn) {
  let running = false;
  let again = false;
  return async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await fn();
      } while (again);
    } finally {
      running = false;
    }
  };
}

function isSessionEvent(event) {
  return typeof event.type === 'string' && /^(session|permission|question)\./.test(event.type);
}

function onVisible(refresh) {
  const listener = () => {
    if (document.visibilityState === 'visible') refresh();
  };
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

// ─── Notifications ────────────────────────────────────────────────────────────

function materialIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: '20', height: '20', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

const BELL = 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2zm-2 1H8v-6c0-2.48 1.51-4.5 4-4.5s4 2.02 4 4.5v6z';
const DOWNLOAD = 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z';

/** The "enable notifications" button — while permission is not requested yet (`default`); hidden after the browser answers. */
function notificationButton() {
  if (notificationPermission() !== 'default') return null;
  const button = el('button', { class: 'btn btn-ghost btn-bell', type: 'button', 'aria-label': 'Enable notifications', title: 'Notifications when a session finishes' }, materialIcon(BELL));
  button.addEventListener('click', () => {
    // the permission request may hang until the user answers — disable the button right away
    button.disabled = true;
    void requestNotifications().then((result) => {
      toast(result === 'granted'
        ? 'Notifications enabled: you will get a message when a turn finishes or the agent asks a question'
        : result === 'denied' ? 'Notifications are blocked — allow them in the site settings' : 'The browser does not support notifications; on-page messages remain');
      button.remove();
    });
  });
  return button;
}

// ─── Install as an app ────────────────────────────────────────────────────────

// the service worker (installation, the shell without the bridge); the native install dialog arrives as an event
void registerServiceWorker();
const installPrompt = createInstallPrompt();
window.addEventListener('beforeinstallprompt', (event) => installPrompt.capture(event));
window.addEventListener('appinstalled', () => installPrompt.dismiss());

/** The "install app" button — while the browser offers the installation (see pwa.js); `signal` ends the watch when the list is closed. */
function installButton(signal) {
  if (isStandalone()) return null;
  const button = el('button', { class: 'btn btn-ghost btn-install', type: 'button', 'aria-label': 'Install app', title: 'Install as an app', hidden: !installPrompt.available }, materialIcon(DOWNLOAD));
  installPrompt.onChange(() => {
    button.hidden = !installPrompt.available;
  }, { signal });
  button.addEventListener('click', () => {
    void installPrompt.prompt();
  });
  return button;
}

// ─── PIN screen ───────────────────────────────────────────────────────────────

let view = null;

function showPin(message = '') {
  if (view) {
    view.close();
    view = null;
  }
  closeStream();
  history.replaceState(null, '', location.pathname);
  clear(app);

  const error = el('p', { class: 'error-text', hidden: true });
  const input = el('input', {
    class: 'input pin-input',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    pattern: '\\d{6}',
    maxlength: '6',
    placeholder: '000000',
    'aria-label': 'Six-digit PIN',
  });
  const submit = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Sign in');
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    submit.disabled = input.value.length !== 6;
    error.hidden = true;
  });
  const form = el('form', {
    class: 'pin-form',
    onsubmit: async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      submit.textContent = 'Signing in…';
      try {
        await api('/api/pin', { method: 'POST', body: { pin: input.value } });
        location.hash = '#/';
        if (location.hash === '#/' && !app.querySelector('.topbar')) render();
      } catch (err) {
        error.textContent = err.status === 429 ? 'Too many attempts, try again later' : err.status === 401 ? 'Invalid PIN' : err.message;
        error.hidden = false;
        input.value = '';
        input.focus();
      } finally {
        submit.textContent = 'Sign in';
        submit.disabled = input.value.length !== 6;
      }
    },
  }, [input, submit, error]);
  app.append(el('section', { class: 'pin-screen' }, [
    el('h1', {}, 'Kilo Remote'),
    el('p', { class: 'muted' }, message || 'Enter the PIN printed in the terminal'),
    form,
  ]));
  input.focus();
}

// ─── List ─────────────────────────────────────────────────────────────────────

/** A list of rows updated in place: existing rows are kept, the order follows `rows`. */
function renderRows(list, rows) {
  const existing = new Map([...list.children].map((li) => [li.dataset.id, li]));
  const keep = new Set();
  let cursor = null;
  for (const row of rows) {
    keep.add(row.id);
    let li = existing.get(row.id);
    if (!li) li = el('li', { dataset: { id: row.id } }, el('a', { class: 'row' }));
    const link = li.firstChild;
    clear(link);
    link.setAttribute('href', `#/s?dir=${encodeURIComponent(row.dir)}&id=${encodeURIComponent(row.id)}`);
    link.append(el('div', { class: 'row-main' }, [
      el('span', { class: 'row-title' }, row.title || 'Untitled'),
      el('span', { class: 'row-sub' }, [statusEl(row), el('span', {}, formatAgo(row.time.updated))]),
    ]));
    if (cursor) cursor.after(li);
    else if (list.firstChild !== li) list.prepend(li);
    cursor = li;
  }
  for (const [id, li] of existing) {
    if (!keep.has(id)) li.remove();
  }
}

function renderList() {
  let closed = false;
  // load generation: a response from a stale load (overlapped by a newer one) is ignored — otherwise
  // the session status may "roll back" and the finish would be shown twice
  let generation = 0;
  const known = new Map();
  const offline = el('div', { class: 'offline', hidden: true }, 'No connection to the bridge');
  const noInstances = el('p', { class: 'muted empty', hidden: true }, 'No Kilo instances found — open a VS Code window with the Kilo Code extension');
  const groups = el('div', { class: 'groups' }, el('p', { class: 'muted' }, 'Loading…'));
  // ends the subscriptions of the header buttons when the list is closed
  const life = new AbortController();
  app.append(
    el('header', { class: 'topbar' }, [
      el('h1', {}, 'Kilo Remote'),
      notificationButton(),
      installButton(life.signal),
      el('button', { class: 'btn', type: 'button', onclick: () => { location.hash = '#/new'; } }, 'New session'),
    ]),
    offline,
    noInstances,
    groups,
  );

  function groupFor(instance) {
    let group = known.get(instance.directory);
    if (group) return group;
    const name = projectOf(instance.directory);
    const badge = el('span', { class: 'badge badge-offline', hidden: true }, 'Instance unavailable');
    const rows = el('ul', { class: 'rows', 'aria-label': `Sessions: ${name}` });
    const empty = el('p', { class: 'muted empty', hidden: true }, 'No sessions');
    const error = el('p', { class: 'error-text', hidden: true });
    const section = el('section', { class: 'group' }, [
      el('div', { class: 'group-head' }, [el('span', { class: 'group-name' }, name), el('span', { class: 'group-path muted' }, instance.directory), badge]),
      error,
      rows,
      empty,
    ]);
    groups.append(section);
    group = { section, badge, rows, empty, error };
    known.set(instance.directory, group);
    return group;
  }

  async function load() {
    const gen = ++generation;
    let instances;
    try {
      instances = await api('/api/instances');
    } catch (err) {
      if (closed || gen !== generation) return;
      if (err.status === 0) offline.hidden = false;
      else if (err.status !== 401) toast(err.message, true);
      return;
    }
    if (closed || gen !== generation) return;
    if (known.size === 0) clear(groups);
    offline.hidden = true;
    // the VS Code window closed — the instance left the registry, its group is no longer needed
    for (const [directory, group] of known) {
      if (instances.some((instance) => instance.directory === directory)) continue;
      group.section.remove();
      known.delete(directory);
    }
    noInstances.hidden = instances.length > 0;
    for (const instance of instances) {
      const group = groupFor(instance);
      group.badge.hidden = instance.alive !== false;
      group.error.hidden = true;
      if (instance.alive === false) continue;
      let rows;
      try {
        rows = await api(`/api/sessions?dir=${encodeURIComponent(instance.directory)}`);
      } catch (err) {
        if (closed || gen !== generation) return;
        if (err.status !== 401) {
          group.error.textContent = err.message;
          group.error.hidden = false;
        }
        continue;
      }
      if (closed || gen !== generation) return;
      // finished sessions and sessions waiting for a reply — notify (transitions against the previous load)
      trackSessions(instance.directory, rows);
      renderRows(group.rows, rows.map((row) => ({ ...row, dir: instance.directory })));
      group.empty.hidden = rows.length > 0;
      group.rows.hidden = rows.length === 0;
    }
  }

  const refresh = throttle(() => void load(), 500);
  openStream((event) => {
    if (event.type.startsWith('bridge.') || isSessionEvent(event)) refresh();
  }, offline);
  const stopVisibility = onVisible(refresh);
  void load();

  return {
    close() {
      closed = true;
      life.abort();
      stopVisibility();
    },
  };
}

// ─── Session ──────────────────────────────────────────────────────────────────

function permissionCard(dir, item, onDone) {
  const metadata = item.metadata ?? {};
  const details = [];
  for (const [label, value] of [['Command', metadata.command], ['Description', metadata.description], ['File', metadata.file_path], ['Directory', metadata.cwd]]) {
    if (typeof value === 'string' && value) details.push(el('div', {}, [el('dt', {}, label), el('dd', {}, value)]));
  }
  const note = el('input', { class: 'input', placeholder: 'Note for the agent (optional)', 'aria-label': 'Note for the agent' });
  const buttons = [['once', 'Allow', 'btn-primary'], ['always', 'Always allow', ''], ['reject', 'Reject', 'btn-danger']];
  return el('section', { class: 'card card-pending', 'aria-label': 'Permission required' }, [
    el('div', { class: 'card-title' }, 'Permission required'),
    el('div', { class: 'perm-line' }, [
      el('span', { class: 'perm-name' }, String(item.permission ?? 'action')),
      Array.isArray(item.patterns) && item.patterns.length ? el('span', { class: 'perm-patterns' }, item.patterns.join('  ')) : null,
    ]),
    details.length ? el('dl', { class: 'details' }, details) : null,
    note,
    el('div', { class: 'card-actions' }, buttons.map(([reply, label, cls]) => el('button', {
      class: `btn ${cls}`,
      type: 'button',
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          await api('/api/permission', { method: 'POST', body: { dir, requestId: item.id, reply, message: note.value.trim() || undefined } });
          onDone();
        } catch (err) {
          if (err.status !== 401) toast(err.message, true);
          e.target.disabled = false;
        }
      },
    }, label))),
  ]);
}

function questionCard(dir, item, onDone) {
  const questions = Array.isArray(item.questions) ? item.questions : [];
  // answers: one array of strings per question — that is the shape Kilo expects (verified against the live server)
  const answers = new Map();
  const answerButton = el('button', { class: 'btn btn-primary', type: 'button', disabled: questions.length > 0 }, 'Reply');
  const collect = () => {
    answerButton.disabled = !questions.every((_, i) => {
      const value = answers.get(i);
      return Array.isArray(value) && value.length > 0;
    });
  };
  const blocks = questions.map((q, i) => {
    const header = q?.header ? el('div', { class: 'question-header' }, String(q.header)) : null;
    const text = el('p', {}, String(q?.question ?? ''));
    let control;
    if (Array.isArray(q?.options) && q.options.length) {
      const multiple = q.multiple === true;
      const options = q.options.map((option, n) => {
        const label = optionLabel(option);
        const description = typeof option === 'object' && option && option.description ? el('span', { class: 'option-desc' }, String(option.description)) : null;
        const input = el('input', { type: multiple ? 'checkbox' : 'radio', name: `q-${item.id}-${i}`, value: String(n) });
        input.addEventListener('change', () => {
          if (multiple) {
            answers.set(i, options.map((node, k) => (node.querySelector('input').checked ? optionLabel(questions[i].options[k]) : null)).filter(Boolean));
          } else {
            answers.set(i, [label]);
          }
          collect();
        });
        return el('label', { class: 'option' }, [input, el('span', {}, [label, description])]);
      });
      control = el('div', { class: 'options' }, options);
    } else {
      const input = el('textarea', { class: 'input', rows: '2', placeholder: String(q?.placeholder ?? 'Answer'), 'aria-label': `Answer to question ${i + 1}` });
      input.addEventListener('input', () => {
        answers.set(i, [input.value.trim()]);
        collect();
      });
      control = input;
    }
    return el('div', { class: 'question' }, [header, text, control]);
  });

  function optionLabel(option) {
    return typeof option === 'object' && option ? String(option.label ?? '') : String(option ?? '');
  }

  answerButton.addEventListener('click', async () => {
    answerButton.disabled = true;
    try {
      await api('/api/question', { method: 'POST', body: { dir, requestId: item.id, answers: questions.map((_, i) => answers.get(i) ?? []) } });
      onDone();
    } catch (err) {
      if (err.status !== 401) toast(err.message, true);
      collect();
    }
  });
  const skip = el('button', {
    class: 'btn',
    type: 'button',
    onclick: async () => {
      skip.disabled = true;
      try {
        await api('/api/question-reject', { method: 'POST', body: { dir, requestId: item.id } });
        onDone();
      } catch (err) {
        if (err.status !== 401) toast(err.message, true);
        skip.disabled = false;
      }
    },
  }, 'Skip');
  return el('section', { class: 'card card-pending', 'aria-label': 'Agent question' }, [
    el('div', { class: 'card-title' }, 'Question'),
    blocks,
    el('div', { class: 'card-actions' }, [answerButton, skip]),
  ]);
}

/** Expanded tool row: the input as JSON and the output as text, with a "Copy" button. */
function toolBody(state) {
  const copy = el('button', { class: 'btn', type: 'button' }, 'Copy');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(String(state?.output ?? ''));
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Copy failed';
    }
    setTimeout(() => {
      copy.textContent = 'Copy';
    }, 1500);
  });
  let input;
  try {
    input = JSON.stringify(state?.input ?? {}, null, 2);
  } catch {
    input = String(state?.input ?? '');
  }
  return el('div', { class: 'toggle-body' }, [
    el('div', { class: 'label' }, 'Input'),
    el('pre', {}, el('code', {}, input)),
    el('div', { class: 'label' }, 'Output'),
    el('pre', { class: 'tool-output' }, String(state?.output ?? '')),
    el('div', { class: 'copy-row' }, copy),
  ]);
}

/** Conversation: user bubbles on the right, assistant on the left; tools and reasoning are collapsed. */
function renderTranscript(container, messages, expanded) {
  const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 80;
  clear(container);
  for (const message of messages) {
    const info = message?.info ?? {};
    const parts = Array.isArray(message?.parts) ? message.parts : [];
    const article = el('article', { class: `msg msg-${info.role === 'user' ? 'user' : 'assistant'}` });
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        article.append(el('div', { class: 'bubble' }, renderRich(part.text)));
      } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) {
        article.append(toggle(part.id, `Reasoning · ${part.text.length} chars`, el('div', { class: 'toggle-body' }, el('p', { class: 'para' }, part.text)), expanded, '', null));
      } else if (part.type === 'tool') {
        const summary = toolSummary(String(part.tool ?? 'tool'), part.state);
        const icon = el('span', { class: `tool-icon tool-icon-${summary.status}`, 'aria-hidden': 'true' }, TOOL_ICON[summary.status]);
        article.append(toggle(part.id, summary.text, toolBody(part.state), expanded, summary.seconds, icon));
      }
    }
    if (article.childNodes.length) container.append(article);
  }
  if (nearBottom) window.scrollTo(0, document.documentElement.scrollHeight);
}

function toggle(id, text, body, expanded, seconds, icon) {
  const details = el('details', { class: 'toggle' }, [
    el('summary', {}, [icon, el('span', { class: 'toggle-text' }, text), seconds ? el('span', { class: 'tool-duration' }, seconds) : null]),
    body,
  ]);
  details.open = expanded.has(id);
  details.addEventListener('toggle', () => {
    if (details.open) expanded.add(id);
    else expanded.delete(id);
  });
  return details;
}

function renderSession(dir, id) {
  let closed = false;
  const dirEnc = encodeURIComponent(dir);
  const idEnc = encodeURIComponent(id);
  const expanded = new Set();
  let row = null;
  let pendingSignature = '';
  let sending = false;
  let aborting = false;

  const offline = el('div', { class: 'offline', hidden: true }, 'No connection to the bridge');
  const title = el('div', { class: 'session-title' }, 'Session');
  const status = el('span', { class: 'status' }, '');
  const abort = el('button', { class: 'btn btn-danger', type: 'button', disabled: true }, 'Stop');
  const pending = el('div', { class: 'pending' });
  const transcript = el('div', { class: 'transcript' }, el('p', { class: 'muted' }, 'Loading…'));
  const textarea = el('textarea', { class: 'input', rows: '1', placeholder: 'Prompt…', 'aria-label': 'Prompt' });
  const send = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Send');
  app.append(
    el('header', { class: 'topbar session-bar' }, [
      el('a', { class: 'btn btn-ghost', href: '#/' }, '← List'),
      el('div', { class: 'session-head' }, [title, el('div', { class: 'session-sub' }, status)]),
      abort,
    ]),
    offline,
    el('main', { class: 'session-body' }, [pending, transcript]),
    el('form', { class: 'composer', onsubmit: submitPrompt }, [textarea, send]),
  );

  function grow() {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }
  textarea.addEventListener('input', () => {
    grow();
    updateControls();
  });

  function updateControls() {
    const blocked = sending || aborting || (row && row.status !== 'idle');
    send.disabled = blocked || !textarea.value.trim();
    send.textContent = sending ? 'Sending…' : 'Send';
    textarea.disabled = sending;
    abort.disabled = aborting || !row || row.status === 'idle';
    abort.textContent = aborting ? 'Stopping…' : 'Stop';
  }

  function drawStatus() {
    title.textContent = row?.title || 'Session';
    clear(status);
    status.className = 'status';
    if (row) {
      status.className = `status status-${row.status}`;
      status.textContent = row.status === 'waiting' && row.pending > 1 ? `Waiting for a reply · ${row.pending}` : STATUS_LABEL[row.status] ?? row.status;
    }
    updateControls();
  }

  function drawPending(data) {
    const permissions = (Array.isArray(data?.permissions) ? data.permissions : []).filter((item) => item && item.sessionID === id);
    const questions = (Array.isArray(data?.questions) ? data.questions : []).filter((item) => item && item.sessionID === id);
    const signature = permissions.map((item) => `p${item.id}`).concat(questions.map((item) => `q${item.id}`)).join('|');
    if (signature === pendingSignature) return;
    const appeared = signature && pendingSignature !== signature;
    pendingSignature = signature;
    clear(pending);
    for (const item of permissions) pending.append(permissionCard(dir, item, onAnswered));
    for (const item of questions) pending.append(questionCard(dir, item, onAnswered));
    // a new question or permission — scroll the card into view; it matters more than the conversation
    if (appeared) pending.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  // status request sequence: a response overlapped by a newer request is ignored (also for the tracker — otherwise
  // a stale status would put the session back to busy and the finish would be shown twice)
  let statusSeq = 0;

  async function loadStatus() {
    const seq = ++statusSeq;
    try {
      const rows = await api(`/api/sessions?dir=${dirEnc}`);
      if (closed || seq !== statusSeq) return;
      row = rows.find((item) => item.id === id) ?? null;
      // all sessions of the instance — finish notifications must arrive for the other sessions too
      trackSessions(dir, rows);
      drawStatus();
    } catch (err) {
      if (!closed && err.status !== 401 && err.status !== 0) toast(err.message, true);
    }
  }

  // other instances (a second VS Code window): their events arrive in the shared stream — track
  // the statuses of their sessions to notice a finish without leaving the conversation
  const otherTrackers = new Map();

  function trackOther(otherDir) {
    let track = otherTrackers.get(otherDir);
    if (!track) {
      track = throttle(singleFlight(async () => {
        try {
          trackSessions(otherDir, await api(`/api/sessions?dir=${encodeURIComponent(otherDir)}`));
        } catch (err) {
          if (closed) return;
          // 404 — the window closed, the instance is gone
          if (err.status === 404) otherTrackers.delete(otherDir);
          else if (err.status !== 401 && err.status !== 0) toast(err.message, true);
        }
      }), 500);
      otherTrackers.set(otherDir, track);
    }
    track();
  }

  async function loadPending() {
    try {
      const data = await api(`/api/pending?dir=${dirEnc}`);
      if (closed) return;
      drawPending(data);
      if (pendingSignature) announce('Session is waiting for a reply');
    } catch (err) {
      if (!closed && err.status !== 401 && err.status !== 0) toast(err.message, true);
    }
  }

  async function loadMessages() {
    try {
      const messages = await api(`/api/messages?dir=${dirEnc}&id=${idEnc}`);
      if (closed) return;
      offline.hidden = true;
      if (Array.isArray(messages)) renderTranscript(transcript, messages, expanded);
    } catch (err) {
      if (!closed && err.status !== 401) toast(err.message, true);
    }
  }

  function onAnswered() {
    aborting = false;
    void loadStatus();
    void loadPending();
    void loadMessages();
  }

  async function submitPrompt(e) {
    e.preventDefault();
    const text = textarea.value.trim();
    if (!text || send.disabled) return;
    sending = true;
    updateControls();
    // clear the field right away: the message is already visible in the conversation; restore the text on error
    textarea.value = '';
    grow();
    try {
      // 200 — an assistant reply, 202 — the turn continues in the background; either way follow the events
      await api('/api/prompt', { method: 'POST', body: { dir, id, text } });
      void loadStatus();
      void loadMessages();
    } catch (err) {
      if (err.status !== 401) {
        toast(err.message, true);
        textarea.value = text;
        grow();
      }
    } finally {
      sending = false;
      updateControls();
    }
  }

  abort.addEventListener('click', async () => {
    aborting = true;
    updateControls();
    try {
      await api('/api/abort', { method: 'POST', body: { dir, id } });
    } catch (err) {
      if (err.status !== 401) toast(err.message, true);
      aborting = false;
    }
    updateControls();
  });

  const refreshStatus = throttle(() => void loadStatus(), 300);
  const refreshMessages = throttle(() => void loadMessages(), 1000);
  const refreshAll = () => {
    refreshStatus();
    void loadPending();
    refreshMessages();
  };
  openStream((event) => {
    if (event.type.startsWith('bridge.')) {
      // another instance's upstream (re)connected — re-baseline the statuses of its sessions
      if (event.dir && event.dir !== dir) trackOther(event.dir);
      refreshAll();
      return;
    }
    if (event.dir && event.dir !== dir) {
      if (isSessionEvent(event)) trackOther(event.dir);
      return;
    }
    const sessionID = event.properties?.sessionID;
    if (sessionID && sessionID !== id) {
      // another session of this instance: its finish must notify too
      refreshStatus();
      return;
    }
    if (event.type.startsWith('message.')) refreshMessages();
    else if (event.type.startsWith('session.')) {
      if (event.type === 'session.deleted' && sessionID === id) {
        toast('Session deleted');
        location.hash = '#/';
        return;
      }
      aborting = false;
      refreshAll();
    } else if (isSessionEvent(event)) {
      // a request appeared or got answered — refresh the cards and the row status ("Waiting for a reply") together
      void loadPending();
      refreshStatus();
    }
  }, offline);
  const stopVisibility = onVisible(refreshAll);
  void loadStatus();
  void loadPending();
  void loadMessages();

  return {
    close() {
      closed = true;
      stopVisibility();
    },
  };
}

// ─── New session ──────────────────────────────────────────────────────────────

function renderNew() {
  let closed = false;
  const select = el('select', { class: 'input', 'aria-label': 'Kilo instance' });
  const title = el('input', { class: 'input', placeholder: 'Title (optional)', 'aria-label': 'Title' });
  const prompt = el('textarea', { class: 'input', rows: '4', placeholder: 'First prompt', 'aria-label': 'First prompt' });
  const create = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Create');
  const error = el('p', { class: 'error-text', hidden: true });
  const instanceLine = el('div', { class: 'muted' }, 'Loading instances…');
  prompt.addEventListener('input', () => {
    create.disabled = !prompt.value.trim() || !select.value;
  });
  app.append(
    el('header', { class: 'topbar' }, [el('a', { class: 'btn btn-ghost', href: '#/' }, '← List'), el('h1', {}, 'New session')]),
    el('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (create.disabled) return;
        create.disabled = true;
        create.textContent = 'Creating…';
        const dir = select.value;
        try {
          const session = await api('/api/sessions', { method: 'POST', body: { dir, title: title.value.trim() || undefined } });
          const sessionId = session?.id;
          if (!sessionId) throw new ApiError(502, 'kilo_error', 'Kilo did not return a session id');
          location.hash = `#/s?dir=${encodeURIComponent(dir)}&id=${encodeURIComponent(sessionId)}`;
          try {
            await api('/api/prompt', { method: 'POST', body: { dir, id: sessionId, text: prompt.value.trim() } });
          } catch (err) {
            if (err.status !== 401) toast(`Session created, but the prompt was not sent: ${err.message}`, true);
          }
        } catch (err) {
          if (err.status !== 401) {
            error.textContent = err.message;
            error.hidden = false;
          }
          create.textContent = 'Create';
          create.disabled = !prompt.value.trim();
        }
      },
    }, [instanceLine, select, el('label', {}, ['Title', title]), el('label', {}, ['First prompt', prompt]), create, error]),
  );

  void (async () => {
    try {
      const instances = (await api('/api/instances')).filter((instance) => instance.alive !== false);
      if (closed) return;
      if (!instances.length) {
        instanceLine.textContent = 'No available Kilo instances';
        select.hidden = true;
        return;
      }
      for (const instance of instances) {
        select.append(el('option', { value: instance.directory }, projectOf(instance.directory)));
      }
      select.hidden = instances.length === 1;
      instanceLine.textContent = instances.length === 1 ? `Instance: ${select.textContent}` : '';
      create.disabled = !prompt.value.trim();
    } catch (err) {
      if (!closed && err.status !== 401) instanceLine.textContent = err.message;
    }
  })();

  return {
    close() {
      closed = true;
    },
  };
}

// ─── Router ───────────────────────────────────────────────────────────────────

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, query = ''] = raw.split('?');
  return { path, params: new URLSearchParams(query) };
}

function render() {
  if (view) {
    view.close();
    view = null;
  }
  closeStream();
  clear(app);
  const { path, params } = parseHash();
  if (path === '/s' && params.get('dir') && params.get('id')) view = renderSession(params.get('dir'), params.get('id'));
  else if (path === '/new') view = renderNew();
  else view = renderList();
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', render);
render();
