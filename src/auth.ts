/**
 * Device authentication: PIN → session token in a cookie.
 *
 * The PIN is 6 digits, new on every bridge start, printed to the terminal. It is exchanged for
 * a token (32 random bytes) whose `sessions.json` file stores only the sha256 hash
 * with a 30-day lifetime — a device stays signed in across bridge restarts.
 * The attempt limit is in memory: 5 wrong PINs from an address in 10 minutes → 429 with `Retry-After`.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const PIN_PATTERN = /^\d{6}$/;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = 'kilo_remote';
export const MAX_PIN_ATTEMPTS = 5;
export const RATE_WINDOW_MS = 10 * 60 * 1000;

/** A new PIN — six random digits without a leading zero. */
export function generatePin(): string {
  return String(randomInt(100000, 1000000));
}

/** Whether the entered PIN is shaped correctly (6 digits) — checked before comparison. */
export function isPinShaped(value: unknown): value is string {
  return typeof value === 'string' && PIN_PATTERN.test(value);
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

/** Constant-time PIN comparison — via sha256, so the length does not affect timing. */
export function verifyPin(expected: string, attempt: string): boolean {
  const a = digest(expected);
  const b = digest(attempt);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// ─── Attempt limit ──────────────────────────────────────────────────────────────

export interface RateStatus {
  allowed: boolean;
  /** Seconds until the counter resets (when `allowed === false`). */
  retryAfterSec: number;
}

export interface RateLimiter {
  /** Count a wrong attempt. */
  fail(ip: string): void;
  /** A correct PIN resets the counter. */
  reset(ip: string): void;
  check(ip: string): RateStatus;
}

export interface RateLimiterOptions {
  maxAttempts?: number;
  windowMs?: number;
  now?: () => number;
}

interface Attempts {
  count: number;
  firstAt: number;
}

/** In-memory attempt limit per address; expired records are dropped on every call. */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const maxAttempts = options.maxAttempts ?? MAX_PIN_ATTEMPTS;
  const windowMs = options.windowMs ?? RATE_WINDOW_MS;
  const now = options.now ?? Date.now;
  const attempts = new Map<string, Attempts>();

  function prune(): void {
    for (const [ip, record] of attempts) {
      if (now() - record.firstAt >= windowMs) attempts.delete(ip);
    }
  }

  return {
    fail(ip) {
      prune();
      const record = attempts.get(ip);
      if (record) record.count += 1;
      else attempts.set(ip, { count: 1, firstAt: now() });
    },
    reset(ip) {
      attempts.delete(ip);
    },
    check(ip) {
      prune();
      const record = attempts.get(ip);
      if (!record || record.count < maxAttempts) return { allowed: true, retryAfterSec: 0 };
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((record.firstAt + windowMs - now()) / 1000)) };
    },
  };
}

// ─── Session tokens ────────────────────────────────────────────────────────────

interface StoredSession {
  hash: string;
  expiresAt: number;
}

interface StoreFile {
  version: 1;
  sessions: StoredSession[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStore(text: string): StoredSession[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sessions)) return [];
  const out: StoredSession[] = [];
  for (const entry of parsed.sessions) {
    if (isRecord(entry) && typeof entry.hash === 'string' && typeof entry.expiresAt === 'number') {
      out.push({ hash: entry.hash, expiresAt: entry.expiresAt });
    }
  }
  return out;
}

export interface SessionStore {
  /** Issues a new token and remembers its hash. */
  issue(): string;
  /** The token is known and not expired. */
  validate(token: string): boolean;
  /** Drop expired tokens. */
  prune(): void;
  /** Delete all sessions (`npm start -- --reset`). */
  reset(): void;
  /** The file has been rewritten (for tests). */
  flushed(): Promise<void>;
}

export interface SessionStoreOptions {
  ttlMs?: number;
  now?: () => number;
  /** Warning — the state file is not writable. */
  warn?: (message: string) => void;
}

/** Sessions in `~/.config/kilo-remote/sessions.json`: only token hashes and expiry times. The file is read before the first call. */
export async function createSessionStore(file: string, options: SessionStoreOptions = {}): Promise<SessionStore> {
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.error(message));
  let sessions: StoredSession[] = [];
  let saves: Promise<void> = Promise.resolve();

  try {
    sessions = parseStore(await readFile(file, 'utf8'));
  } catch {
    sessions = [];
  }

  function save(): Promise<void> {
    const payload: StoreFile = { version: 1, sessions };
    saves = saves.then(async () => {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
        await rename(tmp, file);
      } catch {
        warn(`Failed to write ${file} — sessions live only in memory until the next start`);
      }
    });
    return saves;
  }

  return {
    issue() {
      const token = randomBytes(32).toString('base64url');
      sessions.push({ hash: sha256Hex(token), expiresAt: now() + ttlMs });
      void save();
      return token;
    },
    validate(token) {
      if (token.length < 20 || token.length > 200) return false;
      const hash = sha256Hex(token);
      const found = sessions.find((session) => session.hash === hash);
      return found !== undefined && found.expiresAt > now();
    },
    prune() {
      sessions = sessions.filter((session) => session.expiresAt > now());
      void save();
    },
    reset() {
      sessions = [];
      void save();
    },
    flushed: () => saves,
  };
}

// ─── Cookie ────────────────────────────────────────────────────────────────────

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // broken encoding — keep the value as is
    }
    if (name) out[name] = value;
  }
  return out;
}

/** Session cookie: HttpOnly, SameSite=Strict, site-wide. */
export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

/** Clears the session cookie (after `--reset` or sign-out). */
export function clearCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
