const test = require('node:test');
const assert = require('node:assert/strict');

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key';
const { cached, jobCache, JOB_CACHE_TTL_MS, JOB_FAILURE_TTL_MS } = require('../routes/jobRoutes');

test.beforeEach(() => jobCache.clear());

test('a successful fetch is reused for the full TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  const fetcher = async () => { calls += 1; return [{ id: calls }]; };

  await cached('ok', fetcher);
  t.mock.timers.tick(JOB_CACHE_TTL_MS - 1);
  assert.deepEqual(await cached('ok', fetcher), [{ id: 1 }]);
  assert.equal(calls, 1);

  t.mock.timers.tick(2);
  assert.deepEqual(await cached('ok', fetcher), [{ id: 2 }]);
});

test('a failing provider is not retried on every request, but recovers quickly', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  let up = false;
  const fetcher = async () => { calls += 1; return up ? [{ id: 'job' }] : []; };

  await cached('flaky', fetcher);
  await cached('flaky', fetcher);
  await cached('flaky', fetcher);
  assert.equal(calls, 1, 'the failure is remembered');

  up = true;
  t.mock.timers.tick(JOB_FAILURE_TTL_MS + 1);
  assert.deepEqual(await cached('flaky', fetcher), [{ id: 'job' }]);
  assert.equal(calls, 2);
  assert.ok(JOB_FAILURE_TTL_MS < JOB_CACHE_TTL_MS);
});

test('keys are independent', async () => {
  await cached('a', async () => [1]);
  assert.deepEqual(await cached('b', async () => [2]), [2]);
});
