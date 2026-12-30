import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

/**
 * The service worker (`public/sw.js`) under Node: the script runs in a `node:vm` context where the
 * service worker globals are mocks — a Cache storage, a `fetch` that serves the real `public/`
 * (or fails when "offline") and the handlers collected from `addEventListener`.
 */
const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const ORIGIN = 'http://127.0.0.1:4180';
const SOURCE = await readFile(path.join(PUBLIC, 'sw.js'), 'utf8');

/** What the worker sees of a request (a real `Request` cannot have the mode `navigate`). */
interface RequestLike {
  method: string;
  url: string;
  mode?: string;
  destination?: string;
}

interface CacheLike {
  addAll(urls: string[]): Promise<void>;
  keys(): Promise<string[]>;
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

type Fetch = (input: string | RequestLike) => Promise<Response>;

function createNetwork() {
  const state = { online: true, slow: false, calls: [] as string[], missing: new Set<string>(), overrides: new Map<string, string>() };
  let release: (() => void) | undefined;
  const fetchFromNetwork: Fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    const pathname = new URL(url).pathname;
    state.calls.push(pathname);
    if (!state.online) throw new TypeError('Failed to fetch');
    if (state.slow) await new Promise<void>((resolve) => {
      release = resolve;
    });
    if (state.missing.has(pathname)) return new Response('Not found', { status: 404 });
    const override = state.overrides.get(pathname);
    if (override !== undefined) return new Response(override, { status: 200 });
    try {
      return new Response(await readFile(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname)));
    } catch {
      return new Response('Not found', { status: 404 });
    }
  };
  return { state, fetch: fetchFromNetwork, release: () => release?.() };
}

function createCacheStorage(fetchFromNetwork: Fetch) {
  const entries = new Map<string, Map<string, Response>>();
  const open = async (name: string): Promise<CacheLike> => {
    const map = entries.get(name) ?? new Map<string, Response>();
    entries.set(name, map);
    return {
      // atomic like in the browser: a failed fetch leaves the cache untouched
      async addAll(urls) {
        const fetched = new Map<string, Response>();
        for (const url of urls) {
          const response = await fetchFromNetwork(url);
          if (!response.ok) throw new TypeError(`Request failed: ${url}`);
          fetched.set(new URL(url).href, response);
        }
        for (const [key, response] of fetched) map.set(key, response);
      },
      async keys() {
        return [...map.keys()];
      },
      // like in the browser: every match is a fresh response (a body can be read once)
      async match(key) {
        return map.get(new URL(key).href)?.clone();
      },
      async put(key, response) {
        map.set(new URL(key).href, response);
      },
    };
  };
  return { entries, open, keys: async () => [...entries.keys()], delete: async (name: string) => entries.delete(name) };
}

function createWorker() {
  const network = createNetwork();
  const caches = createCacheStorage(network.fetch);
  const handlers = new Map<string, (event: unknown) => void>();
  const lifetime = { skipWaiting: 0, claim: 0 };
  const worker = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener(type: string, handler: (event: unknown) => void) {
      handlers.set(type, handler);
    },
    async skipWaiting() {
      lifetime.skipWaiting++;
    },
    clients: {
      async claim() {
        lifetime.claim++;
      },
    },
  };
  const context = vm.createContext({ self: worker, caches, fetch: network.fetch, URL, Response });
  vm.runInContext(SOURCE, context, { filename: 'sw.js' });
  for (const type of ['install', 'activate', 'fetch']) assert.ok(handlers.get(type), `${type} handler`);
  return { network, caches, handlers, lifetime, cacheName: vm.runInContext('CACHE', context) as string };
}

type Worker = ReturnType<typeof createWorker>;

/** Runs `install` or `activate` to the end (the promise given to `waitUntil`). */
async function runLifecycle(w: Worker, type: 'install' | 'activate'): Promise<void> {
  const pending: Promise<unknown>[] = [];
  w.handlers.get(type)?.({ waitUntil: (promise: Promise<unknown>) => {
    pending.push(promise);
  } });
  await Promise.all(pending);
}

/** A fetch event: `taken` is the response the worker gives, `undefined` when it left the request to the browser; `background` is the work it keeps doing after answering. */
function dispatch(w: Worker, request: RequestLike): { taken: Promise<Response> | undefined; background: Promise<unknown> } {
  const out: { taken?: Promise<Response> } = {};
  const background: Promise<unknown>[] = [];
  w.handlers.get('fetch')?.({
    request,
    respondWith: (promise: Promise<Response>) => {
      out.taken = promise;
    },
    waitUntil: (promise: Promise<unknown>) => {
      background.push(promise);
    },
  });
  return { taken: out.taken, background: Promise.all(background) };
}

/** The worker's answer to a request, after its background work is done. */
async function answer(w: Worker, request: RequestLike): Promise<Response | undefined> {
  const { taken, background } = dispatch(w, request);
  const response = await taken;
  await background;
  return response;
}

/** An installed and activated worker with the shell cached. */
async function ready(): Promise<Worker> {
  const w = createWorker();
  await runLifecycle(w, 'install');
  await runLifecycle(w, 'activate');
  return w;
}

test('service worker: the shell is cached on install, the caches of old versions go on activate', async () => {
  const w = createWorker();
  await w.caches.open('kilo-remote-shell-v0'); // what a previous version left
  await w.caches.open('someone-elses-cache'); // not ours to delete
  await runLifecycle(w, 'install');
  assert.equal(w.lifetime.skipWaiting, 1, 'the new version takes over at once');
  const cache = await w.caches.open(w.cacheName);
  // the shell is every file of public/ except the worker itself (the page is cached as "/") — and every shell URL exists
  const files = (await readdir(PUBLIC)).filter((file) => file !== 'sw.js').map((file) => (file === 'index.html' ? '/' : `/${file}`)).sort();
  assert.deepEqual((await cache.keys()).map((url) => new URL(url).pathname).sort(), files);
  await runLifecycle(w, 'activate');
  assert.equal(w.lifetime.claim, 1, 'the open pages are claimed');
  assert.deepEqual((await w.caches.keys()).sort(), ['someone-elses-cache', w.cacheName].sort(), 'the old version is gone, the foreign cache stays');
});

test('service worker: a missing shell file fails the install and caches nothing', async () => {
  const w = createWorker();
  w.network.state.missing.add('/app.js');
  await assert.rejects(runLifecycle(w, 'install'));
  // the cache was opened (as in the browser) but stayed empty — the previous worker stays in charge
  assert.deepEqual(await (await w.caches.open(w.cacheName)).keys(), []);
  assert.equal(w.lifetime.skipWaiting, 0);
});

test('service worker: the API, other origins and non-GET requests are left to the browser', async () => {
  const w = await ready();
  const before = w.network.state.calls.length;
  const untouched: RequestLike[] = [
    { method: 'GET', url: `${ORIGIN}/api/events`, mode: 'cors', destination: '' }, // the SSE stream
    { method: 'GET', url: `${ORIGIN}/api/instances`, mode: 'cors', destination: '' },
    { method: 'POST', url: `${ORIGIN}/api/prompt`, mode: 'cors', destination: '' },
    { method: 'GET', url: 'https://evil.example/app.js', mode: 'no-cors', destination: 'script' },
    { method: 'POST', url: `${ORIGIN}/`, mode: 'navigate', destination: 'document' },
    { method: 'HEAD', url: `${ORIGIN}/app.js`, mode: 'no-cors', destination: 'script' },
  ];
  for (const request of untouched) {
    const { taken, background } = dispatch(w, request);
    assert.equal(taken, undefined, `${request.method} ${request.url}`);
    await background;
  }
  assert.equal(w.network.state.calls.length, before, 'nothing was fetched');
});

test('service worker: the page and the code — network first, the cache without a network', async () => {
  const w = await ready();
  const page = { mode: 'navigate', destination: 'document' };
  const online = await answer(w, { method: 'GET', url: `${ORIGIN}/?utm_source=launcher`, ...page });
  assert.ok(online);
  assert.equal(online.status, 200);
  assert.match(await online.text(), /id="app"/); // the real index.html
  assert.ok(w.network.state.calls.includes('/'), 'the network was asked first');

  // a newer page from the network replaces the cached one
  w.network.state.overrides.set('/', '<!doctype html><title>new</title>');
  const fresh = await answer(w, { method: 'GET', url: `${ORIGIN}/`, ...page });
  assert.equal(await fresh?.text(), '<!doctype html><title>new</title>');

  // offline: the cached copy — whatever the query of the address
  w.network.state.online = false;
  const offline = await answer(w, { method: 'GET', url: `${ORIGIN}/?from=home`, ...page });
  assert.equal(await offline?.text(), '<!doctype html><title>new</title>');
  const script = await answer(w, { method: 'GET', url: `${ORIGIN}/app.js`, mode: 'no-cors', destination: 'script' });
  assert.equal(await script?.text(), await readFile(path.join(PUBLIC, 'app.js'), 'utf8'));
  const style = await answer(w, { method: 'GET', url: `${ORIGIN}/style.css`, mode: 'no-cors', destination: 'style' });
  assert.equal(style?.status, 200);
  // a file that was never cached — an empty 504, not a failed response
  const unknown = await answer(w, { method: 'GET', url: `${ORIGIN}/later.css`, mode: 'no-cors', destination: 'style' });
  assert.equal(unknown?.status, 504);
});

test('service worker: images — the cached copy at once, a fresh one in the background', async () => {
  const w = await ready();
  w.network.state.overrides.set('/icon-192.png', 'new icon');
  w.network.state.slow = true;
  const { taken, background } = dispatch(w, { method: 'GET', url: `${ORIGIN}/icon-192.png`, mode: 'no-cors', destination: 'image' });
  const served = await taken; // does not wait for the network
  assert.ok(served);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), await readFile(path.join(PUBLIC, 'icon-192.png')), 'the cached copy');
  w.network.release(); // the network answers later
  await background;
  w.network.state.slow = false;
  w.network.state.online = false;
  const next = await answer(w, { method: 'GET', url: `${ORIGIN}/icon-192.png`, mode: 'no-cors', destination: 'image' });
  assert.equal(await next?.text(), 'new icon', 'the cache now holds the fresh copy');
});

test('service worker: fonts — the cached copy at once, a fresh one in the background', async () => {
  const w = await ready();
  w.network.state.overrides.set('/golos-latin.woff2', 'new font');
  w.network.state.slow = true;
  const { taken, background } = dispatch(w, { method: 'GET', url: `${ORIGIN}/golos-latin.woff2`, mode: 'cors', destination: 'font' });
  const served = await taken; // does not wait for the network
  assert.ok(served);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), await readFile(path.join(PUBLIC, 'golos-latin.woff2')), 'the cached copy');
  w.network.release(); // the network answers later
  await background;
  w.network.state.slow = false;
  w.network.state.online = false;
  const next = await answer(w, { method: 'GET', url: `${ORIGIN}/golos-latin.woff2`, mode: 'cors', destination: 'font' });
  assert.equal(await next?.text(), 'new font', 'the cache now holds the fresh copy');
});

test('service worker: without the network and without a cached page — an offline page, not an error', async () => {
  const w = await ready();
  w.caches.entries.clear(); // the browser evicted the cache
  w.network.state.online = false;
  const response = await answer(w, { method: 'GET', url: `${ORIGIN}/`, mode: 'navigate', destination: 'document' });
  assert.ok(response);
  assert.equal(response.status, 503);
  assert.match(String(response.headers.get('content-type')), /text\/html/);
  assert.match(await response.text(), /Kilo Remote/);
});
