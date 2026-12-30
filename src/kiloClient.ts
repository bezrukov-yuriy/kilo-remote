/**
 * Client of the `kilo serve` server — the same API the extension webview uses.
 *
 * Response shapes were pinned by the probe (`src/probe.ts`) on Kilo Code 7.11.3:
 * `/session` — an array `{id, parentID?, title, time: {created, updated}, …}`;
 * `/session/status` — `{<sessionID>: {type: "busy" | "retry" | "idle"}}`;
 * `/permission` and `/question` — arrays of pending requests `{id, sessionID, …}`;
 * `/session/{id}/message` — an array `{info: {id, role, time, …}, parts: [...]}`;
 * `/event` — SSE, every `data:` record is JSON `{id, type, properties}` (no `event:`).
 *
 * Failure is a `{ ok: false, error }` result — no exceptions cross the module boundary.
 * The bridge does not parse conversation parts — it passes them through as is.
 */
import { authorizationHeader, baseUrl, withDirectory } from './discover.ts';
import type { Instance } from './discover.ts';

export type Result<T> = { ok: true; value: T } | { ok: false; error: KiloError };

/** Error talking to the Kilo server: timeout, network, HTTP status or non-JSON. */
export interface KiloError {
  code: 'timeout' | 'network' | 'http' | 'parse';
  /** HTTP status of the response, if there was one. */
  status?: number;
  message: string;
}

export const REQUEST_TIMEOUT_MS = 30_000;
/** Prompt: `POST /session/{id}/message` responds with the assistant message — that is, after the whole agent turn. */
export const PROMPT_TIMEOUT_MS = 30 * 60 * 1000;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
/** A connection that lived longer than this is stable — the reconnect pause starts over. */
export const STABLE_CONNECTION_MS = 5_000;

// ─── Response parsing ──────────────────────────────────────────────────────────

/** Session in the list — only the fields the bridge needs. */
export interface SessionSummary {
  id: string;
  parentID: string | null;
  title: string;
  created: number;
  updated: number;
}

/** Request awaiting a reply (permission or question) — only the address; the rest goes to clients as is. */
export interface PendingItem {
  id: string;
  sessionID: string;
}

/** Session row in a bridge response. */
export interface SessionRow {
  id: string;
  title: string;
  time: { created: number; updated: number };
  /** `waiting` — there are unanswered requests; `busy` — an agent turn is running; otherwise `idle`. */
  status: 'busy' | 'waiting' | 'idle';
  /** Number of pending permissions and questions. */
  pending: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `/session` → `SessionSummary[]`; items without `id` are skipped. */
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

/** `/permission` or `/question` → items with `id` and `sessionID`; others are skipped. */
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

/** Session rows: only root sessions (no `parentID`), `waiting` beats `busy`, sorted by update time (freshest first). */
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

/** Event types the bridge forwards to clients; `*.delta` (token stream) are not forwarded — pages re-read the data. */
const FORWARDED_PREFIXES = ['session.', 'message.', 'permission.', 'question.'] as const;

/** A `/event` event with a known `type`. */
export interface KiloEvent {
  type: string;
  [key: string]: unknown;
}

/** A `/event` event fit for forwarding: known family and not a delta. */
export function isForwardableEvent(event: unknown): event is KiloEvent {
  if (!isRecord(event)) return false;
  const type = event['type'];
  if (typeof type !== 'string') return false;
  return !type.endsWith('.delta') && FORWARDED_PREFIXES.some((prefix) => type.startsWith(prefix));
}

// ─── SSE parser ────────────────────────────────────────────────────────────────

export interface SseBlock {
  event: string | null;
  data: string;
}

/** Parses one SSE block (the lines between blank lines): `data:` fields are joined with newlines, `:` is a comment. */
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

/** Incremental SSE stream parser: feed it text chunks, blocks arrive in `onBlock`. */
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
  /** SSE reconnect pause, for tests. */
  reconnectMinMs?: number;
}

export interface KiloClient {
  instance: Instance;
  /** `GET <path>` — `directory` is added automatically. */
  get(pathname: string): Promise<Result<unknown>>;
  /** `POST <path>` with a JSON body; `timeoutMs` — its own wait duration (a prompt waits for the assistant reply). */
  post(pathname: string, body?: unknown, options?: { timeoutMs?: number }): Promise<Result<unknown>>;
  /** Event stream URL — `/event?directory=…`. */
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
    // not JSON — fall back to the raw text
  }
  return text.slice(0, 200) || 'no description';
}

/** Instance client: `fetch` on loopback with Basic auth, timeouts, exception-free results. */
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
        return { ok: false, error: { code: 'parse', message: 'server response is not JSON' } };
      }
    } catch (error) {
      const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return aborted
        ? { ok: false, error: { code: 'timeout', message: 'server did not respond in time' } }
        : { ok: false, error: { code: 'network', message: 'server unreachable' } };
    }
  }

  return {
    instance,
    get: (pathname) => request('GET', pathname),
    post: (pathname, body, options) => request('POST', pathname, body, options?.timeoutMs),
    eventsUrl: () => `${baseUrl(instance)}${withDirectory('/event', instance.directory)}`,
  };
}

// ─── Event stream ──────────────────────────────────────────────────────────────

export interface SseHandler {
  /** Parsed JSON of a `data:` block (non-JSON is skipped). */
  onEvent(event: unknown): void;
  /** Successful connection counter: 1 — the first, higher — a reconnect. */
  onConnect(count: number): void;
  /** The stream dropped — before the reconnect pause. */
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
 * Subscription to an instance's `/event` stream with reconnection: exponential pause from
 * `RECONNECT_MIN_MS` up to `RECONNECT_MAX_MS`; a connection that lived `STABLE_CONNECTION_MS` resets the pause.
 * Closed via `close()` or by aborting `signal`.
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
            // non-JSON in data is ignored
          }
        });
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }
      } catch {
        // connection dropped or shutdown — handled below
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
