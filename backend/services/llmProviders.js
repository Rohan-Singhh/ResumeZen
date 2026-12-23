/**
 * LLM providers
 *
 * Which hosted models the app can call, in what order, and how to talk to
 * each. Every provider here speaks the OpenAI chat-completions format, so one
 * client covers them; what differs is configuration (URL, key, model ids, a
 * few request fields), and that is all kept in this file.
 *
 * Order matters and is deliberate: the strongest model of the fastest
 * provider first, its siblings as overflow when it is rate limited, and a
 * second provider only once the first has nothing left. Preferring one model
 * also keeps scores consistent from one upload to the next.
 *
 * A provider is used only if its API key is configured, so the same code runs
 * with either key or both.
 */

const axios = require('axios');

const parseList = (value) =>
  String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const trimmed = (value) => String(value || '').trim();

/**
 * Read at call time, not at load: tests and local runs set the environment
 * after this module is first required.
 *
 * @returns {Object[]} Configured providers, in priority order
 */
const getProviders = () => {
  const providers = [];

  const groqKey = trimmed(process.env.GROQ_API_KEY);
  if (groqKey) {
    const reasoningEffort = trimmed(process.env.GROQ_REASONING_EFFORT) || 'low';
    const models = parseList(process.env.GROQ_MODELS);
    providers.push({
      name: 'groq',
      url: trimmed(process.env.GROQ_URL) || 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: groqKey,
      models: models.length > 0
        ? models
        : ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
      headers: {},
      maxTokensField: 'max_completion_tokens',
      // Constrained decoding: the reply is forced to match the schema, so a
      // malformed answer cannot waste one of a limited number of daily calls.
      supportsJsonSchema: true,
      // The gpt-oss models always reason before answering, and those hidden
      // tokens are billed as output. Keep it to the minimum.
      extraBody: (model) => (/gpt-oss/i.test(model) ? { reasoning_effort: reasoningEffort } : {})
    });
  }

  const openRouterKey = trimmed(process.env.OPENROUTER_API_KEY);
  if (openRouterKey) {
    const fallbacks = parseList(process.env.OPENROUTER_FALLBACK_MODELS);
    const primary = trimmed(process.env.OPENROUTER_MODEL) || 'google/gemma-4-31b-it:free';
    providers.push({
      name: 'openrouter',
      url: trimmed(process.env.OPENROUTER_URL) || 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: openRouterKey,
      models: [
        primary,
        ...(fallbacks.length > 0 ? fallbacks : ['z-ai/glm-5.3:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'])
      ],
      headers: { 'HTTP-Referer': 'https://resumezen.com', 'X-Title': 'ResumeZen' },
      maxTokensField: 'max_tokens',
      supportsJsonSchema: false,
      extraBody: () => ({})
    });
  }

  return providers;
};

/**
 * The ordered list of models to try: every model of the first provider, then
 * every model of the next.
 *
 * @returns {{ id: string, provider: Object, model: string }[]}
 */
const buildTargets = () => {
  const seen = new Set();
  const targets = [];
  for (const provider of getProviders()) {
    for (const model of provider.models) {
      const id = `${provider.name}:${model}`;
      if (seen.has(id)) continue;
      seen.add(id);
      targets.push({ id, provider, model });
    }
  }
  return targets;
};

// ─── Availability ────────────────────────────────────────────

/**
 * Targets that recently answered "rate limited", and until when. A model that
 * has just said no is skipped rather than asked again on the next upload.
 * Process-local, which is exact for a single instance.
 */
const coolingDown = new Map();

/** Target id -> true once a model has rejected the optional request fields. */
const plainOnly = new Set();

const MAX_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;

const markUnavailable = (targetId, ms) => {
  const duration = Math.min(Math.max(ms || DEFAULT_COOLDOWN_MS, 1000), MAX_COOLDOWN_MS);
  coolingDown.set(targetId, Date.now() + duration);
  return duration;
};

const availableInMs = (targetId) => {
  const until = coolingDown.get(targetId);
  if (!until) return 0;
  const left = until - Date.now();
  if (left <= 0) {
    coolingDown.delete(targetId);
    return 0;
  }
  return left;
};

const resetAvailability = () => {
  coolingDown.clear();
  plainOnly.clear();
};

// ─── Rate-limit headers ──────────────────────────────────────

/**
 * Parse a duration header. `retry-after` is seconds; the x-ratelimit-reset-*
 * headers use forms such as "3.78s", "14m24s" or "1h2m3s".
 *
 * @param {string|number|undefined} value
 * @returns {number|null} Milliseconds, or null when absent or unreadable
 */
const UNIT_MS = { h: 3600000, m: 60000, s: 1000, ms: 1 };

const parseDurationMs = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (text.length > 32) return null;

  const plain = Number(text);
  if (Number.isFinite(plain)) return Math.round(plain * 1000);

  // Walk the string by hand: a number, then a unit, repeated. This runs on a
  // header an upstream server controls, so no backtracking pattern.
  let total = 0;
  let digits = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      digits += ch;
      continue;
    }
    const unit = ch === 'm' && text[i + 1] === 's' ? 'ms' : ch;
    const amount = Number(digits);
    if (digits === '' || !Number.isFinite(amount) || !(unit in UNIT_MS)) return null;
    total += amount * UNIT_MS[unit];
    digits = '';
    if (unit === 'ms') i += 1;
  }
  return digits === '' ? Math.round(total) : null;
};

const toInt = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
};

/**
 * What the provider says is left of the allowance. Read from the response,
 * never predicted: providers charge an up-front estimate that does not match
 * the tokens actually used.
 *
 * @param {Object} headers - Response headers
 * @returns {Object}
 */
const readRateLimit = (headers = {}) => ({
  remainingRequests: toInt(headers['x-ratelimit-remaining-requests']),
  remainingTokens: toInt(headers['x-ratelimit-remaining-tokens']),
  resetRequestsMs: parseDurationMs(headers['x-ratelimit-reset-requests']),
  resetTokensMs: parseDurationMs(headers['x-ratelimit-reset-tokens']),
  retryAfterMs: parseDurationMs(headers['retry-after'])
});

// ─── The call ────────────────────────────────────────────────

/**
 * Strip markdown fences and isolate the JSON value from a model response.
 * @param {string} text - Raw model output
 * @returns {unknown} Parsed JSON
 */
const parseModelJson = (text) => {
  const cleaned = text
    .replace(/```(?:json|javascript|js)?\s*/gi, '')
    .replace(/```\s*$/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    // Some models still wrap the object in a sentence. Fall back to the
    // outermost brace pair before giving up.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw err;
  }
};

const buildBody = (target, { systemPrompt, userPrompt, maxTokens, temperature, responseSchema }, plain) => {
  const { provider, model } = target;
  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ],
    temperature,
    [provider.maxTokensField]: maxTokens
  };
  if (plain) return body;

  Object.assign(body, provider.extraBody(model));
  if (responseSchema && provider.supportsJsonSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: responseSchema.name, strict: true, schema: responseSchema.schema }
    };
  }
  return body;
};

const post = (target, body, timeout) =>
  axios.post(target.provider.url, body, {
    headers: {
      Authorization: `Bearer ${target.provider.apiKey}`,
      'Content-Type': 'application/json',
      ...target.provider.headers
    },
    // axios' `timeout` only fires when the socket goes idle, and a provider
    // can keep a connection warm with keep-alive bytes while a slow model
    // generates. The abort signal is a wall-clock deadline.
    timeout,
    signal: AbortSignal.timeout(timeout)
  });

/**
 * Call one model once.
 *
 * The optional request fields (reasoning effort, strict schema) are sent
 * first. If the provider rejects the request as malformed, the same call is
 * repeated once without them and that model is remembered as plain-only: a
 * setting one model does not accept must not take the whole provider down.
 *
 * @param {Object} target - From buildTargets()
 * @param {Object} request - { systemPrompt, userPrompt, maxTokens, temperature, timeout, responseSchema }
 * @returns {Promise<{ parsed: unknown, raw: string, usage: Object|null, rateLimit: Object }>}
 */
const callModel = async (target, request) => {
  const { timeout } = request;
  let response;

  if (plainOnly.has(target.id)) {
    response = await post(target, buildBody(target, request, true), timeout);
  } else {
    const full = buildBody(target, request, false);
    const plain = buildBody(target, request, true);
    try {
      response = await post(target, full, timeout);
    } catch (error) {
      const hasOptionalFields = JSON.stringify(full) !== JSON.stringify(plain);
      if (error.response?.status !== 400 || !hasOptionalFields) throw error;
      const reason = error.response.data?.error?.message || error.message;
      console.warn(`[llm] ${target.id} rejected the optional request fields (${reason}); retrying without them`);
      plainOnly.add(target.id);
      response = await post(target, plain, timeout);
    }
  }

  const content = response?.data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`${target.provider.name} returned no message content`);
  }

  return {
    parsed: parseModelJson(content),
    raw: content,
    usage: response.data.usage || null,
    rateLimit: readRateLimit(response.headers)
  };
};

module.exports = {
  getProviders,
  buildTargets,
  callModel,
  markUnavailable,
  availableInMs,
  resetAvailability,
  parseDurationMs,
  readRateLimit,
  parseModelJson
};
