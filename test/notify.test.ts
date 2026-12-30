import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStatusTracker, projectOf } from '../public/notify.js';
import type { SessionRow } from '../src/kiloClient.ts';

function row(id: string, status: SessionRow['status']): SessionRow {
  return { id, title: id, status, pending: 0, time: { created: 0, updated: 0 } };
}

test('createStatusTracker: завершение (→ idle) и запрос (→ waiting) сообщаются; первое наблюдение и начало хода — нет', () => {
  const seen: { kind: string; dir: string; id: string }[] = [];
  const tracker = createStatusTracker(({ kind, dir, row: r }) => seen.push({ kind, dir, id: r.id }));
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'idle')]); // базовая линия — без уведомлений
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'idle')]); // без изменений
  assert.deepEqual(seen, []);

  tracker.track('/p/a', [row('s1', 'waiting'), row('s2', 'idle')]); // агент спросил
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'busy')]); // ответили, s2 начали — ничего
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'idle')]); // оба завершились
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'waiting')]); // вопрос без наблюдаемого busy
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'idle')]); // waiting → idle — завершение
  assert.deepEqual(seen, [
    { kind: 'waiting', dir: '/p/a', id: 's1' },
    { kind: 'finished', dir: '/p/a', id: 's1' },
    { kind: 'finished', dir: '/p/a', id: 's2' },
    { kind: 'waiting', dir: '/p/a', id: 's2' },
    { kind: 'finished', dir: '/p/a', id: 's2' },
  ]);
});

test('createStatusTracker: экземпляры независимы даже при одинаковых id; исчезнувшая сессия отслеживается заново', () => {
  const seen: string[] = [];
  const tracker = createStatusTracker(({ kind, dir, row: r }) => seen.push(`${kind} ${dir} ${r.id}`));
  tracker.track('/p/a', [row('s1', 'busy')]);
  tracker.track('/p/b', [row('s1', 'busy')]);
  tracker.track('/p/a', []); // сессия a/s1 удалена
  tracker.track('/p/a', [row('s1', 'idle')]); // новое наблюдение — снова базовая линия
  assert.deepEqual(seen, []);
  tracker.track('/p/b', [row('s1', 'idle')]); // b/s1 завершилась
  assert.deepEqual(seen, ['finished /p/b s1']);
});

test('projectOf: последний компонент каталога', () => {
  assert.equal(projectOf('/home/u/kilo-remote'), 'kilo-remote');
  assert.equal(projectOf('/home/u/'), 'u');
  assert.equal(projectOf('/'), '/');
  assert.equal(projectOf(''), '');
  assert.equal(projectOf(undefined), '');
});
