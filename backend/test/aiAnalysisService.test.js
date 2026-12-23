const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// A stand-in for OpenRouter. Must be configured before the service is loaded.
let handler = (req, res) => res.end('{}');
const server = http.createServer((req, res) => handler(req, res));
const sockets = new Set();
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

let ai;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.OPENROUTER_URL = `http://127.0.0.1:${server.address().port}/chat`;
  process.env.OPENROUTER_API_KEY = 'test-key';
  delete process.env.OPENROUTER_MODEL;
  delete process.env.OPENROUTER_FALLBACK_MODELS;
  ai = require('../services/aiAnalysisService');
});
test.after(() => {
  for (const s of sockets) s.destroy();
  server.close();
});

const quiet = async (fn) => {
  const { log, error, warn } = console;
  console.log = console.error = console.warn = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, error, warn }); }
};

const base = { systemPrompt: 's', userPrompt: 'u', maxTokens: 10, temperature: 0, label: 'test' };

test('the per-call deadline holds even when the upstream drips keep-alive bytes', async () => {
  // Mirrors the production incident: bytes keep arriving, so a socket-idle
  // timeout never fires and the call runs far past its limit.
  handler = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const drip = setInterval(() => res.write(' '), 20);
    res.on('close', () => clearInterval(drip));
  };

  const startedAt = Date.now();
  const result = await quiet(() => ai.runWithFallbacks({
    ...base, models: ['slow/model'], perCallTimeoutMs: 200, totalBudgetMs: 5000
  }));
  const elapsed = Date.now() - startedAt;

  assert.equal(result.success, false);
  assert.ok(elapsed < 1000, `expected an abort near 200ms, took ${elapsed}ms`);
});

test('an invalid reply falls through to the next model', async () => {
  const seen = [];
  const call = async ({ model }) => {
    seen.push(model);
    return { parsed: model === 'a' ? { error: 'rate limited' } : { ok: true }, raw: '{}' };
  };
  const validate = (parsed) => {
    if (!parsed.ok) throw new Error('not a report');
    return parsed;
  };

  const result = await quiet(() => ai.runWithFallbacks({ ...base, models: ['a', 'b'], validate, call }));
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(result.success, true);
  assert.equal(result.model, 'b');
});

test('the chain stops once the total budget is spent', async () => {
  const seen = [];
  const call = async ({ model }) => {
    seen.push(model);
    await new Promise((r) => setTimeout(r, 60));
    throw new Error('boom');
  };
  // Under 3s of budget left means no further attempts are started.
  const result = await quiet(() => ai.runWithFallbacks({
    ...base, models: ['a', 'b', 'c'], call, totalBudgetMs: 3040
  }));
  assert.deepEqual(seen, ['a']);
  assert.equal(result.success, false);
});

test('the model queue is server-defined and de-duplicated', () => {
  const queue = ai.buildModelQueue();
  assert.equal(queue[0], ai.DEFAULT_MODEL);
  assert.equal(new Set(queue).size, queue.length);
  assert.deepEqual(ai.buildModelQueue(undefined, false), [ai.DEFAULT_MODEL]);
});
