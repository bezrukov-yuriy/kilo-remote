/**
 * Starting the bridge as a whole — shared by the CLI (`main.ts`) and the VS Code extension (`extension.ts`):
 * session store, PIN, instance registry, event subscriptions, HTTP server.
 *
 * A start error (port busy, unavailable address) is the result `{ ok: false, error }` with a syscall
 * code (`EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`, …) or `listen` when there is no code; timers and
 * subscriptions are released in that case. `process.on` handlers are not registered here —
 * that is the CLI's job: the extension runs inside the VS Code process.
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
  /** Port; `0` — any free one (the actual one is in `BridgeHandle.port`). */
  port: number;
  host: string;
  /** Directory of the web page static files (`public/`). */
  publicDir: string;
  /** Device session file; by default `<stateDir>/sessions.json`. */
  sessionsFile?: string;
  /** Instance registry options (in tests — `/proc` fixtures, without background scanning). */
  registry?: RegistryOptions;
  /** Bridge request handling error (by default — `console.error`). */
  onError?: (message: string, error: unknown) => void;
  /** Session store warning (by default — `console.error`). */
  warn?: (message: string) => void;
  /** The set of `kilo serve` instances changed (pid, port or directory). */
  onInstances?: (instances: readonly Instance[]) => void;
}

export interface BridgeError {
  /** The `listen` error code (`EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`, …) or `listen` when there is no code. */
  code: string;
  message: string;
}

export type StartResult = { ok: true; bridge: BridgeHandle } | { ok: false; error: BridgeError };

/** A running bridge: this start's parameters, instances, stop. */
export interface BridgeHandle {
  /** The PIN of this start — new on every start. */
  readonly pin: string;
  /** The actual port (with `port: 0` — assigned by the system). */
  readonly port: number;
  readonly host: string;
  /** Instances from the last `/proc` scan. */
  instances(): readonly Instance[];
  /** Instances for display (`{directory, alive}`): rescans and health-checks each one. */
  listInstances(): Promise<PublicInstance[]>;
  /** Delete all device session tokens (like `--reset`); completes after the file is written. */
  resetSessions(): Promise<void>;
  /** Stop the server and release timers; calling again is a no-op. */
  stop(): Promise<void>;
}

/** The default session file — `~/.config/kilo-remote/sessions.json`. */
export function defaultSessionsFile(): string {
  return path.join(stateDir(), SESSIONS_FILE);
}

/** Instances as one line: directory name and port; empty — a hint to open a window with Kilo Code. */
export function describeInstances(instances: readonly Instance[]): string {
  if (instances.length === 0) return 'not found — open a VS Code window with the Kilo Code extension';
  return instances.map((instance) => `${path.basename(instance.directory) || instance.directory} (127.0.0.1:${instance.port})`).join('  ');
}

function listenError(error: unknown, host: string, port: number): BridgeError {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'listen';
  const message = `Failed to start the server on ${host}:${port}: ${error instanceof Error ? error.message : String(error)}`;
  return { code, message };
}

/** Starts the bridge: session store → PIN → registry → subscriptions → server → first scan. */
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

/** Delete all device session tokens without starting the server — the same as `npm start -- --reset`. */
export async function resetSessionStore(sessionsFile: string, warn?: (message: string) => void): Promise<void> {
  const store: SessionStore = await createSessionStore(sessionsFile, { warn });
  store.reset();
  await store.flushed();
}
