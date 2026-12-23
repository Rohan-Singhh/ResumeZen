const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// A stand-in for the model providers. Must be configured before the services load.
let handler = (req, res) => res.end('{}');
const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : {};
    requests.push({ url: req.url, headers: req.headers, body: parsed });
    handler(req, res, parsed);
  });
});
const sockets = new Set();
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

const reply = (res, content, { status = 200, headers = {} } = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(status === 200
    ? { choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
    : { error: { message: content } }));
};

let ai;
let llm;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.GROQ_URL = `${base}/groq`;
  process.env.GROQ_API_KEY = 'groq-test-key';
  process.env.GROQ_MODELS = 'openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b';
  delete process.env.GROQ_REASONING_EFFORT;
  process.env.OPENROUTER_URL = `${base}/openrouter`;
  process.env.OPENROUTER_API_KEY = 'openrouter-test-key';
  process.env.OPENROUTER_MODEL = 'free/model-a';
  process.env.OPENROUTER_FALLBACK_MODELS = 'free/model-b';
  ai = require('../services/aiAnalysisService');
  llm = require('../services/llmProviders');
});
test.after(() => {
  for (const s of sockets) s.destroy();
  server.close();
});
test.beforeEach(() => {
  requests.length = 0;
  llm.resetAvailability();
});

const quiet = async (fn) => {
  const { log, error, warn } = console;
  console.log = console.error = console.warn = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, error, warn }); }
};

const base = { systemPrompt: 's', userPrompt: 'u', maxTokens: 10, temperature: 0, label: 'test' };
const run = (extra = {}) => quiet(() => ai.runWithFallbacks({ ...base, ...extra }));
const modelsAsked = () => requests.map((r) => r.body.model);

test('the chain is every Groq model in order, then OpenRouter', () => {
  assert.deepEqual(llm.buildTargets().map((t) => t.id), [
    'groq:openai/gpt-oss-120b',
    'groq:openai/gpt-oss-20b',
    'groq:qwen/qwen3.8-27b',
    'openrouter:free/model-a',
    'openrouter:free/model-b'
  ]);
});

test('a provider without a key is left out', () => {
  const key = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    assert.deepEqual(llm.buildTargets().map((t) => t.provider.name), ['openrouter', 'openrouter']);
  } finally {
    process.env.GROQ_API_KEY = key;
  }
});

test('the strongest model answers when it can, and the others are not called', async () => {
  handler = (req, res) => reply(res, { ok: true });
  const result = await run();
  assert.equal(result.success, true);
  assert.equal(result.model, 'openai/gpt-oss-120b');
  assert.equal(result.provider, 'groq');
  assert.deepEqual(modelsAsked(), ['openai/gpt-oss-120b']);
});

test('each provider gets its own request shape', async () => {
  handler = (req, res, body) => (req.url === '/groq' && body.model !== 'never'
    ? reply(res, 'down', { status: 500 })
    : reply(res, { ok: true }));
  const schema = { name: 'thing', schema: { type: 'object' } };
  await run({ responseSchema: schema });

  const groq = requests[0];
  assert.equal(groq.headers.authorization, 'Bearer groq-test-key');
  assert.equal(groq.body.max_completion_tokens, 10);
  assert.equal(groq.body.max_tokens, undefined);
  assert.equal(groq.body.reasoning_effort, 'low', 'gpt-oss reasoning is kept to the minimum');
  assert.deepEqual(groq.body.response_format, { type: 'json_schema', json_schema: { name: 'thing', strict: true, schema: { type: 'object' } } });
  assert.equal(groq.headers['x-title'], undefined);

  const qwen = requests[2];
  assert.equal(qwen.body.model, 'qwen/qwen3.8-27b');
  assert.equal(qwen.body.reasoning_effort, undefined, 'only sent to the models that take it');

  const openrouter = requests[3];
  assert.equal(openrouter.url, '/openrouter');
  assert.equal(openrouter.headers.authorization, 'Bearer openrouter-test-key');
  assert.equal(openrouter.body.max_tokens, 10);
  assert.equal(openrouter.body.response_format, undefined);
  assert.equal(openrouter.headers['x-title'], 'ResumeZen');
});

test('a rate-limited model is skipped, put on cooldown, and not asked again', async () => {
  handler = (req, res, body) => (body.model === 'openai/gpt-oss-120b'
    ? reply(res, 'Rate limit reached', { status: 429, headers: { 'retry-after': '864' } })
    : reply(res, { ok: true }));

  const first = await run();
  assert.equal(first.model, 'openai/gpt-oss-20b');
  assert.deepEqual(modelsAsked(), ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']);
  assert.ok(llm.availableInMs('groq:openai/gpt-oss-120b') > 800000);

  requests.length = 0;
  const second = await run();
  assert.equal(second.model, 'openai/gpt-oss-20b');
  assert.deepEqual(modelsAsked(), ['openai/gpt-oss-20b'], 'the limited model is not called during its cooldown');
});

test('a short rate limit is waited out on the same model', async () => {
  let calls = 0;
  handler = (req, res) => {
    calls += 1;
    return calls === 1
      ? reply(res, 'Rate limit reached for tokens per minute', { status: 429, headers: { 'retry-after': '4' } })
      : reply(res, { ok: true });
  };
  const waits = [];
  const result = await run({ sleep: async (ms) => { waits.push(ms); } });

  assert.equal(result.model, 'openai/gpt-oss-120b', 'stayed on the best model');
  assert.deepEqual(modelsAsked(), ['openai/gpt-oss-120b', 'openai/gpt-oss-120b']);
  assert.deepEqual(waits, [4250]);
  assert.equal(llm.availableInMs('groq:openai/gpt-oss-120b'), 0);
});

test('when every model is rate limited the failure says so', async () => {
  handler = (req, res) => reply(res, 'Rate limit reached', { status: 429, headers: { 'retry-after': '600' } });
  const result = await run();
  assert.equal(result.success, false);
  assert.equal(result.reason, 'rate_limited');
  assert.equal(requests.length, 5);

  requests.length = 0;
  const again = await run();
  assert.equal(again.reason, 'rate_limited');
  assert.equal(requests.length, 0, 'nothing is called while all are on cooldown');
});

test('a real failure is not reported as a capacity problem', async () => {
  handler = (req, res) => reply(res, 'boom', { status: 500 });
  const result = await run();
  assert.equal(result.success, false);
  assert.equal(result.reason, 'failed');
});

test('a model that rejects the optional settings is retried without them, once', async () => {
  handler = (req, res, body) => (body.reasoning_effort
    ? reply(res, 'reasoning_effort is not supported', { status: 400 })
    : reply(res, { ok: true }));

  const first = await run();
  assert.equal(first.model, 'openai/gpt-oss-120b');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.reasoning_effort, undefined);

  requests.length = 0;
  await run();
  assert.equal(requests.length, 1, 'remembered: the rejected settings are not sent again');
  assert.equal(requests[0].body.reasoning_effort, undefined);
});

test('an invalid reply falls through to the next model', async () => {
  handler = (req, res, body) => reply(res, body.model === 'openai/gpt-oss-120b' ? { error: 'rate limited' } : { ok: true });
  const validate = (parsed) => {
    if (!parsed.ok) throw new Error('not a report');
    return parsed;
  };
  const result = await run({ validate });
  assert.equal(result.model, 'openai/gpt-oss-20b');
});

test('the per-call deadline holds even when the upstream drips keep-alive bytes', async () => {
  // Mirrors the production incident: bytes keep arriving, so a socket-idle
  // timeout never fires and the call runs far past its limit.
  handler = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const drip = setInterval(() => res.write(' '), 20);
    res.on('close', () => clearInterval(drip));
  };
  const [target] = llm.buildTargets();
  const startedAt = Date.now();
  const result = await run({ targets: [target], perCallTimeoutMs: 200, totalBudgetMs: 5000 });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.success, false);
  assert.ok(elapsed < 1000, `expected an abort near 200ms, took ${elapsed}ms`);
});

test('the chain stops once the total budget is spent', async () => {
  const seen = [];
  const call = async (target) => {
    seen.push(target.model);
    await new Promise((r) => setTimeout(r, 60));
    throw new Error('boom');
  };
  // Under 3s of budget left means no further attempts are started.
  const result = await run({ call, totalBudgetMs: 3040 });
  assert.deepEqual(seen, ['openai/gpt-oss-120b']);
  assert.equal(result.success, false);
});

test('rate-limit headers are parsed in every form the provider uses', () => {
  assert.equal(llm.parseDurationMs('3.78s'), 3780);
  assert.equal(llm.parseDurationMs('14m24s'), 864000);
  assert.equal(llm.parseDurationMs('1h2m3s'), 3723000);
  assert.equal(llm.parseDurationMs('250ms'), 250);
  assert.equal(llm.parseDurationMs('30'), 30000, 'retry-after is in seconds');
  assert.equal(llm.parseDurationMs(undefined), null);
  assert.equal(llm.parseDurationMs('soon'), null);

  assert.deepEqual(
    llm.readRateLimit({
      'x-ratelimit-remaining-requests': '99',
      'x-ratelimit-remaining-tokens': '7496',
      'x-ratelimit-reset-requests': '14m24s',
      'x-ratelimit-reset-tokens': '3.78s'
    }),
    { remainingRequests: 99, remainingTokens: 7496, resetRequestsMs: 864000, resetTokensMs: 3780, retryAfterMs: null }
  );
});

test('malformed or hostile duration headers are rejected quickly', () => {
  for (const bad of ['5x', 's', '1.2.3s', '10m5', `${'1'.repeat(5000)}s`, '9'.repeat(40)]) {
    assert.equal(llm.parseDurationMs(bad), null, bad.slice(0, 20));
  }
  assert.equal(llm.parseDurationMs('0.5s'), 500);
  assert.equal(llm.parseDurationMs('2m0.5s'), 120500);
});
