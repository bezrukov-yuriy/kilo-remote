import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultSessionsFile, describeInstances, resetSessionStore, startBridge } from '../src/bridge.ts';
import type { BridgeOptions } from '../src/bridge.ts';
import { createSessionStore, SESSION_COOKIE } from '../src/auth.ts';
import type { Instance } from '../src/discover.ts';

interface Workspace {
  publicDir: string;
  sessionsFile: string;
  procRoot: string;
  cleanup(): Promise<void>;
}

/** Изолированное окружение моста: своя статика, свой файл сессий и пустой `/proc` без экземпляров. */
async function workspace(): Promise<Workspace> {
  const root = await mkdtemp(path.join(tmpdir(), 'kilo-remote-bridge-'));
  const publicDir = path.join(root, 'public');
  const procRoot = path.join(root, 'proc');
  await mkdir(publicDir);
  await mkdir(procRoot);
  await writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>t</title>');
  return { publicDir, sessionsFile: path.join(root, 'state', 'sessions.json'), procRoot, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function options(dir: Workspace, extra: Partial<BridgeOptions> = {}): BridgeOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    publicDir: dir.publicDir,
    sessionsFile: dir.sessionsFile,
    registry: { procRoot: dir.procRoot, rescanIntervalMs: 0 },
    warn: () => undefined,
    ...extra,
  };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
}

async function call(port: number, method: string, pathname: string, init: { body?: unknown; cookie?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.cookie) headers['Cookie'] = init.cookie;
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  await res.text();
  return { status: res.status, headers: Object.fromEntries(res.headers) };
}

/** Порт никто не слушает: соединение не установилось (в mirrored-режиме WSL закрытый порт может и не отбить его — таймаут тоже «свободен»). */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const finish = (free: boolean) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(1500, () => finish(true));
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
  });
}

test('startBridge: запуск, PIN, сессии переживают перезапуск, сброс на живом мосту, остановка', async () => {
  const dir = await workspace();
  try {
    const seen: string[] = [];
    const first = await startBridge(options(dir, { onInstances: (instances) => seen.push(describeInstances(instances)) }));
    if (!first.ok) throw new Error(first.error.message);
    const bridge = first.bridge;
    assert.match(bridge.pin, /^[1-9]\d{5}$/);
    assert.ok(bridge.port > 0, 'порт 0 → назначенный системой');
    assert.equal(bridge.host, '127.0.0.1');
    assert.deepEqual(bridge.instances(), []);

    assert.equal((await call(bridge.port, 'GET', '/')).status, 200);
    assert.equal((await call(bridge.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401);
    const signedIn = await call(bridge.port, 'POST', '/api/pin', { body: { pin: bridge.pin } });
    assert.equal(signedIn.status, 200);
    const cookie = String(signedIn.headers['set-cookie']).split(';')[0] ?? '';
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
    assert.equal((await call(bridge.port, 'GET', '/api/instances', { cookie })).status, 200);

    // перезапуск на том же порту: PIN новый, cookie телефона переживает
    const oldPin = bridge.pin;
    await bridge.stop();
    assert.equal(await isPortFree(bridge.port), true);
    await bridge.stop();
    const second = await startBridge(options(dir, { port: bridge.port }));
    if (!second.ok) throw new Error(second.error.message);
    assert.equal(second.bridge.port, bridge.port);
    assert.notEqual(second.bridge.pin, oldPin);
    assert.equal((await call(second.bridge.port, 'GET', '/api/instances', { cookie })).status, 200, 'cookie переживает перезапуск');
    assert.equal((await call(second.bridge.port, 'POST', '/api/pin', { body: { pin: oldPin } })).status, 401, 'старый PIN не годится');

    // сброс сессий на живом мосту: файл перезаписан, токен отозван
    await second.bridge.resetSessions();
    const stored = JSON.parse(await readFile(dir.sessionsFile, 'utf8')) as { sessions: unknown[] };
    assert.deepEqual(stored.sessions, []);
    assert.equal((await call(second.bridge.port, 'GET', '/api/instances', { cookie })).status, 401);

    await second.bridge.stop();
    assert.equal(await isPortFree(second.bridge.port), true);
    assert.deepEqual(seen, [], 'без экземпляров `onInstances` не вызывается');
  } finally {
    await dir.cleanup();
  }
});

test('startBridge: занятый порт — результат с EADDRINUSE, после освобождения порт доступен', async () => {
  const dir = await workspace();
  try {
    const owner = await startBridge(options(dir));
    if (!owner.ok) throw new Error(owner.error.message);
    const blocked = await startBridge(options(dir, { port: owner.bridge.port }));
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.error.code, 'EADDRINUSE');
    assert.match(blocked.error.message, new RegExp(`^Не удалось запустить сервер на 127\\.0\\.0\\.1:${owner.bridge.port}: `));
    assert.equal((await call(owner.bridge.port, 'GET', '/')).status, 200, 'владелец продолжает работать');

    await owner.bridge.stop();
    const again = await startBridge(options(dir, { port: owner.bridge.port }));
    if (!again.ok) throw new Error(again.error.message);
    assert.equal(again.bridge.port, owner.bridge.port);
    await again.bridge.stop();
  } finally {
    await dir.cleanup();
  }
});

test('resetSessionStore: удаляет токены без запуска сервера', async () => {
  const dir = await workspace();
  try {
    const store = await createSessionStore(dir.sessionsFile, { warn: () => undefined });
    const token = store.issue();
    await store.flushed();
    const before = JSON.parse(await readFile(dir.sessionsFile, 'utf8')) as { sessions: { hash: string }[] };
    assert.equal(before.sessions.length, 1);

    await resetSessionStore(dir.sessionsFile);
    const after = JSON.parse(await readFile(dir.sessionsFile, 'utf8')) as { sessions: unknown[] };
    assert.deepEqual(after.sessions, []);
    const reopened = await createSessionStore(dir.sessionsFile, { warn: () => undefined });
    assert.equal(reopened.validate(token), false);
  } finally {
    await dir.cleanup();
  }
});

test('describeInstances и defaultSessionsFile', () => {
  assert.equal(describeInstances([]), 'не найдены — откройте окно VS Code с расширением Kilo Code');
  const instances: Instance[] = [
    { pid: 1, port: 4096, password: 'x', directory: '/home/u/proj' },
    { pid: 2, port: 5000, password: 'y', directory: '/' },
  ];
  assert.equal(describeInstances(instances), 'proj (127.0.0.1:4096)  / (127.0.0.1:5000)');
  assert.match(defaultSessionsFile(), /kilo-remote\/sessions\.json$/);
});
