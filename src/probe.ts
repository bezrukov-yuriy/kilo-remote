/**
 * Read-only probe of a live `kilo serve` server — step 1 before changing `kiloClient.ts`.
 *
 * Finds instances (`scanInstances`), makes only GET requests and prints the SHAPES of responses:
 * keys, types, lengths; conversation text (text, title, input, output…) and the password are not printed.
 * `/event` is listened to for N seconds and event types are printed. Creates and sends nothing.
 *
 *   npm run probe            — all instances, 10 seconds of events (to the console)
 *   npm run probe -- 3       — listen to events for 3 seconds
 * In the VS Code extension the same is done by the "Kilo Remote: Probe the live Kilo server" command — the output
 * goes to an OutputChannel via `probeAll(seconds, log)`.
 */
import { fileURLToPath } from 'node:url';
import { authorizationHeader, baseUrl, checkAlive, scanInstances, withDirectory } from './discover.ts';
import type { Instance } from './discover.ts';

const TIMEOUT_MS = 10_000;
/** Keys whose string values are conversation text or derived from it: printed only as lengths. */
const REDACTED = /^(text|title|output|input|content|command|prompt|data|diff|before|after|code|markdown|question|message|instructions|summary)$/i;

/** Where the probe writes: the console (CLI) or an OutputChannel (extension). */
let out: (line: string) => void = console.log;

function shape(value: unknown, key = '', depth = 0): unknown {
  if (depth > 7) return '…';
  if (typeof value === 'string') {
    if (REDACTED.test(key)) return `"str:${value.length}"`;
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
    return { status: res.status, body: `not JSON: ${text.slice(0, 200)}` };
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
    out(`\n== GET /session/${id.slice(0, 8)}…/message — ${status}, messages: ${body.length}`);
    out(`   part types: ${[...partTypes].join(', ')}`);
    out(`   tools: ${[...toolNames].join(', ')}`);
    const first = body[0];
    const second = body[1];
    out(JSON.stringify(shape({ first, second, last: body.at(-1) }), null, 2));
    return;
  }
  out('\n== /session/{id}/message — no session with messages found');
}

async function probeEvents(instance: Instance, seconds: number): Promise<void> {
  out(`\n== GET /event (listening for ${seconds} s)`);
  const res = await fetch(`${baseUrl(instance)}${withDirectory('/event', instance.directory)}`, {
    headers: { Authorization: authorizationHeader(instance.password), Accept: 'text/event-stream' },
    signal: AbortSignal.timeout((seconds + 5) * 1000),
  });
  out(`   status ${res.status}, content-type: ${res.headers.get('content-type')}`);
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
        out(`   comment: ${line.slice(0, 40)}`);
      } else if (line.startsWith('event:')) {
        out(`   event: ${line.slice(6).trim()}`);
      } else if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        try {
          const parsed = JSON.parse(data) as { type?: unknown };
          const type = typeof parsed.type === 'string' ? parsed.type : '(no type)';
          if (!seen.has(type)) {
            seen.add(type);
            out(`   data type=${type}`);
            out(JSON.stringify(shape(parsed), null, 2).split('\n').map((l) => `     ${l}`).join('\n'));
          } else {
            out(`   data type=${type} (repeat)`);
          }
        } catch {
          out(`   data not JSON: ${data.slice(0, 80)}`);
        }
      } else if (line.trim()) {
        out(`   line: ${line.slice(0, 80)}`);
      }
    }
  }
  await reader.cancel().catch(() => undefined);
  out(`   lines received: ${count}`);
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

/** Probes every found instance; output goes line by line into `log`. Changes nothing on the servers. */
export async function probeAll(seconds: number, log: (line: string) => void = console.log): Promise<void> {
  out = log;
  const instances = await scanInstances();
  out(`Kilo Remote — probe. Instances: ${instances.length}`);
  for (const instance of instances) {
    out(`\n# pid ${instance.pid}, port ${instance.port}, directory ${instance.directory}, alive=${await checkAlive(instance)}`);
    await probeInstance(instance, seconds);
  }
}

async function main(): Promise<void> {
  const seconds = Number(process.argv[2]) || 10;
  await probeAll(seconds);
}

// CLI — only when the file is run directly; in the extension bundle `argv[1]` is not this file
if (process.argv[1] === fileURLToPath(import.meta.url)) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
