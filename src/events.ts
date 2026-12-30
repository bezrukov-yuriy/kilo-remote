/**
 * Подписка на `/event` экземпляров и раздача телефонам.
 *
 * Одно upstream-соединение на экземпляр, пока есть хоть один клиент; когда последний
 * уходит — соединения закрываются. Набор экземпляров сверяется с реестром (`reconcile`):
 * новый экземпляр подключается на лету, исчезнувший — закрывается. Обрыв потока
 * сообщается реестру (`onDisconnect`) — тот пересканирует `/proc`: сервер мог перезапуститься
 * на другом порту. Первое подключение и переподключение upstream'а рассылают события
 * `bridge.ready` и `bridge.reconnected` — страницы перечитывают данные: всё, что произошло
 * до подключения, до них не дошло. Исчезновение экземпляра — `bridge.removed`.
 */
import { isForwardableEvent, subscribeEvents } from './kiloClient.ts';
import type { KiloClient, KiloClientOptions } from './kiloClient.ts';
import type { Instance } from './discover.ts';

/** Событие для телефона: событие Kilo с добавленным `dir` (каталог экземпляра) либо `bridge.ready` / `bridge.reconnected`. */
export interface BridgeEvent {
  dir: string;
  type: string;
  [key: string]: unknown;
}

export type EventListener = (event: BridgeEvent) => void;

export interface EventHub {
  /** Подписать клиента; отписка возвращает функция. Первый клиент открывает upstream'ы, последний закрывает. */
  addClient(listener: EventListener): () => void;
  /** Сверить набор экземпляров с реестром. */
  reconcile(instances: readonly Instance[]): void;
  /** Число открытых upstream-соединений. */
  upstreamCount(): number;
  close(): void;
}

export interface EventHubOptions {
  onDisconnect?(instance: Instance): void;
  /** Параметры клиента (для тестов — короткая пауза переподключения). */
  clientOptions?: KiloClientOptions;
}

export const BRIDGE_RECONNECTED = 'bridge.reconnected';
/** Upstream экземпляра впервые подключился: события до этого момента не доставлялись. */
export const BRIDGE_READY = 'bridge.ready';
/** Экземпляр исчез из реестра (закрыли окно VS Code): страница убирает его группу и перечитывает данные. */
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
        // первое соединение — страницы перечитывают данные (события до него потеряны), повторное — то же после обрыва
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
    // пока upstream жил, страница знала экземпляр; без события его группа осталась бы со старыми строками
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
