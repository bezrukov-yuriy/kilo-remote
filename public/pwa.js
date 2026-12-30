/**
 * PWA support of the page: registration of the service worker (`sw.js`) and the install prompt
 * behind the "Install app" button. The module touches no DOM at import time — test/pwa.test.ts
 * imports it under Node.
 */

/**
 * Registers the service worker at the scope `/`. Resolves to the registration, or `null` when the
 * browser has no service workers (an insecure origin, e.g. `http://<IP>`) or the registration
 * failed — the page works without the worker, only without installation and the offline shell.
 */
export async function registerServiceWorker(container = globalThis.navigator?.serviceWorker) {
  if (!container) return null;
  try {
    return await container.register('/sw.js', { scope: '/' });
  } catch {
    return null;
  }
}

/**
 * `true` when the page runs as an installed app: in its own window (`display-mode: standalone`) or from the iOS home screen (`navigator.standalone`).
 * @param {{ matchMedia?: (query: string) => { matches: boolean }, navigator?: { standalone?: boolean } }} [win]
 */
export function isStandalone(win = globalThis) {
  return win.matchMedia?.('(display-mode: standalone)').matches === true || win.navigator?.standalone === true;
}

/**
 * The install prompt. Chrome, Edge and Samsung Internet fire `beforeinstallprompt` once the app
 * meets the install criteria; the event is kept here, the browser's own infobar is suppressed and
 * the page shows the button instead. Safari and Firefox do not fire the event — there the browser
 * menu is the only way, and the button never appears.
 */
export function createInstallPrompt() {
  const changes = new EventTarget();
  let event = null;
  const changed = () => changes.dispatchEvent(new Event('change'));
  return {
    /** The browser offers the installation and the offer was not used yet. */
    get available() {
      return event !== null;
    },
    /** The `beforeinstallprompt` handler: keeps the event for the button. */
    capture(offered) {
      offered.preventDefault();
      event = offered;
      changed();
    },
    /** The offer is over: the app was installed or the event was used. */
    dismiss() {
      if (event === null) return;
      event = null;
      changed();
    },
    /** Calls `listener` whenever `available` changes; `options.signal` ends the watch (the button is gone). */
    onChange(listener, options) {
      changes.addEventListener('change', listener, options);
    },
    /** Shows the native dialog from a click; `accepted`, `dismissed` or `unavailable`. */
    async prompt() {
      if (event === null) return 'unavailable';
      const offered = event;
      event = null;
      changed();
      try {
        await offered.prompt();
        const choice = await offered.userChoice;
        return typeof choice?.outcome === 'string' ? choice.outcome : 'dismissed';
      } catch {
        return 'dismissed';
      }
    },
  };
}
