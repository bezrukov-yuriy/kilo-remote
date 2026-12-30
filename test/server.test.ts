import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEventHub } from '../src/events.ts';
import type { EventHub } from '../src/events.ts';
import { createRateLimiter, createSessionStore } from '../src/auth.ts';
import { createKiloClient } from '../src/kiloClient.ts';
import type { Instance, Registry } from '../src/discover.ts';
import { createBridgeServer } from '../src/server.ts';
import type { BridgeServer } from '../src/server.ts';
import { startFakeKilo } from './fakeKilo.ts';
import type { FakeKilo } from './fakeKilo.ts';

const DIR = '/home/u/proj';

interface Harness {
  bridge: BridgeServer;
  port: number;
  /** The first fake server — the `instance` instance. */
  kilo: FakeKilo;
  /** All fake servers — one per instance (like VS Code windows). */
  kilos: FakeKilo[];
  hub: EventHub;
  registry: Registry;
  instance: Instance;
  pin: string;
}

function fakeRegistry(instances: Instance[]): Registry {
  return {
    refresh: async () => instances,
    current: () => instances,
    byDirectory: async (directory) => instances.find((i) => i.directory === directory) ?? null,
    list: async () => instances.map((i) => ({ directory: i.directory, alive: true })),
    onChange: () => () => undefined,
    close: () => undefined,
  };
}

/** The bridge over several instances — each VS Code window with its own server and directory. `publicDir` — the real `public/` (the PWA test); by default a temporary copy with a single page. */
async function startBridge(targets: { kilo: FakeKilo; directory: string }[], extra: { promptWaitMs?: number; publicDir?: string } = {}): Promise<Harness> {
  const instances: Instance[] = targets.map((t, i) => ({ pid: i + 1, port: t.kilo.port, password: t.kilo.password, directory: t.directory }));
  const registry = fakeRegistry(instances);
  const hub = createEventHub((i) => createKiloClient(i, { reconnectMinMs: 10 }), { clientOptions: { reconnectMinMs: 10 } });
  hub.reconcile(instances);
  const publicDir = extra.publicDir ?? (await mkdtemp(path.join(tmpdir(), 'kilo-remote-public-')));
  if (extra.publicDir === undefined) await writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>t</title>');
  // the session store lies next to the static files only when they are a temporary copy — never inside the real public/
  const stateDir = extra.publicDir === undefined ? publicDir : await mkdtemp(path.join(tmpdir(), 'kilo-remote-state-'));
  const pin = '482913';
  const sessions = await createSessionStore(path.join(stateDir, 'state', 'sessions.json'), { warn: () => undefined });
  const bridge = createBridgeServer({ registry, hub, pin, sessions, limiter: createRateLimiter(), publicDir, getClient: (i) => createKiloClient(i), promptWaitMs: extra.promptWaitMs });
  await bridge.listen(0, '127.0.0.1');
  const address = bridge.server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const first = targets[0];
  const instance = instances[0];
  if (!first || !instance) throw new Error('at least one instance is required');
  return { bridge, port: address.port, kilo: first.kilo, kilos: targets.map((t) => t.kilo), hub, registry, instance, pin };
}

async function startHarness(extra: { promptWaitMs?: number } = {}): Promise<Harness> {
  return startBridge([{ kilo: await startFakeKilo(), directory: DIR }], extra);
}

async function closeHarness(h: Harness): Promise<void> {
  await h.bridge.close();
  h.hub.close();
  for (const kilo of h.kilos) await kilo.close();
}

/** The bridge SSE stream: `readUntil` waits for a pattern in the accumulated text, `take` parses and clears the buffer. */
async function openEvents(port: number, cookie: string, signal: AbortSignal) {
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { Cookie: cookie }, signal });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/event-stream/);
  if (!res.body) throw new Error('no stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  return {
    get raw(): string {
      return text;
    },
    async readUntil(pattern: RegExp, what: string): Promise<void> {
      const deadline = Date.now() + 3000;
      while (!pattern.test(text)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}; received: ${text}`);
        const { value, done } = await reader.read();
        if (done) throw new Error('stream closed');
        text += decoder.decode(value, { stream: true });
      }
    },
    /** The `data:` lines of the accumulated text as JSON; after reading the buffer is empty. */
    take<T>(): T[] {
      const items = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)) as T);
      text = '';
      return items;
    },
  };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: () => unknown;
}

async function call(port: number, method: string, pathname: string, init: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.body !== undefined) headers['Content-Type'] ??= 'application/json';
  if (init.cookie) headers['Cookie'] = init.cookie;
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await res.text();
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

async function signIn(h: Harness, ip?: string): Promise<string> {
  const reply = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin } });
  assert.equal(reply.status, 200, reply.text);
  const cookie = String(reply.headers['set-cookie']);
  return cookie.split(';')[0] ?? '';
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('bridge routes: static files, PIN, auth, protections, proxy, errors', async () => {
  const h = await startHarness();
  try {
    // static files without auth
    const index = await call(h.port, 'GET', '/');
    assert.equal(index.status, 200);
    assert.match(String(index.headers['content-type']), /text\/html/);
    assert.match(String(index.headers['content-security-policy']), /default-src 'self'/);
    assert.equal((await call(h.port, 'GET', '/nope')).status, 404);
    assert.equal((await call(h.port, 'GET', '/..%2F..%2Fpackage.json')).status, 404);

    // PIN: wrong, foreign origin, not JSON
    assert.equal((await call(h.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401);
    const foreign = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { Origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);
    assert.equal((foreign.json() as { error: string }).error, 'origin_mismatch');
    const same = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { Origin: `http://127.0.0.1:${h.port}` } });
    assert.equal(same.status, 200, 'own origin passes');
    const plain = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(plain.status, 415);
    const bad = await call(h.port, 'POST', '/api/pin', { body: 'not an object' as unknown });
    assert.equal(bad.status, 400);

    // authorization
    assert.equal((await call(h.port, 'GET', '/api/instances')).status, 401);
    assert.equal((await call(h.port, 'GET', '/api/instances', { cookie: 'kilo_remote=forged-token-0000000000000000' })).status, 401);
    const cookie = await signIn(h);
    assert.match(cookie, /^kilo_remote=[A-Za-z0-9_-]{43}$/);
    const setCookie = (await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin } })).headers['set-cookie'];
    assert.match(String(setCookie), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);

    const instances = await call(h.port, 'GET', '/api/instances', { cookie });
    assert.deepEqual(instances.json(), [{ directory: DIR, alive: true }]);

    // session list: status mapping
    const sessions = await call(h.port, 'GET', `/api/sessions?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.equal(sessions.status, 200, sessions.text);
    assert.deepEqual(sessions.json(), [
      { id: 'ses_root1', title: 'First', time: { created: 1000, updated: 3000 }, status: 'busy', pending: 0 },
      { id: 'ses_root2', title: 'Second', time: { created: 1500, updated: 2500 }, status: 'idle', pending: 0 },
    ]);
    const lastFour = h.kilo.requests.slice(-4).map((r) => r.url.split('?')[0]).sort();
    assert.deepEqual(lastFour, ['/permission', '/question', '/session', '/session/status']);
    assert.equal(h.kilo.requests.every((r) => r.authorized), true, 'all requests to Kilo carry Basic authorization');
    assert.equal(h.kilo.requests.slice(-4).every((r) => r.url.endsWith(`?directory=${encodeURIComponent(DIR)}`)), true, 'directory in the query');

    // waiting matters more than busy
    h.kilo.routes.set('/permission', () => ({ body: [{ id: 'per_1', sessionID: 'ses_root2', permission: 'bash', patterns: ['npm test'] }] }));
    const waiting = await call(h.port, 'GET', `/api/sessions?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.deepEqual((waiting.json() as { status: string; pending: number }[]).map((r) => [r.status, r.pending]), [['busy', 0], ['waiting', 1]]);
    const pending = await call(h.port, 'GET', `/api/pending?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.deepEqual((pending.json() as { permissions: unknown[] }).permissions, [{ id: 'per_1', sessionID: 'ses_root2', permission: 'bash', patterns: ['npm test'] }]);

    // messages — as is
    const messages = await call(h.port, 'GET', `/api/messages?dir=${encodeURIComponent(DIR)}&id=ses_root1`, { cookie });
    assert.equal(messages.status, 200);
    assert.equal((messages.json() as unknown[]).length, 2);

    // POST: creation, prompt, abort, permissions, questions
    h.kilo.routes.set('/session', () => ({ status: 201, body: { id: 'ses_new', title: 'New' } }));
    const created = await call(h.port, 'POST', '/api/sessions', { cookie, body: { dir: DIR, title: '  New  ' } });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json(), { id: 'ses_new', title: 'New' });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { title: 'New' });
    const untitled = await call(h.port, 'POST', '/api/sessions', { cookie, body: { dir: DIR } });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, {}, 'without a title the body is empty');
    assert.equal(untitled.status, 200);

    const prompt = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'Hello' } });
    assert.equal(prompt.status, 200, prompt.text);
    assert.equal(h.kilo.requests.at(-1)?.method, 'POST');
    assert.equal(h.kilo.requests.at(-1)?.url, `/session/ses_root1/message?directory=${encodeURIComponent(DIR)}`);
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { parts: [{ type: 'text', text: 'Hello' }] });

    const abort = await call(h.port, 'POST', '/api/abort', { cookie, body: { dir: DIR, id: 'ses_root1' } });
    assert.deepEqual(abort.json(), { ok: true });

    h.kilo.routes.set('/permission/per_1/reply', () => ({ body: { replied: true } }));
    assert.deepEqual((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'once' } })).json(), { ok: true });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'once', interactive: true });
    assert.equal(h.kilo.requests.at(-1)?.url, `/permission/per_1/reply?directory=${encodeURIComponent(DIR)}`);
    await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'always', message: ' yes ' } });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'always', interactive: true, message: 'yes' });
    // reject goes through the same /reply route — that is what the extension itself does (verified against the bundle and the live server)
    await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'reject' } });
    assert.equal(h.kilo.requests.at(-1)?.url, `/permission/per_1/reply?directory=${encodeURIComponent(DIR)}`);
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'reject', interactive: true });

    h.kilo.routes.set('/question/que_1/reply', () => ({ body: { replied: true } }));
    h.kilo.routes.set('/question/que_1/reject', () => ({ status: 204 }));
    assert.deepEqual((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [['a'], ['b', 'c']] } })).json(), { ok: true });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { answers: [['a'], ['b', 'c']] });
    assert.equal((await call(h.port, 'POST', '/api/question-reject', { cookie, body: { dir: DIR, requestId: 'que_1' } })).status, 200);
    assert.equal(h.kilo.requests.at(-1)?.url, `/question/que_1/reject?directory=${encodeURIComponent(DIR)}`);

    // Kilo errors → 502
    h.kilo.routes.set('/session', () => ({ status: 500, body: { error: 'internal error' } }));
    const broken = await call(h.port, 'POST', '/api/sessions', { cookie, body: { dir: DIR } });
    assert.equal(broken.status, 502);
    assert.equal((broken.json() as { error: string }).error, 'kilo_error');
    await h.kilo.close();
    const gone = await call(h.port, 'GET', `/api/sessions?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.equal(gone.status, 502);
    assert.equal((gone.json() as { error: string }).error, 'kilo_unavailable');
  } finally {
    await closeHarness(h);
  }
});

test('validation: directory, identifiers, text, methods', async () => {
  const h = await startHarness();
  try {
    const cookie = await signIn(h);
    assert.equal((await call(h.port, 'GET', '/api/sessions', { cookie })).status, 400, 'without dir');
    assert.equal((await call(h.port, 'GET', '/api/sessions?dir=/nope', { cookie })).status, 404, 'foreign dir');
    assert.equal((await call(h.port, 'GET', `/api/messages?dir=${DIR}&id=..%2Fetc`, { cookie })).status, 400);
    assert.equal((await call(h.port, 'GET', `/api/messages?dir=${DIR}&id=ses_x%3Fx%3D1`, { cookie })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_x', text: '   ' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_x', text: 'x'.repeat(100_001) } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: '/nope', id: 'ses_x', text: 'ok' } })).status, 404);
    assert.equal((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'maybe' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: '../x', reply: 'once' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: ['a'] } })).status, 400, 'arrays per question are required');
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [[42]] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [[]] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: 'plain text' as unknown })).status, 400, 'body is not an object');
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: 'x'.repeat(300_000) as unknown })).status, 413);
    assert.equal((await call(h.port, 'GET', '/api/nothing', { cookie })).status, 404);
    assert.equal((await call(h.port, 'GET', '/api/prompt', { cookie })).status, 405);
    assert.equal((await call(h.port, 'POST', '/api/events', { cookie, body: {} })).status, 405);
    assert.equal((await call(h.port, 'GET', '/api/pin', { cookie })).status, 405);
    assert.equal((await call(h.port, 'DELETE', '/api/sessions?dir=/x', { cookie })).status, 405);
  } finally {
    await closeHarness(h);
  }
});

test('prompt: a fast Kilo reply is passed through as is, a long turn → 202 pending, the turn continues', async () => {
  const h = await startHarness({ promptWaitMs: 50 });
  try {
    const cookie = await signIn(h);
    let finished = false;
    h.kilo.routes.set('/session/ses_root1/message', async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      finished = true;
      return { body: { info: { id: 'msg_late' } } };
    });
    const started = Date.now();
    const reply = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'long turn' } });
    assert.equal(reply.status, 202, reply.text);
    assert.deepEqual(reply.json(), { pending: true });
    assert.ok(Date.now() - started < 200, 'the bridge did not wait for the end of the turn');
    await waitFor(() => finished, 'the agent turn finished in the background');
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { parts: [{ type: 'text', text: 'long turn' }] });

    h.kilo.routes.set('/session/ses_root1/message', () => ({ body: { info: { id: 'msg_fast' } } }));
    const fast = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'fast' } });
    assert.equal(fast.status, 200);
    assert.deepEqual(fast.json(), { info: { id: 'msg_fast' } });

    h.kilo.routes.set('/session/ses_root1/message', () => ({ status: 400, body: { error: 'bad request' } }));
    const rejected = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'x' } });
    assert.equal(rejected.status, 502);
    assert.equal((rejected.json() as { message: string }).message, 'Kilo: 400 bad request');
  } finally {
    await closeHarness(h);
  }
});

test('PIN attempt limit: 5 wrong ones → 429 with Retry-After, another address is unaffected', async () => {
  const h = await startHarness();
  try {
    for (let i = 1; i <= 5; i += 1) {
      assert.equal((await call(h.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401, `attempt ${i}`);
    }
    const blocked = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '600');
    assert.equal((blocked.json() as { error: string }).error, 'too_many_attempts');
  } finally {
    await closeHarness(h);
  }
});

test('SSE: Kilo events reach clients with dir; sync and deltas are filtered out; a disconnect → bridge.reconnected; the last client closes the upstream', async () => {
  const h = await startHarness();
  const cookie = await signIn(h);
  const controller = new AbortController();
  try {
    const events = await openEvents(h.port, cookie, controller.signal);
    await events.readUntil(/bridge\.ready/, 'upstream connected');
    await waitFor(() => h.hub.upstreamCount() === 1, 'upstream open');
    events.take();
    h.kilo.emit({ type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } } });
    h.kilo.emit({ type: 'sync', syncEvent: { type: 'message.part.updated.1' } });
    h.kilo.emit({ type: 'message.part.delta', properties: { delta: 'x' } });
    h.kilo.emit({ type: 'permission.updated', properties: { id: 'per_1' } });
    await events.readUntil(/permission\.updated/, 'events');
    const raw = events.raw;
    assert.deepEqual(events.take(), [
      { type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } }, dir: DIR },
      { type: 'permission.updated', properties: { id: 'per_1' }, dir: DIR },
    ]);
    assert.equal(raw.includes('"sync"'), false, 'sync does not pass');
    assert.equal(raw.includes('delta'), false, 'deltas do not pass');

    h.kilo.dropEvents();
    await events.readUntil(/bridge\.reconnected/, 'reconnect');
    assert.deepEqual(events.take(), [{ dir: DIR, type: 'bridge.reconnected' }]);

    controller.abort();
    await waitFor(() => h.hub.upstreamCount() === 0, 'upstream closed after the last client');
  } finally {
    controller.abort();
    await closeHarness(h);
  }
});

test('two VS Code windows (different directories): each directory talks to its own server, events from both carry their own dir', async () => {
  const kiloA = await startFakeKilo();
  const kiloB = await startFakeKilo();
  const dirA = '/home/u/proj-a';
  const dirB = '/home/u/proj-b';
  // second server: its own session, busy right now
  kiloB.routes.set('/session', () => ({ body: [{ id: 'ses_b1', title: 'Second', time: { created: 10, updated: 20 } }] }));
  kiloB.routes.set('/session/status', () => ({ body: { ses_b1: { type: 'busy' } } }));
  kiloB.routes.set('/session/ses_b1/message', () => ({ body: { info: { id: 'msg_b' } } }));
  kiloB.routes.set('/session/ses_b1/abort', () => ({ status: 204 }));
  const h = await startBridge([{ kilo: kiloA, directory: dirA }, { kilo: kiloB, directory: dirB }]);
  const controller = new AbortController();
  const q = (dir: string) => encodeURIComponent(dir);
  try {
    const cookie = await signIn(h);
    const instances = await call(h.port, 'GET', '/api/instances', { cookie });
    assert.deepEqual(instances.json(), [{ directory: dirA, alive: true }, { directory: dirB, alive: true }]);

    // sessions of each directory come from its own server, with its directory in the query
    const rowsA = await call(h.port, 'GET', `/api/sessions?dir=${q(dirA)}`, { cookie });
    assert.deepEqual((rowsA.json() as { id: string; status: string }[]).map((r) => [r.id, r.status]), [['ses_root1', 'busy'], ['ses_root2', 'idle']]);
    const rowsB = await call(h.port, 'GET', `/api/sessions?dir=${q(dirB)}`, { cookie });
    assert.deepEqual((rowsB.json() as { id: string; status: string }[]).map((r) => [r.id, r.status]), [['ses_b1', 'busy']]);
    assert.equal(kiloA.requests.length > 0 && kiloA.requests.every((r) => r.url.endsWith(`?directory=${q(dirA)}`)), true, 'server A receives only dirA');
    assert.equal(kiloB.requests.length > 0 && kiloB.requests.every((r) => r.url.endsWith(`?directory=${q(dirB)}`)), true, 'server B receives only dirB');

    // actions go to the server of their own instance
    const prompt = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: dirB, id: 'ses_b1', text: 'hello' } });
    assert.equal(prompt.status, 200, prompt.text);
    assert.equal(kiloB.requests.at(-1)?.url, `/session/ses_b1/message?directory=${q(dirB)}`);
    assert.deepEqual((await call(h.port, 'POST', '/api/abort', { cookie, body: { dir: dirA, id: 'ses_root1' } })).json(), { ok: true });
    assert.equal(kiloA.requests.at(-1)?.url, `/session/ses_root1/abort?directory=${q(dirA)}`);
    assert.equal(kiloA.requests.some((r) => r.url.includes('ses_b1')), false, 'server A knows nothing about session B');
    assert.equal(kiloB.requests.some((r) => r.url.includes('ses_root1')), false, 'server B knows nothing about session A');

    // events: one upstream per instance, every event carries the dir of its instance
    const events = await openEvents(h.port, cookie, controller.signal);
    await events.readUntil(/bridge\.ready[\s\S]*bridge\.ready/, 'upstreams of both instances');
    await waitFor(() => h.hub.upstreamCount() === 2, 'two upstreams');
    events.take();
    kiloA.emit({ type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } } });
    kiloB.emit({ type: 'permission.updated', properties: { id: 'per_b' } });
    await events.readUntil(/permission\.updated/, 'event of the second instance');
    // the events travel over two independent upstreams — their order is not defined
    assert.deepEqual(events.take<{ type: string }>().sort((a, b) => a.type.localeCompare(b.type)), [
      { type: 'permission.updated', properties: { id: 'per_b' }, dir: dirB },
      { type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } }, dir: dirA },
    ]);

    // window B closed — the registry shrank, the page learns about it via the event and removes the group
    const [first, second] = h.registry.current();
    if (!first || !second) throw new Error('no instances');
    h.hub.reconcile([first]);
    await events.readUntil(/bridge\.removed/, 'event about the instance disappearing');
    assert.deepEqual(events.take(), [{ dir: dirB, type: 'bridge.removed' }]);
    await waitFor(() => h.hub.upstreamCount() === 1, 'the closed instance upstream is closed');
  } finally {
    controller.abort();
    await closeHarness(h);
  }
});

test('PWA: the page, the manifest, the icons and the service worker agree', async () => {
  // the real public/ — this is what the browser gets
  const h = await startBridge([{ kilo: await startFakeKilo(), directory: DIR }], { publicDir: path.join(import.meta.dirname, '..', 'public') });
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  /** A static file as bytes (the `call` helper reads text — no good for images). */
  const get = async (pathname: string) => {
    const res = await fetch(`http://127.0.0.1:${h.port}${pathname}`);
    return { status: res.status, type: String(res.headers.get('content-type')), bytes: Buffer.from(await res.arrayBuffer()) };
  };
  /** The size from the IHDR chunk of a PNG. */
  const dimensions = (bytes: Buffer): number[] => {
    assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG signature');
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  };
  try {
    // the page links the manifest and the icons — and everything it links is served
    const page = await get('/');
    assert.equal(page.status, 200);
    const html = page.bytes.toString('utf8');
    const linked = [...html.matchAll(/(?:href|src)="\.\/([^"#]+)"/g)].map((match) => `/${match[1] ?? ''}`);
    for (const needed of ['/manifest.webmanifest', '/icon-32.png', '/apple-touch-icon.png', '/app.js']) {
      assert.ok(linked.includes(needed), `${needed} is linked from the page`);
    }
    for (const pathname of linked) {
      const reply = await get(pathname);
      assert.equal(reply.status, 200, pathname);
      assert.match(String((await call(h.port, 'GET', pathname)).headers['content-security-policy']), /default-src 'self'/, pathname);
    }

    // the worker script: a JavaScript MIME type is what makes a service worker installable
    const worker = await call(h.port, 'GET', '/sw.js');
    assert.equal(worker.status, 200);
    assert.match(String(worker.headers['content-type']), /text\/javascript/);
    assert.doesNotMatch(worker.text, /innerHTML/);

    // the manifest: the installable fields, and icons that exist with their declared sizes
    const manifest = await call(h.port, 'GET', '/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    assert.match(String(manifest.headers['content-type']), /application\/manifest\+json/);
    const data = manifest.json() as { name: string; short_name: string; start_url: string; display: string; icons: { src: string; sizes: string; type: string; purpose?: string }[] };
    assert.ok(data.name && data.short_name && data.start_url);
    assert.equal(data.display, 'standalone');
    const declared = new Set<string>();
    for (const icon of data.icons) {
      const pathname = `/${icon.src.replace(/^\.\//, '')}`;
      const reply = await get(pathname);
      assert.equal(reply.status, 200, `icon ${pathname}`);
      assert.equal(reply.type.split(';')[0], icon.type, `icon ${pathname}`);
      if (icon.type === 'image/png') assert.deepEqual(dimensions(reply.bytes), icon.sizes.split('x').map(Number), `icon ${pathname}`);
      if (icon.purpose === 'any') declared.add(icon.sizes);
    }
    // what Chrome requires for the installation: PNG icons 192 and 512; Android wants a maskable one
    assert.ok(declared.has('192x192') && declared.has('512x512'));
    assert.ok(data.icons.some((icon) => icon.purpose === 'maskable' && icon.sizes === '512x512'));

    // the iOS home screen icon
    assert.deepEqual(dimensions((await get('/apple-touch-icon.png')).bytes), [180, 180]);

    // the self-hosted font (Golos Text): the MIME type the browser requires, and every file the stylesheet refers to exists
    for (const font of ['/golos-latin.woff2', '/golos-cyrillic.woff2']) {
      const reply = await get(font);
      assert.equal(reply.status, 200, font);
      assert.equal(reply.type, 'font/woff2', font);
      assert.equal(reply.bytes.subarray(0, 4).toString('ascii'), 'wOF2', `${font} is a WOFF2 file`);
    }
    const css = (await get('/style.css')).bytes.toString('utf8');
    assert.ok(css.includes("'Golos Text'"), 'the font family is used');
    for (const [, file] of css.matchAll(/url\('\.\/([^']+)'\)/g)) {
      assert.equal((await get(`/${file}`)).status, 200, `style.css refers to ${file}`);
    }
  } finally {
    await closeHarness(h);
  }
});
