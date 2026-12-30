import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInstallPrompt, isStandalone, registerServiceWorker } from '../public/pwa.js';

/** A fake `beforeinstallprompt` event: counts the calls and answers with `outcome`. */
function fakeOffer(outcome: string) {
  const calls = { prevented: 0, prompted: 0 };
  return {
    calls,
    event: {
      preventDefault: () => {
        calls.prevented++;
      },
      prompt: async () => {
        calls.prompted++;
      },
      userChoice: Promise.resolve({ outcome }),
    },
  };
}

test('install prompt: captured once, offered once, then gone', async () => {
  const prompt = createInstallPrompt();
  assert.equal(prompt.available, false);
  assert.equal(await prompt.prompt(), 'unavailable');

  const offer = fakeOffer('accepted');
  const states: boolean[] = [];
  prompt.onChange(() => states.push(prompt.available));
  prompt.capture(offer.event);
  assert.equal(offer.calls.prevented, 1, "the browser's own infobar is suppressed");
  assert.equal(prompt.available, true);
  assert.deepEqual(states, [true], 'the button is shown');

  assert.equal(await prompt.prompt(), 'accepted');
  assert.equal(offer.calls.prompted, 1);
  assert.equal(prompt.available, false, 'the event can be used only once');
  assert.deepEqual(states, [true, false], 'the button is hidden');
  assert.equal(await prompt.prompt(), 'unavailable');
});

test('install prompt: dismissed after the installation; a watch ends with its signal', async () => {
  const prompt = createInstallPrompt();
  const life = new AbortController();
  let notified = 0;
  prompt.onChange(() => notified++, { signal: life.signal });
  prompt.capture(fakeOffer('accepted').event);
  assert.equal(notified, 1);
  prompt.dismiss(); // "appinstalled"
  assert.equal(prompt.available, false);
  assert.equal(notified, 2);
  prompt.capture(fakeOffer('dismissed').event);
  assert.equal(prompt.available, true);
  assert.equal(await prompt.prompt(), 'dismissed');
  assert.equal(prompt.available, false);
  prompt.capture(fakeOffer('accepted').event);
  life.abort(); // the list with the button is closed
  prompt.dismiss();
  assert.equal(notified, 5, 'no calls after the signal');
});

test('isStandalone: its own window, or the home screen of iOS', () => {
  assert.equal(isStandalone({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
  assert.equal(isStandalone({ matchMedia: () => ({ matches: true }), navigator: {} }), true, 'display-mode: standalone');
  assert.equal(isStandalone({ navigator: { standalone: true } }), true, 'iOS Safari has no matchMedia for it');
  assert.equal(isStandalone({}), false, 'nothing to go by');
});

test('registerServiceWorker: /sw.js at the scope / — or null when unsupported or failing', async () => {
  assert.equal(await registerServiceWorker(undefined), null, 'no service workers (an insecure origin)');
  const registration = {};
  const registerCalls: unknown[] = [];
  const container = {
    register: async (...args: unknown[]) => {
      registerCalls.push(args);
      return registration;
    },
  };
  assert.equal(await registerServiceWorker(container), registration);
  assert.deepEqual(registerCalls, [['/sw.js', { scope: '/' }]]);
  assert.equal(await registerServiceWorker({ register: async () => {
    throw new Error('unsupported');
  } }), null);
});
