import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateStateTrigger } from './state-automation-rules.js';

test('less and greater run on every fresh strict match using raw numbers', () => {
  for (const [operator, match, opposite] of [
    ['less_than', 32.39999999999999, 32.400000000000006],
    ['greater_than', 32.400000000000006, 32.39999999999999],
  ] as const) {
    assert.deepEqual(evaluateStateTrigger(operator, 32.4, undefined, match, false), { run: true, waiting: false });
    assert.deepEqual(evaluateStateTrigger(operator, 32.4, match, match, false), { run: true, waiting: false });
    assert.deepEqual(evaluateStateTrigger(operator, 32.4, match, 32.4, false), { run: false, waiting: false });
    assert.deepEqual(evaluateStateTrigger(operator, 32.4, match, opposite, false), { run: false, waiting: false });
  }
});

test('goes below and above re-arm only on the strictly opposite side', () => {
  for (const [operator, match, opposite] of [
    ['goes_below', 32.39999999999999, 32.400000000000006],
    ['goes_above', 32.400000000000006, 32.39999999999999],
  ] as const) {
    let previous: number | undefined;
    let waiting = false;
    for (const [value, run, nextWaiting] of [
      [match, true, true],
      [match, false, true],
      [32.4, false, true],
      [match, false, true],
      [opposite, false, false],
      [32.4, false, false],
      [match, true, true],
    ] as const) {
      const result = evaluateStateTrigger(operator, 32.4, previous, value, waiting);
      assert.deepEqual(result, { run, waiting: nextWaiting });
      previous = value;
      waiting = result.waiting;
    }
    assert.deepEqual(evaluateStateTrigger(operator, 32.4, match, match, false), { run: true, waiting: true });
  }
});

test('equal and not equal run only when a confirmed sample enters the target relation', () => {
  for (const [operand, unequal, otherUnequal] of [
    [32.4, 32.39999999999999, 32.400000000000006],
    [false, true, true],
  ] as const) {
    assert.equal(evaluateStateTrigger('equal', operand, undefined, operand, false).run, false);
    assert.equal(evaluateStateTrigger('equal', operand, unequal, operand, false).run, true);
    assert.equal(evaluateStateTrigger('equal', operand, operand, operand, false).run, false);
    assert.equal(evaluateStateTrigger('equal', operand, operand, unequal, false).run, false);
    assert.equal(evaluateStateTrigger('not_equal', operand, undefined, unequal, false).run, false);
    assert.equal(evaluateStateTrigger('not_equal', operand, operand, unequal, false).run, true);
    assert.equal(evaluateStateTrigger('not_equal', operand, unequal, otherUnequal, false).run, false);
    assert.equal(evaluateStateTrigger('not_equal', operand, unequal, operand, false).run, false);
  }
});

test('any change runs only when the confirmed value changes', () => {
  for (const [first, next] of [[false, true], [32.4, 32.400000000000006]] as const) {
    assert.equal(evaluateStateTrigger('any_change', null, undefined, first, false).run, false);
    assert.equal(evaluateStateTrigger('any_change', null, first, first, false).run, false);
    assert.equal(evaluateStateTrigger('any_change', null, first, next, false).run, true);
  }
});

test('operand-based triggers do not coerce booleans or use a missing operand', () => {
  assert.deepEqual(evaluateStateTrigger('less_than', 1, undefined, false, false), { run: false, waiting: false });
  assert.deepEqual(evaluateStateTrigger('greater_than', false, undefined, 1, false), { run: false, waiting: false });
  assert.deepEqual(evaluateStateTrigger('goes_below', 1, undefined, false, false), { run: false, waiting: false });
  assert.deepEqual(evaluateStateTrigger('goes_above', 0, 1, false, true), { run: false, waiting: true });
  assert.equal(evaluateStateTrigger('equal', false, true, 0, false).run, false);
  assert.equal(evaluateStateTrigger('equal', 0, false, 0, false).run, false);
  assert.equal(evaluateStateTrigger('not_equal', 0, 0, true, false).run, false);
  assert.equal(evaluateStateTrigger('greater_than', null, 0, 1, false).run, false);
});
