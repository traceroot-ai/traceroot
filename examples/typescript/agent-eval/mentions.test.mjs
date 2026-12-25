import assert from 'node:assert/strict';
import test from 'node:test';

import { mentions } from './mentions.ts';

test('list spacing does not change matches', () => {
  for (const answer of ['[495.20,378.90]', '[495.20, 378.90]']) {
    assert.ok(mentions(answer, 495.2));
    assert.ok(mentions(answer, 378.9));
  }
});

test('only one price matches', () => {
  assert.ok(mentions('[495.20,379.90]', 495.2));
  assert.ok(!mentions('[495.20,379.90]', 378.9));
});

test('a grouped amount is one number', () => {
  assert.ok(mentions('$1,136.70', 1136.7));
  assert.ok(!mentions('$1,495.20', 495.2));
});
