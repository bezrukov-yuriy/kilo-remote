/**
 * Фейковый сервер `kilo serve` для тестов: настоящие HTTP и SSE на loopback, произвольные ответы.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { authorizationHeader } from '../src/discover.ts';

export interface RecordedRequest {
  method: string;
  url: string;
  body: unknown;
  authorized: boolean;
}

export interface RouteResponse {
  status?: number;
  body?: unknown;
  text?: string;
}

type Handler = (request: RecordedRequest, res: ServerResponse) => RouteResponse | void | Promise<RouteResponse | void>;

export interface FakeKilo {
  port: number;
  password: string;
  /** Запросы в порядке поступления. */
  requests: RecordedRequest[];
  /** Ответ маршрута: путь без query; по умолчанию — 200 `{}`. */
  routes: Map<string, Handler>;
  /** Отправить событие всем подписчикам `/event`. */
  emit(event: unknown): void;
  /** Разорвать все SSE-соединения (как перезапуск сервера). */
  dropEvents(): void;
  close(): Promise<void>;
}

const SESSIONS = [
  { id: 'ses_root1', title: 'Первая', time: { created: 1000, updated: 3000 } },
  { id: 'ses_child', parentID: 'ses_root1', title: 'Дочерняя', time: { created: 2000, updated: 4000 } },
  { id: 'ses_root2', title: 'Вторая', time: { created: 1500, updated: 2500 } },
];

/** Ответы, повторяющие формы живого сервера (зонд, Kilo Code 7.11.3). */
export function defaultRoutes(): Map<string, Handler> {
  return new Map<string, Handler>([
    ['/global/health', () => ({ body: { healthy: true } })],
    ['/session', () => ({ body: SESSIONS })],
    ['/session/status', () => ({ body: { ses_root1: { type: 'busy' }, ses_child: { type: 'retry' } } })],
    ['/permission', () => ({ body: [] })],
    ['/question', () => ({ body: [] })],
    [
      '/session/ses_root1/message',
      () => ({
        body: [
          { info: { id: 'msg_1', role: 'user', time: { created: 1 } }, parts: [{ id: 'prt_1', type: 'text', text: 'Привет' }] },
          { info: { id: 'msg_2', role: 'assistant', time: { created: 2, completed: 3 } }, parts: [{ id: 'prt_2', type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'npm test' }, output: 'ok' } }] },
        ],
      }),
    ],
    ['/session/ses_root1/abort', () => ({ status: 204 })],
  ]);
}

export async function startFakeKilo(): Promise<FakeKilo> {
  const password = randomBytes(8).toString('hex');
  const expected = authorizationHeader(password);
  const requests: RecordedRequest[] = [];
  const routes = defaultRoutes();
  const subscribers = new Set<ServerResponse>();

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://kilo');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      try {
        body = text ? JSON.parse(text) as unknown : undefined;
      } catch {
        body = text;
      }
      const pathname = url.pathname;
      const recorded: RecordedRequest = { method: req.method ?? 'GET', url: req.url ?? '', body, authorized: req.headers.authorization === expected };
      requests.push(recorded);
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (pathname === '/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        subscribers.add(res);
        req.on('close', () => subscribers.delete(res));
        return;
      }
      const handler = routes.get(pathname);
      if (!handler) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      const result = (await handler(recorded, res)) ?? {};
      if (res.writableEnded) return;
      const status = result.status ?? 200;
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(status, { 'Content-Type': result.text === undefined ? 'application/json' : 'text/plain' });
      res.end(result.text ?? JSON.stringify(result.body ?? {}));
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('нет порта');
  const port = address.port;

  return {
    port,
    password,
    requests,
    routes,
    emit(event) {
      for (const res of subscribers) res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
    },
    dropEvents() {
      for (const res of subscribers) res.end();
      subscribers.clear();
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export type { IncomingMessage };
