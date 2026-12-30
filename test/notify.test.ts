import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStatusTracker, projectOf } from '../public/notify.js';
import type { SessionRow } from '../src/kiloClient.ts';

function row(id: string, status: SessionRow['status']): SessionRow {
  return { id, title: id, status, pending: 0, time: { created: 0, updated: 0 } };
}

test('createStatusTracker: finished (→ idle) and waiting (→ waiting) are reported; first sighting and turn start are not', () => {
  const seen: { kind: string; dir: string; id: string }[] = [];
  const tracker = createStatusTracker(({ kind, dir, row: r }) => seen.push({ kind, dir, id: r.id }));
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'idle')]); // baseline — no notifications
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'idle')]); // no changes
  assert.deepEqual(seen, []);

  tracker.track('/p/a', [row('s1', 'waiting'), row('s2', 'idle')]); // the agent asked
  tracker.track('/p/a', [row('s1', 'busy'), row('s2', 'busy')]); // answered, s2 started — nothing
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'idle')]); // both finished
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'waiting')]); // a question without an observed busy
  tracker.track('/p/a', [row('s1', 'idle'), row('s2', 'idle')]); // waiting → idle — finished
  assert.deepEqual(seen, [
    { kind: 'waiting', dir: '/p/a', id: 's1' },
    { kind: 'finished', dir: '/p/a', id: 's1' },
    { kind: 'finished', dir: '/p/a', id: 's2' },
    { kind: 'waiting', dir: '/p/a', id: 's2' },
    { kind: 'finished', dir: '/p/a', id: 's2' },
  ]);
});

test('createStatusTracker: instances are independent even with identical ids; a removed session is tracked anew', () => {
  const seen: string[] = [];
  const tracker = createStatusTracker(({ kind, dir, row: r }) => seen.push(`${kind} ${dir} ${r.id}`));
  tracker.track('/p/a', [row('s1', 'busy')]);
  tracker.track('/p/b', [row('s1', 'busy')]);
  tracker.track('/p/a', []); // session a/s1 removed
  tracker.track('/p/a', [row('s1', 'idle')]); // a new sighting — the baseline again
  assert.deepEqual(seen, []);
  tracker.track('/p/b', [row('s1', 'idle')]); // b/s1 finished
  assert.deepEqual(seen, ['finished /p/b s1']);
});

test('projectOf: last component of the directory', () => {
  assert.equal(projectOf('/home/u/kilo-remote'), 'kilo-remote');
  assert.equal(projectOf('/home/u/'), 'u');
  assert.equal(projectOf('/'), '/');
  assert.equal(projectOf(''), '');
  assert.equal(projectOf(undefined), '');
});
