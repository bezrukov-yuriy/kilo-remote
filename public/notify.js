/**
 * Kilo Remote — уведомления о ходе сессий.
 *
 * Страница перечитывает статусы после каждого события моста и сравнивает с предыдущими:
 * `busy → idle` — ход завершён, любой → `waiting` — агент ждёт ответа. Первое наблюдение
 * сессии — базовая линия, без уведомления. Состояние живёт столько же, сколько страница,
 * поэтому завершение замечается и после возвращения из другой сессии, и после свёрнутого
 * браузера (страницы iOS в фоне не выполняют код — сравнение произойдёт при возвращении).
 *
 * Формы: тост на странице, системное уведомление (Notification API — только когда страница
 * скрыта: на экране достаточно тоста), вибрация, сообщение aria-live для экранного диктора.
 * Notification API требует разрешения и есть не везде (HTTP, iOS) — всё необязательное:
 * без него остаются тост и aria-live. DOM используется только внутри функций — модуль
 * импортируется в тестах под Node.
 */

// ─── Тост и aria-live ─────────────────────────────────────────────────────────

/** Короткое сообщение внизу экрана; `isError` — красная рамка. */
export function toast(/** @type {string} */ text, /** @type {boolean} */ isError = false, /** @type {number} */ ms = 4000) {
  const node = document.createElement('div');
  node.className = `toast${isError ? ' toast-error' : ''}`;
  node.textContent = text;
  document.getElementById('toasts')?.append(node);
  setTimeout(() => node.remove(), ms);
}

/** Сообщение для экранного диктора (visually-hidden область aria-live). */
export function announce(/** @type {string} */ text) {
  const live = document.getElementById('live');
  if (live) live.textContent = text;
}

// ─── Системные уведомления ─────────────────────────────────────────────────────

/** `'unsupported' | 'default' | 'granted' | 'denied'` — как у Notification.permission. */
export function notificationPermission() {
  if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return 'unsupported';
  return /** @type {'default' | 'granted' | 'denied'} */ (Notification.permission);
}

/** Запросить разрешение (по клику пользователя); возвращает новое состояние. */
export async function requestNotifications() {
  if (notificationPermission() === 'unsupported') return 'unsupported';
  try {
    return /** @type {'default' | 'granted' | 'denied'} */ ((await Notification.requestPermission()) ?? Notification.permission);
  } catch {
    return /** @type {'default' | 'granted' | 'denied'} */ (Notification.permission);
  }
}

function systemNotification(/** @type {string} */ title, /** @type {NotificationOptions} */ options) {
  if (notificationPermission() !== 'granted') return;
  try {
    new Notification(title, options);
  } catch {
    // iOS Safari и некоторые браузеры дают создавать уведомления только Service Worker — остаётся тост
  }
}

function vibrate(/** @type {number[]} */ pattern) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // не поддерживается
  }
}

// ─── Переходы статусов ─────────────────────────────────────────────────────────

/**
 * Имя проекта — последний компонент каталога экземпляра.
 * @param {string} [dir]
 */
export function projectOf(dir) {
  return String(dir ?? '')
    .split('/')
    .filter(Boolean)
    .pop() || String(dir ?? '');
}

/**
 * Строка сессии, как её возвращает `/api/sessions` (поля, нужные трекеру).
 *
 * @typedef {{ id: string, title: string, status: 'busy' | 'waiting' | 'idle' }} TrackedRow
 */

/**
 * @typedef {{ kind: 'finished' | 'waiting', dir: string, row: TrackedRow }} Transition
 */

/**
 * Отслеживает статусы сессий по экземплярам и сообщает о переходах в `onTransition`:
 * `kind: 'finished'` — ход завершён (стало `idle`), `kind: 'waiting'` — появился запрос,
 * ждущий ответа. Начало хода (`idle → busy`) не сообщается.
 *
 * @param {(transition: Transition) => void} onTransition
 */
export function createStatusTracker(onTransition) {
  const statuses = new Map();
  return {
    /**
     * Строки одного экземпляра (`/api/sessions?dir=`); сессии, которых нет в `rows`,
     * перестают отслеживаться.
     *
     * @param {string} dir
     * @param {readonly TrackedRow[]} rows
     */
    track(dir, rows) {
      const seen = new Set();
      for (const row of rows) {
        const key = `${dir}\n${row.id}`;
        seen.add(key);
        const previous = statuses.get(key);
        statuses.set(key, row.status);
        if (previous === undefined || previous === row.status) continue;
        if (row.status === 'idle') onTransition({ kind: 'finished', dir, row });
        else if (row.status === 'waiting') onTransition({ kind: 'waiting', dir, row });
      }
      for (const key of statuses.keys()) {
        if (key.startsWith(`${dir}\n`) && !seen.has(key)) statuses.delete(key);
      }
    },
  };
}

/** @param {Transition} transition */
function notifyTransition({ kind, dir, row }) {
  const title = row.title || 'Без заголовка';
  const text = kind === 'finished'
    ? `Сессия «${title}» завершена (${projectOf(dir)})`
    : `Сессия «${title}» ждёт ответа (${projectOf(dir)})`;
  toast(text, false, kind === 'finished' ? 5000 : 8000);
  announce(text);
  if (document.visibilityState === 'visible') {
    vibrate(kind === 'finished' ? [120, 60, 120] : [200, 100, 200, 100, 200]);
  } else {
    // экран погашен или открыто другое приложение — тоста не видно, нужно системное уведомление
    systemNotification('Kilo Remote', { body: text, tag: `kilo-${kind}-${dir}-${row.id}` });
  }
}

const tracker = createStatusTracker(notifyTransition);

/**
 * Строки сессий экземпляра (`/api/sessions?dir=`) → уведомления о переходах.
 * Одно состояние на всю страницу — им пользуются и список, и экран сессии.
 * @param {string} dir
 * @param {readonly TrackedRow[]} rows
 */
export function trackSessions(dir, rows) {
  tracker.track(dir, rows);
}
