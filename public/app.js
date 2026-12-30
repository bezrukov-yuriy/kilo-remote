/**
 * Kilo Remote — мобильная страница моста к сессиям Kilo Code.
 *
 * Ванильный ES-модуль без сборки. Разметка — только createElement/textContent: текст агента,
 * заголовки и вывод команд — недоверенные данные, в HTML они не попадают.
 * Экраны: PIN, список сессий (`#/`), сессия (`#/s?dir=&id=`), новая сессия (`#/new`).
 * Живые обновления — один EventSource('/api/events') на экран; дельты токенов мост не шлёт,
 * страница перечитывает данные (список — не чаще 500 мс, сообщения — не чаще 1000 мс).
 * Уведомления о завершении хода и вопросах агента — в notify.js: оба экрана передают туда
 * перечитанные статусы, события других экземпляров (второе окно VS Code) тоже отслеживаются.
 */

import { announce, notificationPermission, projectOf, requestNotifications, toast, trackSessions } from './notify.js';

const app = document.getElementById('app');

// ─── DOM ──────────────────────────────────────────────────────────────────────

/** Элемент с атрибутами и детьми; `class`, `text`, `dataset`, `on*` — особым образом. */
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

/** Запрос к мосту; ответ 401 переводит страницу на экран PIN. */
async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'Нет связи с мостом');
  }
  if (response.status === 401 && !path.startsWith('/api/pin')) {
    showPin();
    throw new ApiError(401, 'unauthorized', 'Нужен PIN');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = data && typeof data === 'object' ? data : {};
    throw new ApiError(response.status, String(detail.error ?? 'error'), String(detail.message ?? `Ошибка ${response.status}`));
  }
  return data;
}

// ─── Время ────────────────────────────────────────────────────────────────────

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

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

/** «сегодня, 14:05» → «29 декабря, 14:05» для дальних дат. */
function formatMoment(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${hoursMinutes(ms)}`;
}

/** Относительное время на русском: «только что», «5 минут назад», «вчера, 21:10». */
function formatAgo(ms, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return 'только что';
  if (minutes < 60) return `${minutes} ${plural(minutes, ['минута', 'минуты', 'минут'])} назад`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${plural(hours, ['час', 'часа', 'часов'])} назад`;
  const days = Math.floor(hours / 24);
  if (days === 1) return `вчера, ${hoursMinutes(ms)}`;
  if (days < 7) return `${days} ${plural(days, ['день', 'дня', 'дней'])} назад`;
  return formatMoment(ms);
}

// ─── Текст ────────────────────────────────────────────────────────────────────

/** Абзацы, блоки кода ```…``` и `код` в строке — только текстовые узлы. */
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

/** Одна строка о вызове инструмента: `bash · npm test · ✓ 12 с`. */
function toolSummary(tool, state) {
  const metadata = state?.metadata ?? {};
  const input = state?.input ?? {};
  const candidate = state?.title || metadata.command || metadata.description || input.command || input.filePath || input.file_path || input.path
    || (typeof input === 'object' && Object.keys(input).length ? Object.keys(input).slice(0, 3).join(', ') : '');
  const summary = String(candidate).replace(/\s+/g, ' ').trim();
  const status = TOOL_ICON[state?.status] ? state.status : 'pending';
  const start = Number(state?.time?.start);
  const end = Number(state?.time?.end);
  const seconds = start && end ? `${Math.max(1, Math.round((end - start) / 1000))} с` : '';
  return { status, text: `${tool} · ${summary.length > 60 ? `${summary.slice(0, 60)}…` : summary || '—'}`, seconds };
}

const STATUS_LABEL = { busy: 'Выполняется', waiting: 'Ждёт ответа', idle: 'Завершено' };

/** Метка статуса с точки зрения строки сессии. */
function statusEl(row) {
  const label = row.status === 'waiting' && row.pending > 1 ? `Ждёт ответа · ${row.pending}` : STATUS_LABEL[row.status] ?? row.status;
  return el('span', { class: `status status-${row.status}` }, label);
}

// ─── Поток событий ────────────────────────────────────────────────────────────

let stream = null;

function closeStream() {
  if (stream) {
    stream.close();
    stream = null;
  }
}

/** EventSource: `bridge.open` при каждом (пере)подключении; обрыв — плашка «Нет связи». */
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

// ─── Утилиты ──────────────────────────────────────────────────────────────────

/** Не чаще `ms`; промежуточные вызовы схлопываются в один следующий. */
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

/** Не запускает `fn` параллельно: вызов во время выполнения запоминается и выполняется после. */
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

// ─── Уведомления ──────────────────────────────────────────────────────────────

function bellIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: '20', height: '20', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2zm-2 1H8v-6c0-2.48 1.51-4.5 4-4.5s4 2.02 4 4.5v6z');
  svg.append(path);
  return svg;
}

/** Кнопка «включить уведомления» — пока разрешение не запрошено (`default`); после ответа браузера — скрыта. */
function notificationButton() {
  if (notificationPermission() !== 'default') return null;
  const button = el('button', { class: 'btn btn-ghost btn-bell', type: 'button', 'aria-label': 'Включить уведомления', title: 'Уведомления о завершении сессии' }, bellIcon());
  button.addEventListener('click', () => {
    // запрос разрешения может висеть до ответа пользователя — кнопку блокируем сразу
    button.disabled = true;
    void requestNotifications().then((result) => {
      toast(result === 'granted'
        ? 'Уведомления включены: сообщение придёт, когда ход завершится или агент задаст вопрос'
        : result === 'denied' ? 'Уведомления запрещены — разрешите их в настройках сайта' : 'Браузер не поддерживает уведомления, остаются сообщения на странице');
      button.remove();
    });
  });
  return button;
}

// ─── Экран PIN ────────────────────────────────────────────────────────────────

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
    'aria-label': 'PIN из шести цифр',
  });
  const submit = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Войти');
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
      submit.textContent = 'Входим…';
      try {
        await api('/api/pin', { method: 'POST', body: { pin: input.value } });
        location.hash = '#/';
        if (location.hash === '#/' && !app.querySelector('.topbar')) render();
      } catch (err) {
        error.textContent = err.status === 429 ? 'Слишком много попыток, подождите' : err.status === 401 ? 'Неверный PIN' : err.message;
        error.hidden = false;
        input.value = '';
        input.focus();
      } finally {
        submit.textContent = 'Войти';
        submit.disabled = input.value.length !== 6;
      }
    },
  }, [input, submit, error]);
  app.append(el('section', { class: 'pin-screen' }, [
    el('h1', {}, 'Kilo Remote'),
    el('p', { class: 'muted' }, message || 'Введите PIN, напечатанный в терминале'),
    form,
  ]));
  input.focus();
}

// ─── Список ───────────────────────────────────────────────────────────────────

/** Список строк с обновлением на месте: существующие строки сохраняются, порядок — как в `rows`. */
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
      el('span', { class: 'row-title' }, row.title || 'Без заголовка'),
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
  // номер загрузки: ответ устаревшей (перекрытой новой) загрузки игнорируется — иначе статус
  // сессии может «откатиться» назад и завершение будет показано дважды
  let generation = 0;
  const known = new Map();
  const offline = el('div', { class: 'offline', hidden: true }, 'Нет связи с мостом');
  const noInstances = el('p', { class: 'muted empty', hidden: true }, 'Экземпляры Kilo не найдены — откройте окно VS Code с расширением Kilo Code');
  const groups = el('div', { class: 'groups' }, el('p', { class: 'muted' }, 'Загрузка…'));
  app.append(
    el('header', { class: 'topbar' }, [
      el('h1', {}, 'Kilo Remote'),
      notificationButton(),
      el('button', { class: 'btn', type: 'button', onclick: () => { location.hash = '#/new'; } }, 'Новая сессия'),
    ]),
    offline,
    noInstances,
    groups,
  );

  function groupFor(instance) {
    let group = known.get(instance.directory);
    if (group) return group;
    const name = projectOf(instance.directory);
    const badge = el('span', { class: 'badge badge-offline', hidden: true }, 'Экземпляр недоступен');
    const rows = el('ul', { class: 'rows', 'aria-label': `Сессии ${name}` });
    const empty = el('p', { class: 'muted empty', hidden: true }, 'Сессий нет');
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
    // окно VS Code закрылось — экземпляр исчез из реестра, его группа больше не нужна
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
      // завершившиеся и ждущие ответа сессии — уведомление (переходы против прошлой загрузки)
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
      stopVisibility();
    },
  };
}

// ─── Сессия ───────────────────────────────────────────────────────────────────

function permissionCard(dir, item, onDone) {
  const metadata = item.metadata ?? {};
  const details = [];
  for (const [label, value] of [['Команда', metadata.command], ['Описание', metadata.description], ['Файл', metadata.file_path], ['Каталог', metadata.cwd]]) {
    if (typeof value === 'string' && value) details.push(el('div', {}, [el('dt', {}, label), el('dd', {}, value)]));
  }
  const note = el('input', { class: 'input', placeholder: 'Пояснение для агента (необязательно)', 'aria-label': 'Пояснение для агента' });
  const buttons = [['once', 'Разрешить', 'btn-primary'], ['always', 'Всегда', ''], ['reject', 'Отклонить', 'btn-danger']];
  return el('section', { class: 'card card-pending', 'aria-label': 'Нужно разрешение' }, [
    el('div', { class: 'card-title' }, 'Нужно разрешение'),
    el('div', { class: 'perm-line' }, [
      el('span', { class: 'perm-name' }, String(item.permission ?? 'действие')),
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
  // answers: по массиву строк на каждый вопрос — так ждёт Kilo (проверено на живом сервере)
  const answers = new Map();
  const answerButton = el('button', { class: 'btn btn-primary', type: 'button', disabled: questions.length > 0 }, 'Ответить');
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
      const input = el('textarea', { class: 'input', rows: '2', placeholder: String(q?.placeholder ?? 'Ответ'), 'aria-label': `Ответ на вопрос ${i + 1}` });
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
  }, 'Пропустить');
  return el('section', { class: 'card card-pending', 'aria-label': 'Вопрос агента' }, [
    el('div', { class: 'card-title' }, 'Вопрос'),
    blocks,
    el('div', { class: 'card-actions' }, [answerButton, skip]),
  ]);
}

/** Раскрытая строка инструмента: ввод JSON и вывод текстом, кнопка «Скопировать». */
function toolBody(state) {
  const copy = el('button', { class: 'btn', type: 'button' }, 'Скопировать');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(String(state?.output ?? ''));
      copy.textContent = 'Скопировано';
    } catch {
      copy.textContent = 'Не удалось скопировать';
    }
    setTimeout(() => {
      copy.textContent = 'Скопировать';
    }, 1500);
  });
  let input;
  try {
    input = JSON.stringify(state?.input ?? {}, null, 2);
  } catch {
    input = String(state?.input ?? '');
  }
  return el('div', { class: 'toggle-body' }, [
    el('div', { class: 'label' }, 'Ввод'),
    el('pre', {}, el('code', {}, input)),
    el('div', { class: 'label' }, 'Вывод'),
    el('pre', { class: 'tool-output' }, String(state?.output ?? '')),
    el('div', { class: 'copy-row' }, copy),
  ]);
}

/** Переписка: пользователь — пузыри справа, ассистент — слева; инструменты и рассуждения свёрнуты. */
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
        article.append(toggle(part.id, `Рассуждение · ${part.text.length} знаков`, el('div', { class: 'toggle-body' }, el('p', { class: 'para' }, part.text)), expanded, '', null));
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

  const offline = el('div', { class: 'offline', hidden: true }, 'Нет связи с мостом');
  const title = el('div', { class: 'session-title' }, 'Сессия');
  const status = el('span', { class: 'status' }, '');
  const abort = el('button', { class: 'btn btn-danger', type: 'button', disabled: true }, 'Остановить');
  const pending = el('div', { class: 'pending' });
  const transcript = el('div', { class: 'transcript' }, el('p', { class: 'muted' }, 'Загрузка…'));
  const textarea = el('textarea', { class: 'input', rows: '1', placeholder: 'Промпт…', 'aria-label': 'Промпт' });
  const send = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Отправить');
  app.append(
    el('header', { class: 'topbar session-bar' }, [
      el('a', { class: 'btn btn-ghost', href: '#/' }, '← Список'),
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
    send.textContent = sending ? 'Отправляем…' : 'Отправить';
    textarea.disabled = sending;
    abort.disabled = aborting || !row || row.status === 'idle';
    abort.textContent = aborting ? 'Останавливаем…' : 'Остановить';
  }

  function drawStatus() {
    title.textContent = row?.title || 'Сессия';
    clear(status);
    status.className = 'status';
    if (row) {
      status.className = `status status-${row.status}`;
      status.textContent = row.status === 'waiting' && row.pending > 1 ? `Ждёт ответа · ${row.pending}` : STATUS_LABEL[row.status] ?? row.status;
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
    // новый вопрос или разрешение — показать карточку, она важнее переписки
    if (appeared) pending.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  // номер запроса статусов: ответ перекрытого запроса игнорируется (и для трекера — иначе
  // устаревший статус «вернёт» сессию в busy, и завершение покажется дважды)
  let statusSeq = 0;

  async function loadStatus() {
    const seq = ++statusSeq;
    try {
      const rows = await api(`/api/sessions?dir=${dirEnc}`);
      if (closed || seq !== statusSeq) return;
      row = rows.find((item) => item.id === id) ?? null;
      // все сессии экземпляра — уведомления о завершении приходят и для остальных
      trackSessions(dir, rows);
      drawStatus();
    } catch (err) {
      if (!closed && err.status !== 401 && err.status !== 0) toast(err.message, true);
    }
  }

  // другие экземпляры (второе окно VS Code): их события приходят в общий поток — следим
  // за статусами их сессий, чтобы заметить завершение, не выходя из переписки
  const otherTrackers = new Map();

  function trackOther(otherDir) {
    let track = otherTrackers.get(otherDir);
    if (!track) {
      track = throttle(singleFlight(async () => {
        try {
          trackSessions(otherDir, await api(`/api/sessions?dir=${encodeURIComponent(otherDir)}`));
        } catch (err) {
          if (closed) return;
          // 404 — окно закрылось, экземпляра больше нет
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
      if (pendingSignature) announce('Сессия ждёт ответа');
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
    // поле очищаем сразу: сообщение уже видно в переписке; при ошибке возвращаем текст
    textarea.value = '';
    grow();
    try {
      // 200 — ответ ассистента, 202 — ход идёт в фоне; в обоих случаях следим по событиям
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
      // upstream другого экземпляра (пере)подключился — базовая линия статусов его сессий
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
      // другая сессия этого экземпляра: её завершение тоже должно уведомить
      refreshStatus();
      return;
    }
    if (event.type.startsWith('message.')) refreshMessages();
    else if (event.type.startsWith('session.')) {
      if (event.type === 'session.deleted' && sessionID === id) {
        toast('Сессия удалена');
        location.hash = '#/';
        return;
      }
      aborting = false;
      refreshAll();
    } else if (isSessionEvent(event)) {
      // запрос появился или получил ответ — карточки и статус строки («Ждёт ответа») вместе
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

// ─── Новая сессия ─────────────────────────────────────────────────────────────

function renderNew() {
  let closed = false;
  const select = el('select', { class: 'input', 'aria-label': 'Экземпляр Kilo' });
  const title = el('input', { class: 'input', placeholder: 'Заголовок (необязательно)', 'aria-label': 'Заголовок' });
  const prompt = el('textarea', { class: 'input', rows: '4', placeholder: 'Первый промпт', 'aria-label': 'Первый промпт' });
  const create = el('button', { class: 'btn btn-primary', type: 'submit', disabled: true }, 'Создать');
  const error = el('p', { class: 'error-text', hidden: true });
  const instanceLine = el('div', { class: 'muted' }, 'Загрузка экземпляров…');
  prompt.addEventListener('input', () => {
    create.disabled = !prompt.value.trim() || !select.value;
  });
  app.append(
    el('header', { class: 'topbar' }, [el('a', { class: 'btn btn-ghost', href: '#/' }, '← Список'), el('h1', {}, 'Новая сессия')]),
    el('form', {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (create.disabled) return;
        create.disabled = true;
        create.textContent = 'Создаём…';
        const dir = select.value;
        try {
          const session = await api('/api/sessions', { method: 'POST', body: { dir, title: title.value.trim() || undefined } });
          const sessionId = session?.id;
          if (!sessionId) throw new ApiError(502, 'kilo_error', 'Kilo не вернул идентификатор сессии');
          location.hash = `#/s?dir=${encodeURIComponent(dir)}&id=${encodeURIComponent(sessionId)}`;
          try {
            await api('/api/prompt', { method: 'POST', body: { dir, id: sessionId, text: prompt.value.trim() } });
          } catch (err) {
            if (err.status !== 401) toast(`Сессия создана, но промпт не отправлен: ${err.message}`, true);
          }
        } catch (err) {
          if (err.status !== 401) {
            error.textContent = err.message;
            error.hidden = false;
          }
          create.textContent = 'Создать';
          create.disabled = !prompt.value.trim();
        }
      },
    }, [instanceLine, select, el('label', {}, ['Заголовок', title]), el('label', {}, ['Первый промпт', prompt]), create, error]),
  );

  void (async () => {
    try {
      const instances = (await api('/api/instances')).filter((instance) => instance.alive !== false);
      if (closed) return;
      if (!instances.length) {
        instanceLine.textContent = 'Нет доступных экземпляров Kilo';
        select.hidden = true;
        return;
      }
      for (const instance of instances) {
        select.append(el('option', { value: instance.directory }, projectOf(instance.directory)));
      }
      select.hidden = instances.length === 1;
      instanceLine.textContent = instances.length === 1 ? `Экземпляр: ${select.textContent}` : '';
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

// ─── Маршрутизатор ────────────────────────────────────────────────────────────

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
