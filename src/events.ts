/**
 * Subscribing to instance `/event` streams and fanning them out to devices.
 *
 * One upstream connection per instance while at least one client exists; when the last one
 * leaves, the connections are closed. The set of instances is reconciled with the registry (`reconcile`):
 * a new instance connects on the fly, a vanished one is closed. A stream disconnect
 * is reported to the registry (`onDisconnect`) — it rescans `/proc`: the server may have restarted
 * on a different port. The first connect and the reconnect of an upstream broadcast the events
 * `bridge.ready` and `bridge.reconnected` — pages re-read the data: everything that happened
 * before the connection never reached them. An instance disappearing is `bridge.removed`.
 */
import { isForwardableEvent, subscribeEvents } from './kiloClient.ts';
import type { KiloClient, KiloClientOptions } from './kiloClient.ts';
import type { Instance } from './discover.ts';

/** Event for a device: a Kilo event with the added `dir` (instance directory) or `bridge.ready` / `bridge.reconnected`. */
export interface BridgeEvent {
  dir: string;
  type: string;
  [key: string]: unknown;
}

export type EventListener = (event: BridgeEvent) => void;

export interface EventHub {
  /** Subscribe a client; the unsubscribe function is returned. The first client opens the upstreams, the last one closes them. */
  addClient(listener: EventListener): () => void;
  /** Reconcile the set of instances with the registry. */
  reconcile(instances: readonly Instance[]): void;
  /** The number of open upstream connections. */
  upstreamCount(): number;
  close(): void;
}

export interface EventHubOptions {
  onDisconnect?(instance: Instance): void;
  /** Client options (for tests — a short reconnect pause). */
  clientOptions?: KiloClientOptions;
}

export const BRIDGE_RECONNECTED = 'bridge.reconnected';
/** An instance upstream connected for the first time: events before this moment were not delivered. */
export const BRIDGE_READY = 'bridge.ready';
/** The instance disappeared from the registry (its VS Code window was closed): the page removes its group and re-reads the data. */
export const BRIDGE_REMOVED = 'bridge.removed';

function keyOf(instance: Instance): string {
  return `${instance.pid}:${instance.port}`;
}

export function createEventHub(getClient: (instance: Instance) => KiloClient, options: EventHubOptions = {}): EventHub {
  const clients = new Set<EventListener>();
  const upstreams = new Map<string, { instance: Instance; close(): void }>();
  const controller = new AbortController();
  let current: readonly Instance[] = [];

  function emit(event: BridgeEvent): void {
    for (const listener of clients) listener(event);
  }

  function ensure(instance: Instance): void {
    const key = keyOf(instance);
    if (upstreams.has(key)) return;
    const subscription = subscribeEvents(getClient(instance), {
      onEvent: (event) => {
        if (isForwardableEvent(event)) emit({ ...event, dir: instance.directory });
      },
      onConnect: (count) => {
        // first connection — pages re-read the data (events before it are lost), a reconnection — the same after a disconnect
        emit({ dir: instance.directory, type: count > 1 ? BRIDGE_RECONNECTED : BRIDGE_READY });
      },
      onDisconnect: () => options.onDisconnect?.(instance),
    }, controller.signal, options.clientOptions);
    upstreams.set(key, { instance, close: subscription.close });
  }

  function drop(key: string): void {
    const upstream = upstreams.get(key);
    if (!upstream) return;
    upstream.close();
    upstreams.delete(key);
    // while the upstream lived, the page knew about the instance; without the event its group would keep stale rows
    emit({ dir: upstream.instance.directory, type: BRIDGE_REMOVED });
  }

  return {
    addClient(listener) {
      clients.add(listener);
      if (clients.size === 1) for (const instance of current) ensure(instance);
      return () => {
        clients.delete(listener);
        if (clients.size === 0) {
          for (const key of [...upstreams.keys()]) drop(key);
        }
      };
    },
    reconcile(instances) {
      current = instances;
      const keep = new Set(instances.map(keyOf));
      for (const key of [...upstreams.keys()]) {
        if (!keep.has(key)) drop(key);
      }
      if (clients.size > 0) for (const instance of instances) ensure(instance);
    },
    upstreamCount: () => upstreams.size,
    close() {
      controller.abort();
      upstreams.clear();
      clients.clear();
    },
  };
}
