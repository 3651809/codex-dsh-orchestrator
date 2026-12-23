import test from 'node:test';
import assert from 'node:assert/strict';

import { mapConcurrent, resolveConcurrency } from '../src/concurrency.mjs';

const ENV_KEY = 'DSH_MAX_CONCURRENCY';
const ORDER = [['a', 'b', 'c'], ['d', 'e'], ['f'], ['g', 'h', 'i', 'j']];

test('auto uses the peak layer width when no value is configured', () => {
  assert.deepEqual(resolveConcurrency(ORDER, undefined, {}), {
    maxConcurrency: 4,
    autoConcurrency: true,
  });
  assert.deepEqual(resolveConcurrency(ORDER, 'auto', { [ENV_KEY]: '9' }), {
    maxConcurrency: 4,
    autoConcurrency: true,
  });
  assert.deepEqual(resolveConcurrency(ORDER, undefined, { [ENV_KEY]: 'auto' }), {
    maxConcurrency: 4,
    autoConcurrency: true,
  });
});

test('explicit values over 10 are accepted without a cap', () => {
  for (const requested of [11, 64, 1000, 1048576, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(resolveConcurrency(ORDER, requested, {}), {
      maxConcurrency: requested,
      autoConcurrency: false,
    });
  }
  assert.deepEqual(resolveConcurrency(ORDER, undefined, { [ENV_KEY]: '1048576' }), {
    maxConcurrency: 1048576,
    autoConcurrency: false,
  });
  assert.deepEqual(resolveConcurrency(ORDER, undefined, { [ENV_KEY]: ' 9007199254740991 ' }), {
    maxConcurrency: Number.MAX_SAFE_INTEGER,
    autoConcurrency: false,
  });
});

test('requested value takes precedence over the environment', () => {
  assert.deepEqual(resolveConcurrency(ORDER, 12, { [ENV_KEY]: '3' }), {
    maxConcurrency: 12,
    autoConcurrency: false,
  });
  assert.deepEqual(resolveConcurrency(ORDER, undefined, { [ENV_KEY]: '17' }), {
    maxConcurrency: 17,
    autoConcurrency: false,
  });
});

test('invalid concurrency inputs are rejected', () => {
  const invalidRequested = [null, 0, -1, 1.5, NaN, Infinity, -Infinity, '4', true, {}, [], Number.MAX_SAFE_INTEGER + 1];
  for (const requested of invalidRequested) {
    assert.throws(() => resolveConcurrency(ORDER, requested, {}), TypeError);
  }
  const invalidEnv = [null, '', '  ', '0', '-2', '1.5', '1e3', 'abc', '9007199254740992'];
  for (const raw of invalidEnv) {
    assert.throws(() => resolveConcurrency(ORDER, undefined, { [ENV_KEY]: raw }), (error) => error instanceof TypeError || error instanceof RangeError);
  }
  for (const executionOrder of [undefined, null, [], [[]], [['a'], []], 'abc']) {
    assert.throws(() => resolveConcurrency(executionOrder, undefined, {}), TypeError);
  }
});

test('mapConcurrent preserves order while bounding active work (over 10 items)', async () => {
  const items = Array.from({ length: 12 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  const results = await mapConcurrent(items, 3, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, (11 - item) * 2));
    active -= 1;
    return item * 2;
  });
  assert.deepEqual(results, items.map((i) => i * 2));
  assert.ok(peak <= 3, `peak ${peak} exceeded limit`);
  assert.ok(peak > 1, `peak ${peak} did not exercise concurrency`);
});

test('mapConcurrent handles empty input and large limits', async () => {
  assert.deepEqual(await mapConcurrent([], 5, () => 1), []);
  assert.deepEqual(await mapConcurrent([1, 2, 3], 1048576, async (x, i) => x + i), [1, 3, 5]);
});

test('mapConcurrent rejects invalid arguments and propagates errors', async () => {
  await assert.rejects(mapConcurrent('nope', 2, async () => 1), TypeError);
  for (const limit of [0, -1, 1.5, null, '2', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(mapConcurrent([1], limit, async () => 1), TypeError);
  }
  await assert.rejects(mapConcurrent([1], 1, null), TypeError);
  await assert.rejects(
    mapConcurrent([1, 2, 3], 2, async (x) => {
      if (x === 2) throw new Error('boom');
      return x;
    }),
    /boom/,
  );
});
