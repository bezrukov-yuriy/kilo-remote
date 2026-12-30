/**
 * Аутентификация телефона: PIN → сессионный токен в cookie.
 *
 * PIN — 6 цифр, новый при каждом запуске моста, печатается в терминале. Обменивается на
 * токен (32 случайных байта), который в файле `sessions.json` хранится только sha256-хэшем
 * со сроком 30 дней — телефон остаётся в системе и после перезапуска моста.
 * Лимит попыток — в памяти: 5 неверных PIN с адреса за 10 минут → 429 с `Retry-After`.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const PIN_PATTERN = /^\d{6}$/;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = 'kilo_remote';
export const MAX_PIN_ATTEMPTS = 5;
export const RATE_WINDOW_MS = 10 * 60 * 1000;

/** Новый PIN — случайные 6 цифр без ведущего нуля. */
export function generatePin(): string {
  return String(randomInt(100000, 1000000));
}

/** Годится ли введённый PIN по форме (6 цифр) — проверяется до сравнения. */
export function isPinShaped(value: unknown): value is string {
  return typeof value === 'string' && PIN_PATTERN.test(value);
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

/** Сравнение PIN за постоянное время — по sha256, чтобы длина не влияла на время. */
export function verifyPin(expected: string, attempt: string): boolean {
  const a = digest(expected);
  const b = digest(attempt);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// ─── Лимит попыток ──────────────────────────────────────────────────────────────

export interface RateStatus {
  allowed: boolean;
  /** Секунд до сброса счётчика (когда `allowed === false`). */
  retryAfterSec: number;
}

export interface RateLimiter {
  /** Засчитать неверную попытку. */
  fail(ip: string): void;
  /** Верный PIN — счётчик обнуляется. */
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

/** Лимит попыток по адресам в памяти; просроченные записи убираются при каждом обращении. */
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

// ─── Сессионные токены ─────────────────────────────────────────────────────────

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
  /** Выдаёт новый токен и запоминает его хэш. */
  issue(): string;
  /** Токен известен и не просрочен. */
  validate(token: string): boolean;
  /** Убрать просроченные. */
  prune(): void;
  /** Удалить все сессии (`npm start -- --reset`). */
  reset(): void;
  /** Файл перезаписан (для тестов). */
  flushed(): Promise<void>;
}

export interface SessionStoreOptions {
  ttlMs?: number;
  now?: () => number;
  /** Предупреждение — файл состояния недоступен для записи. */
  warn?: (message: string) => void;
}

/** Сессии в `~/.config/kilo-remote/sessions.json`: только хэши токенов и сроки. Файл читается до первого обращения. */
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
        warn(`Не удалось записать ${file} — сессии живут только в памяти до перезапуска`);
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
      // повреждённая кодировка — берём как есть
    }
    if (name) out[name] = value;
  }
  return out;
}

/** Cookie сессии: HttpOnly, SameSite=Strict, на весь сайт. */
export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

/** Убирает cookie сессии (после `--reset` или выхода). */
export function clearCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
