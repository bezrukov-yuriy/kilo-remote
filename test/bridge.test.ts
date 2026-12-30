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

/** Isolated bridge environment: its own static files, its own session file and an empty `/proc` without instances. */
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

/** Nobody listens on the port: the connection did not establish (in WSL mirrored mode a closed port may not refuse it — a timeout counts as free too). */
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

test('startBridge: start, PIN, sessions survive a restart, reset on a live bridge, stop', async () => {
  const dir = await workspace();
  try {
    const seen: string[] = [];
    const first = await startBridge(options(dir, { onInstances: (instances) => seen.push(describeInstances(instances)) }));
    if (!first.ok) throw new Error(first.error.message);
    const bridge = first.bridge;
    assert.match(bridge.pin, /^[1-9]\d{5}$/);
    assert.ok(bridge.port > 0, 'port 0 → assigned by the system');
    assert.equal(bridge.host, '127.0.0.1');
    assert.deepEqual(bridge.instances(), []);

    assert.equal((await call(bridge.port, 'GET', '/')).status, 200);
    assert.equal((await call(bridge.port, 'POST', '/api/pin', { body: { pin: '000000' } })).status, 401);
    const signedIn = await call(bridge.port, 'POST', '/api/pin', { body: { pin: bridge.pin } });
    assert.equal(signedIn.status, 200);
    const cookie = String(signedIn.headers['set-cookie']).split(';')[0] ?? '';
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
    assert.equal((await call(bridge.port, 'GET', '/api/instances', { cookie })).status, 200);

    // restart on the same port: the PIN is new, the device cookie survives
    const oldPin = bridge.pin;
    await bridge.stop();
    assert.equal(await isPortFree(bridge.port), true);
    await bridge.stop();
    const second = await startBridge(options(dir, { port: bridge.port }));
    if (!second.ok) throw new Error(second.error.message);
    assert.equal(second.bridge.port, bridge.port);
    assert.notEqual(second.bridge.pin, oldPin);
    assert.equal((await call(second.bridge.port, 'GET', '/api/instances', { cookie })).status, 200, 'cookie survives the restart');
    assert.equal((await call(second.bridge.port, 'POST', '/api/pin', { body: { pin: oldPin } })).status, 401, 'the old PIN no longer works');

    // session reset on a live bridge: the file is rewritten, the token is revoked
    await second.bridge.resetSessions();
    const stored = JSON.parse(await readFile(dir.sessionsFile, 'utf8')) as { sessions: unknown[] };
    assert.deepEqual(stored.sessions, []);
    assert.equal((await call(second.bridge.port, 'GET', '/api/instances', { cookie })).status, 401);

    await second.bridge.stop();
    assert.equal(await isPortFree(second.bridge.port), true);
    assert.deepEqual(seen, [], '`onInstances` is not called without instances');
  } finally {
    await dir.cleanup();
  }
});

test('startBridge: port busy — a result with EADDRINUSE, after release the port is available', async () => {
  const dir = await workspace();
  try {
    const owner = await startBridge(options(dir));
    if (!owner.ok) throw new Error(owner.error.message);
    const blocked = await startBridge(options(dir, { port: owner.bridge.port }));
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.error.code, 'EADDRINUSE');
    assert.match(blocked.error.message, new RegExp(`^Failed to start the server on 127\\.0\\.0\\.1:${owner.bridge.port}: `));
    assert.equal((await call(owner.bridge.port, 'GET', '/')).status, 200, 'the owner keeps running');

    await owner.bridge.stop();
    const again = await startBridge(options(dir, { port: owner.bridge.port }));
    if (!again.ok) throw new Error(again.error.message);
    assert.equal(again.bridge.port, owner.bridge.port);
    await again.bridge.stop();
  } finally {
    await dir.cleanup();
  }
});

test('resetSessionStore: deletes tokens without starting the server', async () => {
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

test('describeInstances and defaultSessionsFile', () => {
  assert.equal(describeInstances([]), 'not found — open a VS Code window with the Kilo Code extension');
  const instances: Instance[] = [
    { pid: 1, port: 4096, password: 'x', directory: '/home/u/proj' },
    { pid: 2, port: 5000, password: 'y', directory: '/' },
  ];
  assert.equal(describeInstances(instances), 'proj (127.0.0.1:4096)  / (127.0.0.1:5000)');
  assert.match(defaultSessionsFile(), /kilo-remote\/sessions\.json$/);
});
