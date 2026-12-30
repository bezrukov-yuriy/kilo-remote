import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import {
  buildSessionRows,
  createKiloClient,
  createSseParser,
  isForwardableEvent,
  parsePending,
  parseSessions,
  parseSseBlock,
  parseStatuses,
  subscribeEvents,
} from '../src/kiloClient.ts';
import { authorizationHeader, baseUrl, withDirectory } from '../src/discover.ts';
import type { Instance } from '../src/discover.ts';
import { startFakeKilo } from './fakeKilo.ts';

const SESSIONS = [
  { id: 'ses_a', slug: 'a', title: 'A', directory: '/p', time: { created: 10, updated: 30 } },
  { id: 'ses_b', parentID: 'ses_a', title: 'B', time: { created: 20, updated: 40 } },
  { id: 'ses_c', title: 'C', time: { created: 15, updated: 25 } },
  { nope: true },
  'str',
];

test('parseSessions / parseStatuses / parsePending: tolerant of extra fields and junk', () => {
  assert.deepEqual(parseSessions(SESSIONS), [
    { id: 'ses_a', parentID: null, title: 'A', created: 10, updated: 30 },
    { id: 'ses_b', parentID: 'ses_a', title: 'B', created: 20, updated: 40 },
    { id: 'ses_c', parentID: null, title: 'C', created: 15, updated: 25 },
  ]);
  assert.deepEqual(parseSessions(null), []);
  assert.deepEqual(parseSessions({}), []);
  assert.deepEqual(parseStatuses({ a: { type: 'busy' }, b: { type: 'idle' }, c: {}, d: 'x' }), { a: 'busy', b: 'idle' });
  assert.deepEqual(parsePending([{ id: 'per_1', sessionID: 'ses_a', permission: 'bash' }, { id: 1 }, null]), [{ id: 'per_1', sessionID: 'ses_a' }]);
});

test('buildSessionRows: roots without children, waiting beats busy, freshest first', () => {
  const rows = buildSessionRows(
    parseSessions(SESSIONS),
    { ses_a: 'busy', ses_c: 'retry', ses_b: 'busy' },
    [{ id: 'per_1', sessionID: 'ses_c' }],
    [{ id: 'que_1', sessionID: 'ses_c' }],
  );
  assert.deepEqual(rows, [
    { id: 'ses_a', title: 'A', time: { created: 10, updated: 30 }, status: 'busy', pending: 0 },
    { id: 'ses_c', title: 'C', time: { created: 15, updated: 25 }, status: 'waiting', pending: 2 },
  ]);
  assert.deepEqual(
    buildSessionRows(parseSessions(SESSIONS), {}, [], []).map((r) => r.status),
    ['idle', 'idle'],
  );
});

test('isForwardableEvent: four families, no deltas', () => {
  assert.equal(isForwardableEvent({ type: 'session.status', properties: {} }), true);
  assert.equal(isForwardableEvent({ type: 'message.part.updated' }), true);
  assert.equal(isForwardableEvent({ type: 'permission.replied' }), true);
  assert.equal(isForwardableEvent({ type: 'question.updated' }), true);
  assert.equal(isForwardableEvent({ type: 'message.part.delta', delta: 'x' }), false);
  assert.equal(isForwardableEvent({ type: 'session.next.tool.input.delta' }), false);
  assert.equal(isForwardableEvent({ type: 'sync', syncEvent: {} }), false);
  assert.equal(isForwardableEvent({ type: 'server.connected' }), false);
  assert.equal(isForwardableEvent({}), false);
});

test('parseSseBlock / createSseParser: data lines are joined, comments and event: are handled, CRLF', () => {
  assert.deepEqual(parseSseBlock(['event: x', 'data: {"a":1}']), { event: 'x', data: '{"a":1}' });
  assert.deepEqual(parseSseBlock(['data: a', 'data: b']), { event: null, data: 'a\nb' });
  assert.deepEqual(parseSseBlock([': ping']), null);
  assert.deepEqual(parseSseBlock(['data:']), { event: null, data: '' });

  const got: string[] = [];
  const parser = createSseParser((block) => got.push(`${block.event ?? ''}:${block.data}`));
  parser.feed('data: 1\r\n\r\ndata: {"a"');
  parser.feed(':2}\n\n: comment\n\ndata: 3\n\n');
  assert.deepEqual(got, [':1', ':{"a":2}', ':3']);
});

const INSTANCE: Instance = { pid: 1, port: 1, password: 'pw', directory: '/home/u/proj' };

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

test('createKiloClient: Basic auth, directory in the query, exception-free results', async () => {
  const seen: { url: string; auth: string | undefined; body: string; type: string | undefined }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization, body, type: req.headers['content-type'] });
      if (req.url?.startsWith('/fail/500')) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'boom' })); return; }
      if (req.url?.startsWith('/fail/html')) { res.writeHead(503, { 'Content-Type': 'text/html' }); res.end('<h1>down</h1>'); return; }
      if (req.url?.startsWith('/fail/json')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html></html>'); return; }
      if (req.url?.startsWith('/empty')) { res.writeHead(204); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const port = await listen(server);
  const instance = { ...INSTANCE, port };
  try {
    const client = createKiloClient(instance);
    assert.equal(baseUrl(instance), `http://127.0.0.1:${port}`);
    assert.equal(client.eventsUrl(), `http://127.0.0.1:${port}/event?directory=%2Fhome%2Fu%2Fproj`);

    const got = await client.get('/session');
    assert.deepEqual(got, { ok: true, value: { ok: true } });
    const posted = await client.post('/session/ses_a/message', { parts: [{ type: 'text', text: 'hi' }] });
    assert.equal(posted.ok, true);
    assert.equal(seen[0]?.auth, authorizationHeader('pw'));
    assert.equal(seen[0]?.url, withDirectory('/session', '/home/u/proj'));
    assert.equal(seen[1]?.url, withDirectory('/session/ses_a/message', '/home/u/proj'));
    assert.equal(seen[1]?.body, JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }));
    assert.equal(seen[1]?.type, 'application/json');

    assert.deepEqual(await client.get('/fail/500'), { ok: false, error: { code: 'http', status: 500, message: 'boom' } });
    const html = await client.get('/fail/html');
    assert.deepEqual(html, { ok: false, error: { code: 'http', status: 503, message: '<h1>down</h1>' } });
    assert.deepEqual(await client.get('/fail/json'), { ok: false, error: { code: 'parse', message: 'server response is not JSON' } });
    assert.deepEqual(await client.get('/empty'), { ok: true, value: null });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const dead = createKiloClient({ ...INSTANCE, port: 1 }, { timeoutMs: 500 });
  assert.deepEqual(await dead.get('/x'), { ok: false, error: { code: 'network', message: 'server unreachable' } });
});

test('createKiloClient: response timeout', async () => {
  const server = createServer((req) => { req.on('data', () => undefined); });
  const port = await listen(server);
  try {
    const client = createKiloClient({ ...INSTANCE, port }, { timeoutMs: 100 });
    assert.deepEqual(await client.get('/slow'), { ok: false, error: { code: 'timeout', message: 'server did not respond in time' } });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('subscribeEvents: events, filtering, reconnect after a disconnect, close()', async () => {
  const kilo = await startFakeKilo();
  const hub = new AbortController();
  const events: unknown[] = [];
  const connects: number[] = [];
  const disconnects: string[] = [];
  try {
    const instance: Instance = { pid: 1, port: kilo.port, password: kilo.password, directory: '/p' };
    const sub = subscribeEvents(createKiloClient(instance, { reconnectMinMs: 10 }), {
      onEvent: (event) => events.push(event),
      onConnect: (count) => connects.push(count),
      onDisconnect: () => disconnects.push('down'),
    }, hub.signal, { reconnectMinMs: 10 });
    await waitFor(() => connects.length === 1);
    kilo.emit({ type: 'session.status', properties: { sessionID: 'ses_a', status: { type: 'busy' } } });
    kilo.emit({ type: 'sync', syncEvent: {} });
    kilo.emit('not JSON');
    await waitFor(() => events.length >= 2);
    assert.deepEqual(events[0], { type: 'session.status', properties: { sessionID: 'ses_a', status: { type: 'busy' } } });

    kilo.dropEvents();
    await waitFor(() => connects.length === 2, 'reconnect');
    assert.deepEqual(disconnects, ['down']);
    kilo.emit({ type: 'session.idle', properties: { sessionID: 'ses_a' } });
    await waitFor(() => events.length >= 3);
    assert.equal((events.at(-1) as { type: string }).type, 'session.idle');

    sub.close();
    hub.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(connects.length, 2, 'no reconnects after close()');
  } finally {
    hub.abort();
    await kilo.close();
  }
});

async function waitFor(condition: () => boolean, what = 'condition', timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
