import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bigPin } from '../src/pin.ts';

test('bigPin: five rows for any PIN length, one column per digit', () => {
  const rows = bigPin('1');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows, ['  █   ', ' ██   ', '  █   ', '  █   ', ' ███  ']);
  const pin = bigPin('482913');
  assert.equal(pin.length, 5);
  for (const row of pin) {
    const cells = row.match(/.{6}/g) ?? [];
    assert.equal(cells.length, 6, 'one column per digit');
    for (const cell of cells) assert.match(cell, /^ (███|██ |█ █|  █|█  | █ )  $/);
  }
});

test('bigPin: all ten digits are defined, unknown character renders blank', () => {
  const blank = ['      ', '      ', '      ', '      ', '      '];
  for (const digit of '0123456789') assert.notDeepEqual(bigPin(digit), blank, `digit ${digit} is defined`);
  assert.deepEqual(bigPin('a'), blank);
  assert.deepEqual(bigPin('1a'), bigPin('1x'));
});
