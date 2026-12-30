import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  clearCookie,
  createRateLimiter,
  createSessionStore,
  generatePin,
  isPinShaped,
  MAX_PIN_ATTEMPTS,
  parseCookies,
  RATE_WINDOW_MS,
  sessionCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  verifyPin,
} from '../src/auth.ts';

test('generatePin: six digits, no leading zero, different across calls', () => {
  const pins = new Set(Array.from({ length: 50 }, generatePin));
  for (const pin of pins) assert.equal(isPinShaped(pin), true, pin);
  assert.ok(pins.size > 1);
});

test('isPinShaped / verifyPin', () => {
  assert.equal(isPinShaped('123456'), true);
  assert.equal(isPinShaped('12345'), false);
  assert.equal(isPinShaped('1234567'), false);
  assert.equal(isPinShaped(123456), false);
  assert.equal(verifyPin('482913', '482913'), true);
  assert.equal(verifyPin('482913', '482914'), false);
  assert.equal(verifyPin('482913', ' 482913'), false);
});

test('createRateLimiter: 5 wrong ones in the window → block with Retry-After; a correct PIN resets; the window expires', () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({ now: () => now });
  for (let i = 1; i < MAX_PIN_ATTEMPTS; i += 1) {
    limiter.fail('10.0.0.1');
    assert.deepEqual(limiter.check('10.0.0.1'), { allowed: true, retryAfterSec: 0 }, `attempt ${i}`);
  }
  limiter.fail('10.0.0.1');
  assert.deepEqual(limiter.check('10.0.0.1'), { allowed: false, retryAfterSec: RATE_WINDOW_MS / 1000 });
  assert.deepEqual(limiter.check('10.0.0.2'), { allowed: true, retryAfterSec: 0 }, 'another address is not blocked');

  now += 60_000;
  assert.equal(limiter.check('10.0.0.1').retryAfterSec, RATE_WINDOW_MS / 1000 - 60, 'window remainder');

  now += RATE_WINDOW_MS;
  assert.deepEqual(limiter.check('10.0.0.1'), { allowed: true, retryAfterSec: 0 }, 'window expired');

  limiter.fail('10.0.0.3');
  limiter.reset('10.0.0.3');
  limiter.fail('10.0.0.3');
  limiter.fail('10.0.0.3');
  limiter.fail('10.0.0.3');
  limiter.fail('10.0.0.3');
  assert.equal(limiter.check('10.0.0.3').allowed, true, 'after the reset the count started over');
});

test('createSessionStore: hash in the file, expiry, --reset, reloading from the file', async () => {
  let now = 1_700_000_000_000;
  const dir = await mkdtemp(path.join(tmpdir(), 'kilo-remote-auth-'));
  const file = path.join(dir, 'nested', 'sessions.json');
  try {
    const store = await createSessionStore(file, { now: () => now, warn: () => undefined });
    assert.equal(store.validate('nobody'), false);
    const token = store.issue();
    assert.equal(token.length, 43, '32 bytes base64url');
    assert.equal(store.validate(token), true);
    assert.equal(store.validate(`${token}x`), false);
    await store.flushed();
    const text = await readFile(file, 'utf8');
    assert.equal(text.includes(token), false, 'no raw token in the file');
    assert.equal(text.includes(createHash('sha256').update(token).digest('hex')), true, 'token hash in the file');
    assert.equal(JSON.parse(text).version, 1);

    now += SESSION_TTL_MS - 1;
    assert.equal(store.validate(token), true);
    now += 2;
    assert.equal(store.validate(token), false, 'expired');

    // reload: the file is read, expired entries are dropped
    const reloaded = await createSessionStore(file, { now: () => now });
    assert.equal(reloaded.validate(token), false);
    const fresh = reloaded.issue();
    await reloaded.flushed();
    const again = await createSessionStore(file, { now: () => now });
    assert.equal(again.validate(fresh), true, 'the token survives a restart');
    again.reset();
    await again.flushed();
    assert.equal(again.validate(fresh), false);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, sessions: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createSessionStore: a corrupted file is read as empty', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kilo-remote-auth-'));
  try {
    const file = path.join(dir, 'sessions.json');
    await writeFile(file, '{not json');
    const store = await createSessionStore(file, { warn: () => undefined });
    assert.equal(store.validate('anything'), false);
    const token = store.issue();
    await store.flushed();
    assert.equal(JSON.parse(await readFile(file, 'utf8')).sessions.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cookies: parsing and session cookie attributes', () => {
  assert.deepEqual(parseCookies('a=1; kilo_remote=abc%20def; b="x=y"'), { a: '1', kilo_remote: 'abc def', b: 'x=y' });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies('broken=%E0%A4%A; ok=1'), { broken: '%E0%A4%A', ok: '1' });
  const cookie = sessionCookie('tok', 60);
  assert.equal(cookie, `${SESSION_COOKIE}=tok; HttpOnly; SameSite=Strict; Path=/; Max-Age=60`);
  assert.equal(clearCookie(), `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
});
