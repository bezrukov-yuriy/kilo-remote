/**
 * Запуск моста целиком — общий для CLI (`main.ts`) и расширения VS Code (`extension.ts`):
 * хранилище сессий, PIN, реестр экземпляров, подписки на события, HTTP-сервер.
 *
 * Ошибка запуска (порт занят, недоступный адрес) — результат `{ ok: false, error }` с кодом
 * syscall (`EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`, …) или `listen`, если кода нет; таймеры и
 * подписки при этом освобождаются. Обработчики `process.on` здесь не регистрируются —
 * это забота CLI: расширение работает внутри процесса VS Code.
 */
import path from 'node:path';
import { createRateLimiter, createSessionStore, generatePin } from './auth.ts';
import type { SessionStore } from './auth.ts';
import { SESSIONS_FILE, stateDir } from './config.ts';
import { createRegistry } from './discover.ts';
import type { Instance, PublicInstance, RegistryOptions } from './discover.ts';
import { createEventHub } from './events.ts';
import { createKiloClient } from './kiloClient.ts';
import { createBridgeServer } from './server.ts';
import type { BridgeServer } from './server.ts';

export interface BridgeOptions {
  /** Порт; `0` — любой свободный (фактический — в `BridgeHandle.port`). */
  port: number;
  host: string;
  /** Каталог статики мобильной страницы (`public/`). */
  publicDir: string;
  /** Файл сессий телефонов; по умолчанию `<stateDir>/sessions.json`. */
  sessionsFile?: string;
  /** Параметры реестра экземпляров (в тестах — фикстуры `/proc`, без фонового сканирования). */
  registry?: RegistryOptions;
  /** Ошибка обработки запроса к мосту (по умолчанию — `console.error`). */
  onError?: (message: string, error: unknown) => void;
  /** Предупреждение хранилища сессий (по умолчанию — `console.error`). */
  warn?: (message: string) => void;
  /** Сменён набор экземпляров `kilo serve` (pid, порт или каталог). */
  onInstances?: (instances: readonly Instance[]) => void;
}

export interface BridgeError {
  /** Код ошибки `listen` (`EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`, …) или `listen`, если кода нет. */
  code: string;
  message: string;
}

export type StartResult = { ok: true; bridge: BridgeHandle } | { ok: false; error: BridgeError };

/** Запущенный мост: параметры этого запуска, экземпляры, остановка. */
export interface BridgeHandle {
  /** PIN этого запуска — новый при каждом запуске. */
  readonly pin: string;
  /** Фактический порт (при `port: 0` — назначенный системой). */
  readonly port: number;
  readonly host: string;
  /** Экземпляры последнего сканирования `/proc`. */
  instances(): readonly Instance[];
  /** Экземпляры для показа (`{directory, alive}`): пересканирует и проверяет здоровье каждого. */
  listInstances(): Promise<PublicInstance[]>;
  /** Удалить все сессионные токены телефонов (как `--reset`); завершается после записи файла. */
  resetSessions(): Promise<void>;
  /** Остановить сервер и освободить таймеры; повторный вызов — без действия. */
  stop(): Promise<void>;
}

/** Файл сессий по умолчанию — `~/.config/kilo-remote/sessions.json`. */
export function defaultSessionsFile(): string {
  return path.join(stateDir(), SESSIONS_FILE);
}

/** Экземпляры одной строкой: имя каталога и порт; пусто — подсказка открыть окно с Kilo Code. */
export function describeInstances(instances: readonly Instance[]): string {
  if (instances.length === 0) return 'не найдены — откройте окно VS Code с расширением Kilo Code';
  return instances.map((instance) => `${path.basename(instance.directory) || instance.directory} (127.0.0.1:${instance.port})`).join('  ');
}

function listenError(error: unknown, host: string, port: number): BridgeError {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'listen';
  const message = `Не удалось запустить сервер на ${host}:${port}: ${error instanceof Error ? error.message : String(error)}`;
  return { code, message };
}

/** Запускает мост: хранилище сессий → PIN → реестр → подписки → сервер → первое сканирование. */
export async function startBridge(options: BridgeOptions): Promise<StartResult> {
  const sessionsFile = options.sessionsFile ?? defaultSessionsFile();
  const store = await createSessionStore(sessionsFile, { warn: options.warn });
  store.prune();
  const pin = generatePin();

  const registry = createRegistry(options.registry);
  const hub = createEventHub(createKiloClient, { onDisconnect: () => void registry.refresh() });
  registry.onChange((instances) => {
    hub.reconcile(instances);
    options.onInstances?.(instances);
  });

  const server = createBridgeServer({
    registry,
    hub,
    pin,
    sessions: store,
    limiter: createRateLimiter(),
    publicDir: options.publicDir,
    onError: options.onError,
  });

  try {
    await server.listen(options.port, options.host);
  } catch (error) {
    registry.close();
    hub.close();
    return { ok: false, error: listenError(error, options.host, options.port) };
  }

  const address = server.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : options.port;
  const instances = await registry.refresh();
  hub.reconcile(instances);

  let stopped = false;
  const bridge: BridgeHandle = {
    pin,
    port,
    host: options.host,
    instances: () => registry.current(),
    listInstances: () => registry.list(),
    async resetSessions() {
      store.reset();
      await store.flushed();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await server.close();
      hub.close();
      registry.close();
    },
  };
  return { ok: true, bridge };
}

/** Удалить все сессионные токены телефонов без запуска сервера — то же, что `npm start -- --reset`. */
export async function resetSessionStore(sessionsFile: string, warn?: (message: string) => void): Promise<void> {
  const store: SessionStore = await createSessionStore(sessionsFile, { warn });
  store.reset();
  await store.flushed();
}
