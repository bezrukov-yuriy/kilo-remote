import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bigPin } from '../src/pin.ts';

test('bigPin: пять строк на любую длину PIN, у каждой цифры своя колонка', () => {
  const rows = bigPin('1');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows, ['  █   ', ' ██   ', '  █   ', '  █   ', ' ███  ']);
  const pin = bigPin('482913');
  assert.equal(pin.length, 5);
  for (const row of pin) {
    const cells = row.match(/.{6}/g) ?? [];
    assert.equal(cells.length, 6, 'по колонке на цифру');
    for (const cell of cells) assert.match(cell, /^ (███|██ |█ █|  █|█  | █ )  $/);
  }
});

test('bigPin: все десять цифр заданы, неизвестный символ — пустая колонка', () => {
  const blank = ['      ', '      ', '      ', '      ', '      '];
  for (const digit of '0123456789') assert.notDeepEqual(bigPin(digit), blank, `цифра ${digit} задана`);
  assert.deepEqual(bigPin('a'), blank);
  assert.deepEqual(bigPin('1a'), bigPin('1x'));
});
