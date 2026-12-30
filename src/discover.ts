/**
 * Discovery of `kilo serve` instances — HTTP servers that the Kilo Code extension
 * starts in the extension host of each VS Code window (one server per workspace directory).
 *
 * The process picks the port itself (`--port 0`: the default 4096 first, a random one if busy),
 * the password lives only in the process environment (`KILO_SERVER_PASSWORD`), so everything
 * is read from `/proc`: `cmdline` and `exe` select processes, `environ` gives the password,
 * `cwd` gives the directory, `fd/*` ↔ `/proc/net/tcp{,6}` give the port. The parsing
 * functions are pure and are tested against fixtures.
 */
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

/** One `kilo serve` server instance. */
export interface Instance {
  pid: number;
  /** Port the server listens on, on loopback. */
  port: number;
  /** Password from `KILO_SERVER_PASSWORD`: never leaves the bridge and never appears in API responses. */
  password: string;
  /** Workspace directory — the key by which the server API tells instance data apart. */
  directory: string;
}

/** Instance in a bridge response — no password. */
export interface PublicInstance {
  directory: string;
  alive: boolean;
}

export const DEFAULT_PROC_ROOT = '/proc';
export const KILO_PASSWORD_ENV = 'KILO_SERVER_PASSWORD';
export const HEALTH_PATH = '/global/health';
export const HEALTH_TIMEOUT_MS = 2000;
export const RESCAN_INTERVAL_MS = 5000;

/** Process arguments from `/proc/<pid>/cmdline`: entries are NUL-separated. */
export function parseCmdline(text: string): string[] {
  const parts = text.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** The process is `…/bin/kilo serve`: matched by arguments and by the real executable (`exe`). */
export function isKiloServe(args: readonly string[], exe: string): boolean {
  const bin = args[0];
  const sub = args[1];
  return bin !== undefined && sub === 'serve' && path.basename(bin) === 'kilo' && path.basename(exe) === 'kilo';
}

/** Process environment from `/proc/<pid>/environ`: `NAME=value` entries are NUL-separated. */
export function parseEnviron(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of text.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Inode from the `/proc/<pid>/fd/<n>` link target of the form `socket:[16784]`; not a socket — null. */
export function socketInode(linkTarget: string): string | null {
  const match = /^socket:\[(\d+)\]$/.exec(linkTarget);
  return match?.[1] ?? null;
}

/**
 * Ports in the LISTEN state (`st` = `0A`) of sockets with the given inodes —
 * parsed from the text of `/proc/net/tcp` or `/proc/net/tcp6`. Ports come from the hexadecimal notation.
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

/** Instance base address is loopback: the server listens only there. */
export function baseUrl(instance: Pick<Instance, 'port'>): string {
  return `http://127.0.0.1:${instance.port}`;
}

/** Server authorization header: Basic `kilo:<password>`. */
export function authorizationHeader(password: string): string {
  return `Basic ${Buffer.from(`kilo:${password}`).toString('base64')}`;
}

/** Appends `directory` to the path — the query parameter the server uses to tell instances apart. */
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

/** Reads one process; not `kilo serve`, or no password or port — null. */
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
  /** `/proc` root; in tests — a temporary directory with fixtures. */
  procRoot?: string;
  /** Text of `/proc/net/tcp` and `/proc/net/tcp6`; read from `procRoot` by default. */
  netTcp?: string;
  netTcp6?: string;
}

/** Walks `/proc/<pid>` and collects every `kilo serve` instance accessible to this user. */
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

/** The server answers `GET /global/health` — the instance is alive and the password works. */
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
  /** Rescan period; 0 — only on demand. */
  rescanIntervalMs?: number;
}

export interface Registry {
  /** Rescan `/proc`; returns the found instances. Concurrent calls are merged. */
  refresh(): Promise<Instance[]>;
  /** Instances from the last scan. */
  current(): Instance[];
  /** Instance by directory; on a cache miss — one rescan. */
  byDirectory(directory: string): Promise<Instance | null>;
  /** List for the API (`{directory, alive}`): rescans and health-checks each instance. */
  list(): Promise<PublicInstance[]>;
  /** Subscription to instance set changes (pid, port or directory). */
  onChange(listener: (instances: readonly Instance[]) => void): () => void;
  close(): void;
}

/** Instance registry: cache by pid, background rescan, health checks. */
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
