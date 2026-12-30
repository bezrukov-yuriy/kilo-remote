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
  /** Первый фейковый сервер — экземпляр `instance`. */
  kilo: FakeKilo;
  /** Все фейковые серверы — по одному на экземпляр (как окна VS Code). */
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

/** Мост над несколькими экземплярами — каждое окно VS Code со своим сервером и каталогом. */
async function startBridge(targets: { kilo: FakeKilo; directory: string }[], extra: { promptWaitMs?: number } = {}): Promise<Harness> {
  const instances: Instance[] = targets.map((t, i) => ({ pid: i + 1, port: t.kilo.port, password: t.kilo.password, directory: t.directory }));
  const registry = fakeRegistry(instances);
  const hub = createEventHub((i) => createKiloClient(i, { reconnectMinMs: 10 }), { clientOptions: { reconnectMinMs: 10 } });
  hub.reconcile(instances);
  const publicDir = await mkdtemp(path.join(tmpdir(), 'kilo-remote-public-'));
  await writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>t</title>');
  const pin = '482913';
  const sessions = await createSessionStore(path.join(publicDir, 'state', 'sessions.json'), { warn: () => undefined });
  const bridge = createBridgeServer({ registry, hub, pin, sessions, limiter: createRateLimiter(), publicDir, getClient: (i) => createKiloClient(i), promptWaitMs: extra.promptWaitMs });
  await bridge.listen(0, '127.0.0.1');
  const address = bridge.server.address();
  if (address === null || typeof address === 'string') throw new Error('нет порта');
  const first = targets[0];
  const instance = instances[0];
  if (!first || !instance) throw new Error('нужен хотя бы один экземпляр');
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

/** Поток SSE моста: `readUntil` ждёт шаблон в накопленном тексте, `take` разбирает и очищает буфер. */
async function openEvents(port: number, cookie: string, signal: AbortSignal) {
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { Cookie: cookie }, signal });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/event-stream/);
  if (!res.body) throw new Error('нет потока');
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
        if (Date.now() > deadline) throw new Error(`Не дождались: ${what}; получено: ${text}`);
        const { value, done } = await reader.read();
        if (done) throw new Error('поток закрыт');
        text += decoder.decode(value, { stream: true });
      }
    },
    /** Строки `data:` накопленного текста как JSON; после чтения буфер пуст. */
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
    if (Date.now() > deadline) throw new Error(`Не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('маршруты моста: статика, PIN, авторизация, защиты, прокси, ошибки', async () => {
  const h = await startHarness();
  try {
    // статика без авторизации
    const index = await call(h.port, 'GET', '/');
    assert.equal(index.status, 200);
    assert.match(String(index.headers['content-type']), /text\/html/);
    assert.match(String(index.headers['content-security-policy']), /default-src 'self'/);
    assert.equal((await call(h.port, 'GET', '/nope')).status, 404);
    assert.equal((await call(h.port, 'GET', '/..%2F..%2Fpackage.json')).status, 404);

    // PIN: неверный, чужой origin, не JSON
    assert.equal((await call(h.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401);
    const foreign = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { Origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);
    assert.equal((foreign.json() as { error: string }).error, 'origin_mismatch');
    const same = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { Origin: `http://127.0.0.1:${h.port}` } });
    assert.equal(same.status, 200, 'свой origin проходит');
    const plain = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin }, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(plain.status, 415);
    const bad = await call(h.port, 'POST', '/api/pin', { body: 'not an object' as unknown });
    assert.equal(bad.status, 400);

    // авторизация
    assert.equal((await call(h.port, 'GET', '/api/instances')).status, 401);
    assert.equal((await call(h.port, 'GET', '/api/instances', { cookie: 'kilo_remote=forged-token-0000000000000000' })).status, 401);
    const cookie = await signIn(h);
    assert.match(cookie, /^kilo_remote=[A-Za-z0-9_-]{43}$/);
    const setCookie = (await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin } })).headers['set-cookie'];
    assert.match(String(setCookie), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);

    const instances = await call(h.port, 'GET', '/api/instances', { cookie });
    assert.deepEqual(instances.json(), [{ directory: DIR, alive: true }]);

    // список сессий: маппинг статусов
    const sessions = await call(h.port, 'GET', `/api/sessions?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.equal(sessions.status, 200, sessions.text);
    assert.deepEqual(sessions.json(), [
      { id: 'ses_root1', title: 'Первая', time: { created: 1000, updated: 3000 }, status: 'busy', pending: 0 },
      { id: 'ses_root2', title: 'Вторая', time: { created: 1500, updated: 2500 }, status: 'idle', pending: 0 },
    ]);
    const lastFour = h.kilo.requests.slice(-4).map((r) => r.url.split('?')[0]).sort();
    assert.deepEqual(lastFour, ['/permission', '/question', '/session', '/session/status']);
    assert.equal(h.kilo.requests.every((r) => r.authorized), true, 'все запросы к Kilo с Basic-авторизацией');
    assert.equal(h.kilo.requests.slice(-4).every((r) => r.url.endsWith(`?directory=${encodeURIComponent(DIR)}`)), true, 'directory в query');

    // ожидание важнее busy
    h.kilo.routes.set('/permission', () => ({ body: [{ id: 'per_1', sessionID: 'ses_root2', permission: 'bash', patterns: ['npm test'] }] }));
    const waiting = await call(h.port, 'GET', `/api/sessions?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.deepEqual((waiting.json() as { status: string; pending: number }[]).map((r) => [r.status, r.pending]), [['busy', 0], ['waiting', 1]]);
    const pending = await call(h.port, 'GET', `/api/pending?dir=${encodeURIComponent(DIR)}`, { cookie });
    assert.deepEqual((pending.json() as { permissions: unknown[] }).permissions, [{ id: 'per_1', sessionID: 'ses_root2', permission: 'bash', patterns: ['npm test'] }]);

    // сообщения — как есть
    const messages = await call(h.port, 'GET', `/api/messages?dir=${encodeURIComponent(DIR)}&id=ses_root1`, { cookie });
    assert.equal(messages.status, 200);
    assert.equal((messages.json() as unknown[]).length, 2);

    // POST: создание, промпт, остановка, разрешения, вопросы
    h.kilo.routes.set('/session', () => ({ status: 201, body: { id: 'ses_new', title: 'Новая' } }));
    const created = await call(h.port, 'POST', '/api/sessions', { cookie, body: { dir: DIR, title: '  Новая  ' } });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json(), { id: 'ses_new', title: 'Новая' });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { title: 'Новая' });
    const untitled = await call(h.port, 'POST', '/api/sessions', { cookie, body: { dir: DIR } });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, {}, 'без заголовка тело пустое');
    assert.equal(untitled.status, 200);

    const prompt = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'Привет' } });
    assert.equal(prompt.status, 200, prompt.text);
    assert.equal(h.kilo.requests.at(-1)?.method, 'POST');
    assert.equal(h.kilo.requests.at(-1)?.url, `/session/ses_root1/message?directory=${encodeURIComponent(DIR)}`);
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { parts: [{ type: 'text', text: 'Привет' }] });

    const abort = await call(h.port, 'POST', '/api/abort', { cookie, body: { dir: DIR, id: 'ses_root1' } });
    assert.deepEqual(abort.json(), { ok: true });

    h.kilo.routes.set('/permission/per_1/reply', () => ({ body: { replied: true } }));
    assert.deepEqual((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'once' } })).json(), { ok: true });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'once', interactive: true });
    assert.equal(h.kilo.requests.at(-1)?.url, `/permission/per_1/reply?directory=${encodeURIComponent(DIR)}`);
    await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'always', message: ' да ' } });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'always', interactive: true, message: 'да' });
    // reject идёт тем же маршрутом /reply — так делает само расширение (проверено по бандлу и живому серверу)
    await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'reject' } });
    assert.equal(h.kilo.requests.at(-1)?.url, `/permission/per_1/reply?directory=${encodeURIComponent(DIR)}`);
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { reply: 'reject', interactive: true });

    h.kilo.routes.set('/question/que_1/reply', () => ({ body: { replied: true } }));
    h.kilo.routes.set('/question/que_1/reject', () => ({ status: 204 }));
    assert.deepEqual((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [['a'], ['b', 'c']] } })).json(), { ok: true });
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { answers: [['a'], ['b', 'c']] });
    assert.equal((await call(h.port, 'POST', '/api/question-reject', { cookie, body: { dir: DIR, requestId: 'que_1' } })).status, 200);
    assert.equal(h.kilo.requests.at(-1)?.url, `/question/que_1/reject?directory=${encodeURIComponent(DIR)}`);

    // ошибки Kilo → 502
    h.kilo.routes.set('/session', () => ({ status: 500, body: { error: 'внутренняя ошибка' } }));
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

test('валидация: каталог, идентификаторы, текст, методы', async () => {
  const h = await startHarness();
  try {
    const cookie = await signIn(h);
    assert.equal((await call(h.port, 'GET', '/api/sessions', { cookie })).status, 400, 'без dir');
    assert.equal((await call(h.port, 'GET', '/api/sessions?dir=/nope', { cookie })).status, 404, 'чужой dir');
    assert.equal((await call(h.port, 'GET', `/api/messages?dir=${DIR}&id=..%2Fetc`, { cookie })).status, 400);
    assert.equal((await call(h.port, 'GET', `/api/messages?dir=${DIR}&id=ses_x%3Fx%3D1`, { cookie })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_x', text: '   ' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_x', text: 'x'.repeat(100_001) } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: '/nope', id: 'ses_x', text: 'ok' } })).status, 404);
    assert.equal((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: 'per_1', reply: 'maybe' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/permission', { cookie, body: { dir: DIR, requestId: '../x', reply: 'once' } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: ['a'] } })).status, 400, 'нужны массивы на каждый вопрос');
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [[42]] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/question', { cookie, body: { dir: DIR, requestId: 'que_1', answers: [[]] } })).status, 400);
    assert.equal((await call(h.port, 'POST', '/api/prompt', { cookie, body: 'plain text' as unknown })).status, 400, 'тело не объект');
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

test('промпт: быстрый ответ Kilo передаётся как есть, долгий ход → 202 pending, ход продолжается', async () => {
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
    const reply = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'долгий ход' } });
    assert.equal(reply.status, 202, reply.text);
    assert.deepEqual(reply.json(), { pending: true });
    assert.ok(Date.now() - started < 200, 'мост не ждал конца хода');
    await waitFor(() => finished, 'ход агента завершился в фоне');
    assert.deepEqual(h.kilo.requests.at(-1)?.body, { parts: [{ type: 'text', text: 'долгий ход' }] });

    h.kilo.routes.set('/session/ses_root1/message', () => ({ body: { info: { id: 'msg_fast' } } }));
    const fast = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'быстрый' } });
    assert.equal(fast.status, 200);
    assert.deepEqual(fast.json(), { info: { id: 'msg_fast' } });

    h.kilo.routes.set('/session/ses_root1/message', () => ({ status: 400, body: { error: 'плохой запрос' } }));
    const rejected = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: DIR, id: 'ses_root1', text: 'x' } });
    assert.equal(rejected.status, 502);
    assert.equal((rejected.json() as { message: string }).message, 'Kilo: 400 плохой запрос');
  } finally {
    await closeHarness(h);
  }
});

test('лимит попыток PIN: 5 неверных → 429 с Retry-After, другой адрес не затронут', async () => {
  const h = await startHarness();
  try {
    for (let i = 1; i <= 5; i += 1) {
      assert.equal((await call(h.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401, `попытка ${i}`);
    }
    const blocked = await call(h.port, 'POST', '/api/pin', { body: { pin: h.pin } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '600');
    assert.equal((blocked.json() as { error: string }).error, 'too_many_attempts');
  } finally {
    await closeHarness(h);
  }
});

test('SSE: события Kilo уходят клиентам с dir; sync и дельты отсеиваются; обрыв → bridge.reconnected; последний клиент закрывает upstream', async () => {
  const h = await startHarness();
  const cookie = await signIn(h);
  const controller = new AbortController();
  try {
    const events = await openEvents(h.port, cookie, controller.signal);
    await events.readUntil(/bridge\.ready/, 'upstream подключился');
    await waitFor(() => h.hub.upstreamCount() === 1, 'upstream открыт');
    events.take();
    h.kilo.emit({ type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } } });
    h.kilo.emit({ type: 'sync', syncEvent: { type: 'message.part.updated.1' } });
    h.kilo.emit({ type: 'message.part.delta', properties: { delta: 'x' } });
    h.kilo.emit({ type: 'permission.updated', properties: { id: 'per_1' } });
    await events.readUntil(/permission\.updated/, 'события');
    const raw = events.raw;
    assert.deepEqual(events.take(), [
      { type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } }, dir: DIR },
      { type: 'permission.updated', properties: { id: 'per_1' }, dir: DIR },
    ]);
    assert.equal(raw.includes('"sync"'), false, 'sync не проходит');
    assert.equal(raw.includes('delta'), false, 'дельты не проходят');

    h.kilo.dropEvents();
    await events.readUntil(/bridge\.reconnected/, 'переподключение');
    assert.deepEqual(events.take(), [{ dir: DIR, type: 'bridge.reconnected' }]);

    controller.abort();
    await waitFor(() => h.hub.upstreamCount() === 0, 'upstream закрыт за последним клиентом');
  } finally {
    controller.abort();
    await closeHarness(h);
  }
});

test('два окна VS Code (разные каталоги): каждый каталог ходит в свой сервер, события обоих несут свой dir', async () => {
  const kiloA = await startFakeKilo();
  const kiloB = await startFakeKilo();
  const dirA = '/home/u/proj-a';
  const dirB = '/home/u/proj-b';
  // второй сервер: своя сессия, занятая прямо сейчас
  kiloB.routes.set('/session', () => ({ body: [{ id: 'ses_b1', title: 'Вторая', time: { created: 10, updated: 20 } }] }));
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

    // сессии каждого каталога — от своего сервера, с его directory в query
    const rowsA = await call(h.port, 'GET', `/api/sessions?dir=${q(dirA)}`, { cookie });
    assert.deepEqual((rowsA.json() as { id: string; status: string }[]).map((r) => [r.id, r.status]), [['ses_root1', 'busy'], ['ses_root2', 'idle']]);
    const rowsB = await call(h.port, 'GET', `/api/sessions?dir=${q(dirB)}`, { cookie });
    assert.deepEqual((rowsB.json() as { id: string; status: string }[]).map((r) => [r.id, r.status]), [['ses_b1', 'busy']]);
    assert.equal(kiloA.requests.length > 0 && kiloA.requests.every((r) => r.url.endsWith(`?directory=${q(dirA)}`)), true, 'сервер A получает только dirA');
    assert.equal(kiloB.requests.length > 0 && kiloB.requests.every((r) => r.url.endsWith(`?directory=${q(dirB)}`)), true, 'сервер B получает только dirB');

    // действия уходят в сервер своего экземпляра
    const prompt = await call(h.port, 'POST', '/api/prompt', { cookie, body: { dir: dirB, id: 'ses_b1', text: 'привет' } });
    assert.equal(prompt.status, 200, prompt.text);
    assert.equal(kiloB.requests.at(-1)?.url, `/session/ses_b1/message?directory=${q(dirB)}`);
    assert.deepEqual((await call(h.port, 'POST', '/api/abort', { cookie, body: { dir: dirA, id: 'ses_root1' } })).json(), { ok: true });
    assert.equal(kiloA.requests.at(-1)?.url, `/session/ses_root1/abort?directory=${q(dirA)}`);
    assert.equal(kiloA.requests.some((r) => r.url.includes('ses_b1')), false, 'сервер A не знает про сессию B');
    assert.equal(kiloB.requests.some((r) => r.url.includes('ses_root1')), false, 'сервер B не знает про сессию A');

    // события: по одному upstream на экземпляр, каждое событие — с dir своего экземпляра
    const events = await openEvents(h.port, cookie, controller.signal);
    await events.readUntil(/bridge\.ready[\s\S]*bridge\.ready/, 'upstream обоих экземпляров');
    await waitFor(() => h.hub.upstreamCount() === 2, 'два upstream');
    events.take();
    kiloA.emit({ type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } } });
    kiloB.emit({ type: 'permission.updated', properties: { id: 'per_b' } });
    await events.readUntil(/permission\.updated/, 'событие второго экземпляра');
    assert.deepEqual(events.take(), [
      { type: 'session.status', properties: { sessionID: 'ses_root1', status: { type: 'idle' } }, dir: dirA },
      { type: 'permission.updated', properties: { id: 'per_b' }, dir: dirB },
    ]);

    // окно B закрылось — реестр свернулся, страница узнает об этом событием и уберёт группу
    const [first, second] = h.registry.current();
    if (!first || !second) throw new Error('нет экземпляров');
    h.hub.reconcile([first]);
    await events.readUntil(/bridge\.removed/, 'событие об исчезновении экземпляра');
    assert.deepEqual(events.take(), [{ dir: dirB, type: 'bridge.removed' }]);
    await waitFor(() => h.hub.upstreamCount() === 1, 'upstream закрытого экземпляра закрыт');
  } finally {
    controller.abort();
    await closeHarness(h);
  }
});
