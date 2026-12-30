/**
 * Bridge HTTP server (`node:http` only).
 *
 * Static files (`/`, `app.js`, `style.css`, the fonts, the manifest, the service worker, the icons) — without auth: the page asks for the PIN itself.
 * Everything else is `/api/*`: a cookie with a session token (except `POST /api/pin`); POST accepts only
 * `Content-Type: application/json`, and if `Origin` is present it must match `Host` (otherwise 403).
 * The instance directory (`dir`) is accepted only from the discovered ones — otherwise 404.
 * The Kilo password never leaves the bridge: the client receives only API data.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isPinShaped, parseCookies, sessionCookie, SESSION_COOKIE, SESSION_TTL_MS, verifyPin } from './auth.ts';
import type { RateLimiter, SessionStore } from './auth.ts';
import { buildSessionRows, createKiloClient, parsePending, parseSessions, parseStatuses, PROMPT_TIMEOUT_MS } from './kiloClient.ts';
import type { KiloClient, KiloError } from './kiloClient.ts';
import type { Instance, Registry } from './discover.ts';
import type { EventHub, EventListener } from './events.ts';

export const PING_INTERVAL_MS = 15_000;
/** How long the bridge waits for Kilo's reply to a prompt before responding `202 { pending: true }`. */
export const PROMPT_WAIT_MS = 20_000;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_PROMPT_CHARS = 100_000;
export const MAX_TITLE_CHARS = 200;
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
export const PERMISSION_REPLIES = ['once', 'always', 'reject'] as const;
export type PermissionReply = (typeof PERMISSION_REPLIES)[number];

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** Routes served by a single method only: a wrong method gets 405. */
const POST_ONLY: ReadonlySet<string> = new Set(['/api/pin', '/api/prompt', '/api/abort', '/api/permission', '/api/question', '/api/question-reject']);
const GET_ONLY: ReadonlySet<string> = new Set(['/api/instances', '/api/events']);
const GET_WITH_DIR: ReadonlySet<string> = new Set(['/api/pending', '/api/sessions', '/api/messages']);

export interface ServerOptions {
  registry: Registry;
  hub: EventHub;
  pin: string;
  sessions: SessionStore;
  limiter: RateLimiter;
  publicDir: string;
  /** Client of an instance; in tests — with a fake fetch. */
  getClient?: (instance: Instance) => KiloClient;
  /** How long to wait for a prompt reply (tests). */
  promptWaitMs?: number;
  /** Request handling error (by default — `console.error`; in the extension — OutputChannel). */
  onError?: (message: string, error: unknown) => void;
}

export interface BridgeServer {
  server: Server;
  listen(port: number, host: string): Promise<void>;
  close(): Promise<void>;
}

type Json = Record<string, unknown>;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, message?: string, headers: Record<string, string> = {}): void {
  json(res, status, message === undefined ? { error: code } : { error: code, message }, headers);
}

function kiloFailure(res: ServerResponse, error: KiloError): void {
  if (error.code === 'http') fail(res, 502, 'kilo_error', `Kilo: ${error.status ?? ''} ${error.message}`.trim());
  else fail(res, 502, 'kilo_unavailable', 'Kilo API is unavailable or has changed');
}

async function readJson(req: IncomingMessage): Promise<{ ok: true; value: Json } | { ok: false; status: number; code: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, code: 'payload_too_large' };
    chunks.push(buffer);
  }
  if (chunks.length === 0) return { ok: false, status: 400, code: 'invalid_json' };
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, status: 400, code: 'invalid_json' };
    return { ok: true, value: parsed as Json };
  } catch {
    return { ok: false, status: 400, code: 'invalid_json' };
  }
}

function remoteAddress(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** Directory from the POST body — required and must be a discovered instance. */
async function resolveFromJson(
  options: ServerOptions,
  body: Json,
  res: ServerResponse,
): Promise<{ instance: Instance; client: KiloClient } | null> {
  const dir = body['dir'];
  if (typeof dir !== 'string' || !dir) {
    fail(res, 400, 'missing_dir', 'Instance directory is not specified');
    return null;
  }
  return resolveDirectory(options, dir, res);
}

async function resolveDirectory(
  options: ServerOptions,
  dir: string,
  res: ServerResponse,
): Promise<{ instance: Instance; client: KiloClient } | null> {
  const instance = await options.registry.byDirectory(dir);
  if (!instance) {
    fail(res, 404, 'unknown_directory', 'Kilo instance not found');
    return null;
  }
  return { instance, client: (options.getClient ?? createKiloClient)(instance) };
}

function sessionId(value: unknown): string | null {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : null;
}

function requestId(value: unknown): string | null {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : null;
}

/** Kilo question `answers`: one to twenty non-empty arrays of strings (one per question). */
function isAnswerArrays(value: unknown): value is string[][] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return false;
  return value.every(
    (inner) => Array.isArray(inner) && inner.length > 0 && inner.length <= 20 && inner.every((item) => typeof item === 'string' && item.length <= 2000),
  );
}

async function serveStatic(options: ServerOptions, pathname: string, res: ServerResponse): Promise<void> {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const type = CONTENT_TYPES[path.extname(relative)];
  if (!type || relative.slice(1).includes('/') || relative.includes('..')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  try {
    const body = await readFile(path.join(options.publicDir, relative));
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

function handlePin(options: ServerOptions, req: IncomingMessage, res: ServerResponse, body: Json): void {
  const ip = remoteAddress(req);
  const limit = options.limiter.check(ip);
  if (!limit.allowed) {
    fail(res, 429, 'too_many_attempts', 'Too many attempts, try again later', { 'Retry-After': String(limit.retryAfterSec) });
    return;
  }
  const pin = body['pin'];
  if (!isPinShaped(pin) || !verifyPin(options.pin, pin)) {
    options.limiter.fail(ip);
    fail(res, 401, 'invalid_pin', 'Invalid PIN');
    return;
  }
  options.limiter.reset(ip);
  const token = options.sessions.issue();
  json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)) });
}

function handleEvents(options: ServerOptions, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const listener: EventListener = (event) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const unsubscribe = options.hub.addClient(listener);
  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, PING_INTERVAL_MS);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
}

async function handleApi(options: ServerOptions, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const pathname = url.pathname;
  const method = req.method ?? 'GET';
  const isPost = method === 'POST';

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  if (!isPost && method !== 'GET') {
    fail(res, 405, 'method_not_allowed');
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let host: string | null = null;
    try {
      host = new URL(origin).host;
    } catch {
      host = null;
    }
    if (host === null || host !== req.headers.host) {
      fail(res, 403, 'origin_mismatch', 'Request from a foreign origin rejected');
      return;
    }
  }
  if (isPost) {
    const type = req.headers['content-type'] ?? '';
    if (!type.toLowerCase().startsWith('application/json')) {
      fail(res, 415, 'unsupported_media_type', 'application/json expected');
      return;
    }
  }

  if (isPost && pathname === '/api/pin') {
    const body = await readJson(req);
    if (!body.ok) {
      fail(res, body.status, body.code);
      return;
    }
    handlePin(options, req, res, body.value);
    return;
  }

  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token || !options.sessions.validate(token)) {
    fail(res, 401, 'unauthorized', 'PIN required');
    return;
  }
  if (isPost && GET_ONLY.has(pathname)) {
    fail(res, 405, 'method_not_allowed');
    return;
  }

  if (!isPost && pathname === '/api/instances') {
    json(res, 200, await options.registry.list());
    return;
  }
  if (!isPost && pathname === '/api/events') {
    handleEvents(options, req, res);
    return;
  }

  if (isPost) {
    const body = await readJson(req);
    if (!body.ok) {
      fail(res, body.status, body.code);
      return;
    }
    const target = await resolveFromJson(options, body.value, res);
    if (!target) return;
    const { client } = target;

    if (pathname === '/api/sessions') {
      const title = body.value['title'];
      const payload = typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, MAX_TITLE_CHARS) } : {};
      const result = await client.post('/session', payload);
      if (!result.ok) kiloFailure(res, result.error);
      else json(res, 200, result.value);
      return;
    }
    if (pathname === '/api/permission') {
      const reqId = requestId(body.value['requestId']);
      const reply = body.value['reply'];
      if (reqId === null || !(PERMISSION_REPLIES as readonly unknown[]).includes(reply)) {
        fail(res, 400, 'invalid_request', 'requestId and reply (once | always | reject) are required');
        return;
      }
      // The shape matches the extension itself: all three replies go to /reply, `interactive` — a human answered.
      const message = body.value['message'];
      const payload = typeof message === 'string' && message.trim() ? { reply, interactive: true, message: message.trim().slice(0, MAX_PROMPT_CHARS) } : { reply, interactive: true };
      const result = await client.post(`/permission/${reqId}/reply`, payload);
      if (!result.ok) kiloFailure(res, result.error);
      else json(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/question' || pathname === '/api/question-reject') {
      const reqId = requestId(body.value['requestId']);
      if (reqId === null) {
        fail(res, 400, 'invalid_request', 'requestId is required');
        return;
      }
      let result;
      if (pathname === '/api/question') {
        // answers — one array of strings per question (selected options or the answer text)
        const answers = body.value['answers'];
        if (!isAnswerArrays(answers)) {
          fail(res, 400, 'invalid_request', 'answers must be an array of non-empty string arrays, one per question');
          return;
        }
        result = await client.post(`/question/${reqId}/reply`, { answers });
      } else {
        result = await client.post(`/question/${reqId}/reject`);
      }
      if (!result.ok) kiloFailure(res, result.error);
      else json(res, 200, { ok: true });
      return;
    }
    const id = sessionId(body.value['id']);
    if (id === null) {
      fail(res, 400, 'invalid_session', 'Invalid session identifier');
      return;
    }
    if (pathname === '/api/prompt') {
      const text = body.value['text'];
      if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) {
        fail(res, 400, 'invalid_text', 'Prompt is empty or too long');
        return;
      }
      // Kilo replies with the assistant message — after the whole agent turn, which can run for minutes.
      // The wait is short: a quick error is passed through as is, a long turn keeps running in the background (202),
      // and the page watches it over SSE.
      const upstream = client.post(`/session/${id}/message`, { parts: [{ type: 'text', text }] }, { timeoutMs: PROMPT_TIMEOUT_MS });
      void upstream.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.promptWaitMs ?? PROMPT_WAIT_MS);
      });
      const result = await Promise.race([upstream, expired]);
      clearTimeout(timer);
      if (result === null) {
        json(res, 202, { pending: true });
        return;
      }
      if (!result.ok) kiloFailure(res, result.error);
      else json(res, 200, result.value);
      return;
    }
    if (pathname === '/api/abort') {
      const result = await client.post(`/session/${id}/abort`);
      if (!result.ok) kiloFailure(res, result.error);
      else json(res, 200, { ok: true });
      return;
    }
    fail(res, GET_ONLY.has(pathname) ? 405 : 404, GET_ONLY.has(pathname) ? 'method_not_allowed' : 'not_found');
    return;
  }

  // GET routes with the directory in the query
  if (!GET_WITH_DIR.has(pathname)) {
    fail(res, POST_ONLY.has(pathname) ? 405 : 404, POST_ONLY.has(pathname) ? 'method_not_allowed' : 'not_found');
    return;
  }
  const dir = url.searchParams.get('dir');
  if (!dir) {
    fail(res, 400, 'missing_dir', 'Instance directory is not specified');
    return;
  }
  const target = await resolveDirectory(options, dir, res);
  if (!target) return;
  const { client } = target;
  if (pathname === '/api/pending') {
    const [permissions, questions] = await Promise.all([client.get('/permission'), client.get('/question')]);
    if (!permissions.ok) {
      kiloFailure(res, permissions.error);
      return;
    }
    if (!questions.ok) {
      kiloFailure(res, questions.error);
      return;
    }
    json(res, 200, { permissions: permissions.value ?? [], questions: questions.value ?? [] });
    return;
  }
  if (pathname === '/api/sessions') {
    const [sessions, statuses, permissions, questions] = await Promise.all([
      client.get('/session'),
      client.get('/session/status'),
      client.get('/permission'),
      client.get('/question'),
    ]);
    if (!sessions.ok) {
      kiloFailure(res, sessions.error);
      return;
    }
    if (!statuses.ok) {
      kiloFailure(res, statuses.error);
      return;
    }
    if (!permissions.ok) {
      kiloFailure(res, permissions.error);
      return;
    }
    if (!questions.ok) {
      kiloFailure(res, questions.error);
      return;
    }
    json(
      res,
      200,
      buildSessionRows(
        parseSessions(sessions.value),
        parseStatuses(statuses.value),
        parsePending(permissions.value),
        parsePending(questions.value),
      ),
    );
    return;
  }
  const id = sessionId(url.searchParams.get('id'));
  if (id === null) {
    fail(res, 400, 'invalid_session', 'Invalid session identifier');
    return;
  }
  const result = await client.get(`/session/${id}/message`);
  if (!result.ok) kiloFailure(res, result.error);
  else json(res, 200, result.value);
}

/** The bridge server. `listen` rejects with an error (e.g. the port is in use). */
export function createBridgeServer(options: ServerOptions): BridgeServer {
  const server = createServer((req, res) => {
    void (async () => {
      const raw = req.url ?? '/';
      let url: URL;
      let pathname: string;
      try {
        url = new URL(raw, 'http://kilo-remote');
        pathname = decodeURIComponent(url.pathname);
      } catch {
        fail(res, 400, 'bad_request');
        return;
      }
      if (!pathname.startsWith('/api/')) {
        await serveStatic(options, pathname, res);
        return;
      }
      try {
        await handleApi(options, req, res, url);
      } catch (error) {
        (options.onError ?? console.error)(`Error handling ${req.method} ${pathname}:`, error);
        if (!res.headersSent) fail(res, 500, 'internal_error', 'Internal bridge error');
        else res.end();
      }
    })();
  });

  return {
    server,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
