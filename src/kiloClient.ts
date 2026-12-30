/**
 * Клиент сервера `kilo serve` — тот же API, которым пользуется вебвью расширения.
 *
 * Формы ответов зафиксированы зондом (`src/probe.ts`) на Kilo Code 7.11.3:
 * `/session` — массив `{id, parentID?, title, time: {created, updated}, …}`;
 * `/session/status` — `{<sessionID>: {type: "busy" | "retry" | "idle"}}`;
 * `/permission` и `/question` — массивы ожидающих запросов `{id, sessionID, …}`;
 * `/session/{id}/message` — массив `{info: {id, role, time, …}, parts: [...]}`;
 * `/event` — SSE, каждая запись `data:` — JSON `{id, type, properties}` (без `event:`).
 *
 * Неудача — результат `{ ok: false, error }`, без исключений через границу модуля.
 * Части переписки мост не разбирает — передаёт как есть.
 */
import { authorizationHeader, baseUrl, withDirectory } from './discover.ts';
import type { Instance } from './discover.ts';

export type Result<T> = { ok: true; value: T } | { ok: false; error: KiloError };

/** Ошибка обращения к серверу Kilo: таймаут, сеть, HTTP-статус или не-JSON. */
export interface KiloError {
  code: 'timeout' | 'network' | 'http' | 'parse';
  /** Статус HTTP-ответа, если ответ был. */
  status?: number;
  message: string;
}

export const REQUEST_TIMEOUT_MS = 30_000;
/** Промпт: `POST /session/{id}/message` отвечает сообщением ассистента — то есть после всего хода агента. */
export const PROMPT_TIMEOUT_MS = 30 * 60 * 1000;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
/** Соединение, проживший дольше, считается стабильным — пауза переподключения начинается заново. */
export const STABLE_CONNECTION_MS = 5_000;

// ─── Разбор ответов ────────────────────────────────────────────────────────────

/** Сессия в списке — только поля, которые нужны мосту. */
export interface SessionSummary {
  id: string;
  parentID: string | null;
  title: string;
  created: number;
  updated: number;
}

/** Ожидающий ответа запрос (разрешение или вопрос) — только адрес; остальное уходит клиенту как есть. */
export interface PendingItem {
  id: string;
  sessionID: string;
}

/** Строка сессии в ответе моста. */
export interface SessionRow {
  id: string;
  title: string;
  time: { created: number; updated: number };
  /** `waiting` — есть неотвеченные запросы; `busy` — выполняется; иначе `idle`. */
  status: 'busy' | 'waiting' | 'idle';
  /** Число ожидающих разрешений и вопросов. */
  pending: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `/session` → `SessionSummary[]`; элементы без `id` пропускаются. */
export function parseSessions(body: unknown): SessionSummary[] {
  if (!Array.isArray(body)) return [];
  const out: SessionSummary[] = [];
  for (const item of body) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const time = isRecord(item.time) ? item.time : {};
    out.push({
      id: item.id,
      parentID: typeof item.parentID === 'string' ? item.parentID : null,
      title: typeof item.title === 'string' ? item.title : '',
      created: typeof time.created === 'number' ? time.created : 0,
      updated: typeof time.updated === 'number' ? time.updated : 0,
    });
  }
  return out;
}

/** `/session/status` → `sessionID → type`. */
export function parseStatuses(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(body)) return out;
  for (const [id, status] of Object.entries(body)) {
    if (isRecord(status) && typeof status.type === 'string') out[id] = status.type;
  }
  return out;
}

/** `/permission` или `/question` → элементы с `id` и `sessionID`; прочие пропускаются. */
export function parsePending(body: unknown): PendingItem[] {
  if (!Array.isArray(body)) return [];
  const out: PendingItem[] = [];
  for (const item of body) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.sessionID !== 'string') continue;
    out.push({ id: item.id, sessionID: item.sessionID });
  }
  return out;
}

const RUNNING_STATUSES: ReadonlySet<string> = new Set(['busy', 'retry']);

/** Строки сессий: только корневые (без `parentID`), `waiting` важнее `busy`, по времени изменения (свежие сверху). */
export function buildSessionRows(
  sessions: readonly SessionSummary[],
  statuses: Readonly<Record<string, string>>,
  permissions: readonly PendingItem[],
  questions: readonly PendingItem[],
): SessionRow[] {
  const pending = new Map<string, number>();
  for (const item of [...permissions, ...questions]) {
    pending.set(item.sessionID, (pending.get(item.sessionID) ?? 0) + 1);
  }
  return sessions
    .filter((session) => session.parentID === null)
    .map((session) => {
      const waiting = pending.get(session.id) ?? 0;
      const current = statuses[session.id];
      const status: SessionRow['status'] = waiting > 0 ? 'waiting' : current !== undefined && RUNNING_STATUSES.has(current) ? 'busy' : 'idle';
      return { id: session.id, title: session.title, time: { created: session.created, updated: session.updated }, status, pending: waiting };
    })
    .sort((a, b) => b.time.updated - a.time.updated);
}

/** Типы событий, которые мост передаёт телефонам; `*.delta` (поток токенов) не передаются — страницы перечитывают данные. */
const FORWARDED_PREFIXES = ['session.', 'message.', 'permission.', 'question.'] as const;

/** Событие `/event` с известным `type`. */
export interface KiloEvent {
  type: string;
  [key: string]: unknown;
}

/** Событие `/event` годно для передачи: известное семейство и не дельта. */
export function isForwardableEvent(event: unknown): event is KiloEvent {
  if (!isRecord(event)) return false;
  const type = event['type'];
  if (typeof type !== 'string') return false;
  return !type.endsWith('.delta') && FORWARDED_PREFIXES.some((prefix) => type.startsWith(prefix));
}

// ─── SSE-парсер ────────────────────────────────────────────────────────────────

export interface SseBlock {
  event: string | null;
  data: string;
}

/** Разбирает один блок SSE (строки между пустыми строками): `data:` склеиваются переводом строки, `:` — комментарий. */
export function parseSseBlock(lines: readonly string[]): SseBlock | null {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of lines) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return null;
  return { event, data: data.join('\n') };
}

/** Инкрементальный парсер потока SSE: кормите кусками текста, блоки приходят в `onBlock`. */
export function createSseParser(onBlock: (block: SseBlock) => void): { feed(text: string): void } {
  let buffer = '';
  let lines: string[] = [];
  return {
    feed(text) {
      buffer += text;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (line === '') {
          const block = parseSseBlock(lines);
          lines = [];
          if (block) onBlock(block);
        } else {
          lines.push(line);
        }
      }
    },
  };
}

// ─── HTTP ──────────────────────────────────────────────────────────────────────

export interface KiloClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Пауза переподключения SSE для тестов. */
  reconnectMinMs?: number;
}

export interface KiloClient {
  instance: Instance;
  /** `GET <path>` — `directory` добавляется сам. */
  get(pathname: string): Promise<Result<unknown>>;
  /** `POST <path>` с JSON-телом; `timeoutMs` — своя длительность ожидания (промпт ждёт ответа ассистента). */
  post(pathname: string, body?: unknown, options?: { timeoutMs?: number }): Promise<Result<unknown>>;
  /** Адрес потока событий — `/event?directory=…`. */
  eventsUrl(): string;
}

function errorFromBody(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const direct = parsed.message;
      if (typeof direct === 'string' && direct) return direct;
      const nested = parsed.error;
      if (typeof nested === 'string' && nested) return nested;
      if (isRecord(nested) && typeof nested.message === 'string') return nested.message;
      if (typeof parsed.error === 'string') return parsed.error;
    }
  } catch {
    // не JSON — берём текст
  }
  return text.slice(0, 200) || 'нет описания';
}

/** Клиент экземпляра: `fetch` на loopback с Basic-авторизацией, таймаут, результаты без исключений. */
export function createKiloClient(instance: Instance, options: KiloClientOptions = {}): KiloClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const headers = { Authorization: authorizationHeader(instance.password), 'Content-Type': 'application/json', Accept: 'application/json' };

  async function request(method: 'GET' | 'POST', pathname: string, body?: unknown, timeoutMsOverride?: number): Promise<Result<unknown>> {
    try {
      const res = await fetchImpl(`${baseUrl(instance)}${withDirectory(pathname, instance.directory)}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMsOverride ?? timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, error: { code: 'http', status: res.status, message: errorFromBody(text) } };
      if (text === '') return { ok: true, value: null };
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch {
        return { ok: false, error: { code: 'parse', message: 'ответ сервера — не JSON' } };
      }
    } catch (error) {
      const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return aborted
        ? { ok: false, error: { code: 'timeout', message: 'сервер не ответил вовремя' } }
        : { ok: false, error: { code: 'network', message: 'сервер недоступен' } };
    }
  }

  return {
    instance,
    get: (pathname) => request('GET', pathname),
    post: (pathname, body, options) => request('POST', pathname, body, options?.timeoutMs),
    eventsUrl: () => `${baseUrl(instance)}${withDirectory('/event', instance.directory)}`,
  };
}

// ─── Поток событий ─────────────────────────────────────────────────────────────

export interface SseHandler {
  /** Разобранный JSON блока `data:` (не-JSON пропускается). */
  onEvent(event: unknown): void;
  /** Счётчик успешных соединений: 1 — первое, больше — переподключение. */
  onConnect(count: number): void;
  /** Поток оборвался — перед паузой переподключения. */
  onDisconnect?(): void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Подписка на `/event` экземпляра с переподключением: экспоненциальная пауза от
 * `RECONNECT_MIN_MS` до `RECONNECT_MAX_MS`; соединение, прожившее `STABLE_CONNECTION_MS`, сбрасывает паузу.
 * Закрывается через `close()` или отменой `signal`.
 */
export function subscribeEvents(client: KiloClient, handler: SseHandler, signal: AbortSignal, options: KiloClientOptions = {}): { close(): void } {
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  const fetchImpl = options.fetchImpl ?? fetch;
  const minMs = options.reconnectMinMs ?? RECONNECT_MIN_MS;
  let attempts = 0;
  let connections = 0;

  void (async () => {
    while (!stop.aborted) {
      const openedAt = Date.now();
      try {
        const res = await fetchImpl(client.eventsUrl(), {
          headers: { Authorization: authorizationHeader(client.instance.password), Accept: 'text/event-stream' },
          signal: stop,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        connections += 1;
        handler.onConnect(connections);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = createSseParser((block) => {
          try {
            handler.onEvent(JSON.parse(block.data) as unknown);
          } catch {
            // не-JSON в data игнорируется
          }
        });
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }
      } catch {
        // обрыв соединения или остановка — ниже
      }
      if (stop.aborted) break;
      handler.onDisconnect?.();
      if (Date.now() - openedAt >= STABLE_CONNECTION_MS) attempts = 0;
      else attempts = Math.min(attempts + 1, 6);
      await sleep(Math.min(RECONNECT_MAX_MS, minMs * 2 ** attempts), stop);
    }
  })();

  return {
    close() {
      controller.abort();
    },
  };
}
