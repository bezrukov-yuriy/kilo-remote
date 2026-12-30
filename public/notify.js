/**
 * Kilo Remote — notifications about session progress.
 *
 * The page re-reads statuses after every bridge event and compares them with the previous ones:
 * `busy → idle` — the turn finished, any → `waiting` — the agent is waiting for a reply. The first
 * sighting of a session is the baseline, no notification. The state lives as long as the page,
 * so a finish is noticed both after returning from another session and after a minimized
 * browser (iOS pages do not run code in the background — the comparison happens on return).
 *
 * Forms: a toast on the page, a system notification (Notification API — only when the page
 * is hidden: on screen a toast is enough), vibration, an aria-live message for the screen reader.
 * The Notification API requires permission and is not available everywhere (HTTP, iOS) — everything
 * is optional: without it the toast and aria-live remain. The DOM is used only inside functions —
 * the module is imported in tests under Node.
 */

// ─── Toast and aria-live ──────────────────────────────────────────────────────

/** A short message at the bottom of the screen; `isError` adds a red border. */
export function toast(/** @type {string} */ text, /** @type {boolean} */ isError = false, /** @type {number} */ ms = 4000) {
  const node = document.createElement('div');
  node.className = `toast${isError ? ' toast-error' : ''}`;
  node.textContent = text;
  document.getElementById('toasts')?.append(node);
  setTimeout(() => node.remove(), ms);
}

/** A message for the screen reader (visually-hidden aria-live region). */
export function announce(/** @type {string} */ text) {
  const live = document.getElementById('live');
  if (live) live.textContent = text;
}

// ─── System notifications ─────────────────────────────────────────────────────

/** `'unsupported' | 'default' | 'granted' | 'denied'` — same as Notification.permission. */
export function notificationPermission() {
  if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return 'unsupported';
  return /** @type {'default' | 'granted' | 'denied'} */ (Notification.permission);
}

/** Request permission (on a user click); returns the new state. */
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
    // iOS Safari and some browsers only let a Service Worker create notifications — the toast remains
  }
}

function vibrate(/** @type {number[]} */ pattern) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // not supported
  }
}

// ─── Status transitions ───────────────────────────────────────────────────────

/**
 * The project name — the last component of the instance directory.
 * @param {string} [dir]
 */
export function projectOf(dir) {
  return String(dir ?? '')
    .split('/')
    .filter(Boolean)
    .pop() || String(dir ?? '');
}

/**
 * A session row as returned by `/api/sessions` (the fields the tracker needs).
 *
 * @typedef {{ id: string, title: string, status: 'busy' | 'waiting' | 'idle' }} TrackedRow
 */

/**
 * @typedef {{ kind: 'finished' | 'waiting', dir: string, row: TrackedRow }} Transition
 */

/**
 * Tracks session statuses per instance and reports transitions to `onTransition`:
 * `kind: 'finished'` — the turn finished (now `idle`), `kind: 'waiting'` — a request
 * waiting for a reply appeared. The start of a turn (`idle → busy`) is not reported.
 *
 * @param {(transition: Transition) => void} onTransition
 */
export function createStatusTracker(onTransition) {
  const statuses = new Map();
  return {
    /**
     * The rows of one instance (`/api/sessions?dir=`); sessions missing from `rows`
     * stop being tracked.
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
  const title = row.title || 'Untitled';
  const text = kind === 'finished'
    ? `Session "${title}" finished (${projectOf(dir)})`
    : `Session "${title}" is waiting for a reply (${projectOf(dir)})`;
  toast(text, false, kind === 'finished' ? 5000 : 8000);
  announce(text);
  if (document.visibilityState === 'visible') {
    vibrate(kind === 'finished' ? [120, 60, 120] : [200, 100, 200, 100, 200]);
  } else {
    // the screen is off or another app is open — the toast is not visible, a system notification is needed
    systemNotification('Kilo Remote', { body: text, tag: `kilo-${kind}-${dir}-${row.id}` });
  }
}

const tracker = createStatusTracker(notifyTransition);

/**
 * The session rows of an instance (`/api/sessions?dir=`) → transition notifications.
 * One state for the whole page — both the list and the session screen feed it.
 * @param {string} dir
 * @param {readonly TrackedRow[]} rows
 */
export function trackSessions(dir, rows) {
  tracker.track(dir, rows);
}
