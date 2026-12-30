/**
 * Обнаружение экземпляров `kilo serve` — HTTP-серверов, которые расширение Kilo Code
 * запускает в extension host каждого окна VS Code (один сервер на каталог workspace).
 *
 * Порт процесс выбирает сам (`--port 0`: сначала стандартный 4096, занят — случайный),
 * пароль лежит только в окружении процесса (`KILO_SERVER_PASSWORD`), поэтому всё читается
 * из `/proc`: `cmdline` и `exe` — отбор процессов, `environ` — пароль, `cwd` — каталог,
 * `fd/*` ↔ `/proc/net/tcp{,6}` — порт. Функции разбора чистые и проверяются на фикстурах.
 */
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

/** Один экземпляр сервера `kilo serve`. */
export interface Instance {
  pid: number;
  /** Порт, на котором сервер слушает loopback. */
  port: number;
  /** Пароль из `KILO_SERVER_PASSWORD`: не покидает мост и не попадает в ответы API. */
  password: string;
  /** Каталог workspace — ключ, по которому API сервера различает данные экземпляра. */
  directory: string;
}

/** Экземпляр в ответе моста — без пароля. */
export interface PublicInstance {
  directory: string;
  alive: boolean;
}

export const DEFAULT_PROC_ROOT = '/proc';
export const KILO_PASSWORD_ENV = 'KILO_SERVER_PASSWORD';
export const HEALTH_PATH = '/global/health';
export const HEALTH_TIMEOUT_MS = 2000;
export const RESCAN_INTERVAL_MS = 5000;

/** Аргументы процесса из `/proc/<pid>/cmdline`: элементы разделены NUL. */
export function parseCmdline(text: string): string[] {
  const parts = text.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** Процесс — это `…/bin/kilo serve`: отбор по аргументам и по настоящему исполняемому файлу (`exe`). */
export function isKiloServe(args: readonly string[], exe: string): boolean {
  const bin = args[0];
  const sub = args[1];
  return bin !== undefined && sub === 'serve' && path.basename(bin) === 'kilo' && path.basename(exe) === 'kilo';
}

/** Окружение процесса из `/proc/<pid>/environ`: записи `NAME=value` разделены NUL. */
export function parseEnviron(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of text.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Inode из цели ссылки `/proc/<pid>/fd/<n>` вида `socket:[16784]`; не сокет — null. */
export function socketInode(linkTarget: string): string | null {
  const match = /^socket:\[(\d+)\]$/.exec(linkTarget);
  return match?.[1] ?? null;
}

/**
 * Порты в состоянии LISTEN (`st` = `0A`) у сокетов с заданными inode —
 * по тексту `/proc/net/tcp` или `/proc/net/tcp6`. Порты — из шестнадцатеричной записи.
 */
export function listenPorts(netText: string, inodes: ReadonlySet<string>): number[] {
  const ports: number[] = [];
  const lines = netText.split('\n');
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    const local = cols[1];
    const state = cols[3];
    const inode = cols[9];
    if (local === undefined || state !== '0A' || inode === undefined || !inodes.has(inode)) continue;
    const port = Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 16);
    if (Number.isInteger(port)) ports.push(port);
  }
  return ports.sort((a, b) => a - b);
}

/** Базовый адрес экземпляра — loopback: сервер слушает только его. */
export function baseUrl(instance: Pick<Instance, 'port'>): string {
  return `http://127.0.0.1:${instance.port}`;
}

/** Заголовок авторизации сервера: Basic `kilo:<пароль>`. */
export function authorizationHeader(password: string): string {
  return `Basic ${Buffer.from(`kilo:${password}`).toString('base64')}`;
}

/** Добавляет к пути `directory` — query-параметр, которым сервер различает экземпляры. */
export function withDirectory(pathname: string, directory: string): string {
  return `${pathname}?directory=${encodeURIComponent(directory)}`;
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

async function readLink(file: string): Promise<string | null> {
  try {
    return await readlink(file);
  } catch {
    return null;
  }
}

/** Читает один процесс; не `kilo serve`, нет пароля или порта — null. */
export async function readInstance(
  procRoot: string,
  pid: number,
  netTcp: string,
  netTcp6: string,
): Promise<Instance | null> {
  const dir = path.join(procRoot, String(pid));
  const args = parseCmdline(await readText(path.join(dir, 'cmdline')));
  if (args.length < 2) return null;
  const exe = await readLink(path.join(dir, 'exe'));
  if (exe === null || !isKiloServe(args, exe)) return null;

  const env = parseEnviron(await readText(path.join(dir, 'environ')));
  const password = env[KILO_PASSWORD_ENV];
  if (!password) return null;
  const directory = await readLink(path.join(dir, 'cwd'));
  if (directory === null) return null;

  let fdNames: string[];
  try {
    fdNames = await readdir(path.join(dir, 'fd'));
  } catch {
    return null;
  }
  const inodes = new Set<string>();
  for (const fd of fdNames) {
    const target = await readLink(path.join(dir, 'fd', fd));
    const inode = target === null ? null : socketInode(target);
    if (inode !== null) inodes.add(inode);
  }
  const port = listenPorts(netTcp, inodes)[0] ?? listenPorts(netTcp6, inodes)[0];
  if (port === undefined) return null;
  return { pid, port, password, directory };
}

export interface ScanOptions {
  /** Корень `/proc`; в тестах — временный каталог с фикстурами. */
  procRoot?: string;
  /** Текст `/proc/net/tcp` и `/proc/net/tcp6`; по умолчанию читаются из `procRoot`. */
  netTcp?: string;
  netTcp6?: string;
}

/** Обходит `/proc/<pid>` и собирает все экземпляры `kilo serve`, доступные этому пользователю. */
export async function scanInstances(options: ScanOptions = {}): Promise<Instance[]> {
  const root = options.procRoot ?? DEFAULT_PROC_ROOT;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const [netTcp, netTcp6] = await Promise.all([
    readText(options.netTcp ?? path.join(root, 'net', 'tcp')),
    readText(options.netTcp6 ?? path.join(root, 'net', 'tcp6')),
  ]);
  const found: Instance[] = [];
  await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        const instance = await readInstance(root, Number(entry), netTcp, netTcp6);
        if (instance) found.push(instance);
      }),
  );
  return found.sort((a, b) => a.pid - b.pid);
}

export interface HealthOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Сервер отвечает на `GET /global/health` — экземпляр жив и пароль годится. */
export async function checkAlive(instance: Instance, options: HealthOptions = {}): Promise<boolean> {
  try {
    const res = await (options.fetchImpl ?? fetch)(`${baseUrl(instance)}${HEALTH_PATH}`, {
      headers: { Authorization: authorizationHeader(instance.password) },
      signal: AbortSignal.timeout(options.timeoutMs ?? HEALTH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function instanceKey(instance: Instance): string {
  return `${instance.pid}:${instance.port}:${instance.directory}`;
}

function sameInstances(a: readonly Instance[], b: readonly Instance[]): boolean {
  const left = a.map(instanceKey).sort();
  const right = b.map(instanceKey).sort();
  return left.length === right.length && left.every((key, i) => key === right[i]);
}

function pickByDirectory(instances: readonly Instance[], directory: string): Instance | null {
  return instances.find((instance) => instance.directory === directory) ?? null;
}

export interface RegistryOptions extends ScanOptions, HealthOptions {
  /** Период пересканирования; 0 — только по запросу. */
  rescanIntervalMs?: number;
}

export interface Registry {
  /** Пересканировать `/proc`; возвращает найденные экземпляры. Одновременные вызовы объединяются. */
  refresh(): Promise<Instance[]>;
  /** Экземпляры последнего сканирования. */
  current(): Instance[];
  /** Экземпляр по каталогу; если в кэше нет — одно пересканирование. */
  byDirectory(directory: string): Promise<Instance | null>;
  /** Список для API (`{directory, alive}`): пересканирует и проверяет здоровье каждого. */
  list(): Promise<PublicInstance[]>;
  /** Подписка на смену набора экземпляров (pid, порт или каталог). */
  onChange(listener: (instances: readonly Instance[]) => void): () => void;
  close(): void;
}

/** Реестр экземпляров: кэш по pid, фоновое пересканирование, проверка здоровья. */
export function createRegistry(options: RegistryOptions = {}): Registry {
  const rescanMs = options.rescanIntervalMs ?? RESCAN_INTERVAL_MS;
  let instances: Instance[] = [];
  let scanning: Promise<Instance[]> | null = null;
  const listeners = new Set<(instances: readonly Instance[]) => void>();

  async function scan(): Promise<Instance[]> {
    const found = await scanInstances(options);
    if (!sameInstances(found, instances)) {
      instances = found;
      for (const listener of listeners) listener(instances);
    }
    return found;
  }

  function refresh(): Promise<Instance[]> {
    if (!scanning) {
      scanning = scan().finally(() => {
        scanning = null;
      });
    }
    return scanning;
  }

  async function list(): Promise<PublicInstance[]> {
    await refresh();
    const grouped = new Map<string, Instance[]>();
    for (const instance of instances) {
      const group = grouped.get(instance.directory) ?? [];
      group.push(instance);
      grouped.set(instance.directory, group);
    }
    const result: PublicInstance[] = [];
    for (const [directory, group] of grouped) {
      const checks = await Promise.all(group.map((instance) => checkAlive(instance, options)));
      result.push({ directory, alive: checks.some(Boolean) });
    }
    return result;
  }

  const timer = rescanMs > 0 ? setInterval(() => void refresh(), rescanMs) : null;
  timer?.unref();

  return {
    refresh,
    current: () => instances,
    async byDirectory(directory) {
      const cached = pickByDirectory(instances, directory);
      if (cached) return cached;
      await refresh();
      return pickByDirectory(instances, directory);
    },
    list,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      if (timer) clearInterval(timer);
      listeners.clear();
    },
  };
}
