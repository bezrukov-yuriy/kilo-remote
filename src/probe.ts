/**
 * Read-only зонд живого сервера `kilo serve` — шаг 1 перед правкой `kiloClient.ts`.
 *
 * Находит экземпляры (`scanInstances`), делает только GET и печатает ФОРМЫ ответов:
 * ключи, типы, длины; текст переписки (text, title, input, output…) и пароль не печатаются.
 * `/event` слушает N секунд и печатает типы событий. Ничего не создаёт и не отправляет.
 *
 *   npm run probe            — все экземпляры, 10 секунд событий (в консоль)
 *   npm run probe -- 3       — слушать события 3 секунды
 * В расширении VS Code то же делает команда «Kilo Remote: Зонд живого сервера Kilo» — вывод
 * в OutputChannel через `probeAll(seconds, log)`.
 */
import { fileURLToPath } from 'node:url';
import { authorizationHeader, baseUrl, checkAlive, scanInstances, withDirectory } from './discover.ts';
import type { Instance } from './discover.ts';

const TIMEOUT_MS = 10_000;
/** Ключи, чьи строковые значения — переписка или её производные: печатаются только длиной. */
const REDACTED = /^(text|title|output|input|content|command|prompt|data|diff|before|after|code|markdown|question|message|instructions|summary)$/i;

/** Куда пишет зонд: консоль (CLI) или OutputChannel (расширение). */
let out: (line: string) => void = console.log;

function shape(value: unknown, key = '', depth = 0): unknown {
  if (depth > 7) return '…';
  if (typeof value === 'string') {
    if (REDACTED.test(key)) return `«str:${value.length}»`;
    return value.length > 60 ? `${value.slice(0, 57)}…` : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return { length: value.length, items: value.slice(0, 6).map((item) => shape(item, key, depth + 1)) };
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = shape(v, k, depth + 1);
    return out;
  }
  return value;
}

function print(title: string, body: unknown): void {
  out(`\n== ${title}`);
  out(JSON.stringify(shape(body), null, 2));
}

async function getJson(instance: Instance, pathname: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl(instance)}${pathname}`, {
    headers: { Authorization: authorizationHeader(instance.password) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: res.status, body: `не JSON: ${text.slice(0, 200)}` };
  }
}

function sessionIds(body: unknown): string[] {
  if (!Array.isArray(body)) return [];
  return body
    .map((item) => (item && typeof item === 'object' && 'id' in item ? String(item.id) : ''))
    .filter(Boolean);
}

async function probeMessages(instance: Instance, ids: string[]): Promise<void> {
  for (const id of ids.slice(0, 4)) {
    const { status, body } = await getJson(instance, withDirectory(`/session/${id}/message`, instance.directory));
    if (status !== 200 || !Array.isArray(body) || body.length === 0) continue;
    const partTypes = new Set<string>();
    const toolNames = new Set<string>();
    for (const message of body) {
      if (!message || typeof message !== 'object' || !('parts' in message)) continue;
      for (const part of message.parts as unknown[]) {
        if (part && typeof part === 'object' && 'type' in part) {
          partTypes.add(String(part.type));
          if ('tool' in part) toolNames.add(String(part.tool));
        }
      }
    }
    out(`\n== GET /session/${id.slice(0, 8)}…/message — ${status}, сообщений: ${body.length}`);
    out(`   типы частей: ${[...partTypes].join(', ')}`);
    out(`   инструменты: ${[...toolNames].join(', ')}`);
    const first = body[0];
    const second = body[1];
    out(JSON.stringify(shape({ first, second, last: body.at(-1) }), null, 2));
    return;
  }
  out('\n== /session/{id}/message — с сообщениями не найдено');
}

async function probeEvents(instance: Instance, seconds: number): Promise<void> {
  out(`\n== GET /event (слушаем ${seconds} с)`);
  const res = await fetch(`${baseUrl(instance)}${withDirectory('/event', instance.directory)}`, {
    headers: { Authorization: authorizationHeader(instance.password), Accept: 'text/event-stream' },
    signal: AbortSignal.timeout((seconds + 5) * 1000),
  });
  out(`   статус ${res.status}, content-type: ${res.headers.get('content-type')}`);
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let count = 0;
  const deadline = Date.now() + seconds * 1000;
  const seen = new Set<string>();
  while (Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) => setTimeout(() => resolve({ value: undefined, done: true }), Math.max(0, deadline - Date.now()))),
    ]);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      count += 1;
      if (line.startsWith(':')) {
        out(`   комментарий: ${line.slice(0, 40)}`);
      } else if (line.startsWith('event:')) {
        out(`   event: ${line.slice(6).trim()}`);
      } else if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        try {
          const parsed = JSON.parse(data) as { type?: unknown };
          const type = typeof parsed.type === 'string' ? parsed.type : '(без type)';
          if (!seen.has(type)) {
            seen.add(type);
            out(`   data type=${type}`);
            out(JSON.stringify(shape(parsed), null, 2).split('\n').map((l) => `     ${l}`).join('\n'));
          } else {
            out(`   data type=${type} (повтор)`);
          }
        } catch {
          out(`   data не JSON: ${data.slice(0, 80)}`);
        }
      } else if (line.trim()) {
        out(`   строка: ${line.slice(0, 80)}`);
      }
    }
  }
  await reader.cancel().catch(() => undefined);
  out(`   строк получено: ${count}`);
}

async function probeInstance(instance: Instance, seconds: number): Promise<void> {
  const dir = instance.directory;
  const sessions = await getJson(instance, withDirectory('/session', dir));
  print(`GET /session — ${sessions.status}`, Array.isArray(sessions.body) ? { count: sessions.body.length, first: sessions.body.slice(0, 3) } : sessions.body);
  const ids = sessionIds(sessions.body);

  const status = await getJson(instance, withDirectory('/session/status', dir));
  print(`GET /session/status — ${status.status}`, status.body);

  await probeMessages(instance, ids);

  const permission = await getJson(instance, withDirectory('/permission', dir));
  print(`GET /permission — ${permission.status}`, permission.body);
  const question = await getJson(instance, withDirectory('/question', dir));
  print(`GET /question — ${question.status}`, question.body);

  const agents = await getJson(instance, withDirectory('/agent', dir));
  print(`GET /agent — ${agents.status}`, Array.isArray(agents.body) ? { count: agents.body.length, first: agents.body.slice(0, 3) } : agents.body);

  await probeEvents(instance, seconds);
}

/** Зонд всех найденных экземпляров; вывод — построчно в `log`. Ничего не меняет на серверах. */
export async function probeAll(seconds: number, log: (line: string) => void = console.log): Promise<void> {
  out = log;
  const instances = await scanInstances();
  out(`Kilo Remote — зонд. Экземпляров: ${instances.length}`);
  for (const instance of instances) {
    out(`\n# pid ${instance.pid}, порт ${instance.port}, каталог ${instance.directory}, alive=${await checkAlive(instance)}`);
    await probeInstance(instance, seconds);
  }
}

async function main(): Promise<void> {
  const seconds = Number(process.argv[2]) || 10;
  await probeAll(seconds);
}

// CLI — только при прямом запуске файла; в бандле расширения `argv[1]` — не этот файл
if (process.argv[1] === fileURLToPath(import.meta.url)) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
