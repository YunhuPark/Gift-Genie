const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { load } = require('./load.cjs');

const routePath = path.resolve(__dirname, '../app/api/recommend/route.ts');
const guardPath = path.resolve(__dirname, '../lib/paid-ai.ts');
const okBody = () => JSON.stringify([1, 2, 3].map(id => ({
  id, name: 'n', reason: 'r', price: '₩10,000', cardMessage: 'c', emoji: 'a',
})));
const provider = () => {
  const state = { calls: 0, models: [] };
  class Provider {
    getGenerativeModel({ model }) {
      state.models.push(model);
      return { generateContent: async () => { state.calls++; return { response: { text: okBody } }; } };
    }
  }
  return { state, Provider };
};
const post = (ip, body = { target: 'friend', situation: 'birthday', budget: 50000 }) =>
  new Request('https://example.test/api/recommend', {
    method: 'POST',
    headers: ip ? { 'x-forwarded-for': `${ip}, 10.0.0.1` } : {},
    body: JSON.stringify(body),
  });

test('public demo answers a visitor without an operator code and without Redis', async () => {
  const { state, Provider } = provider();
  const route = load(routePath, { PUBLIC_DEMO: 'true', GEMINI_API_KEY: 'synthetic-key' }, Provider, () => {
    throw new Error('no budget transport expected');
  });
  const response = await route.POST(post('203.0.113.7'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.fallback, undefined);
  assert.equal(body.recommendations.length, 3);
  assert.equal(state.calls, 1);
  assert.equal(state.models[0], 'gemini-3.5-flash-lite');
});

test('public demo throttles one visitor to three requests a minute but not their neighbour', async () => {
  const { state, Provider } = provider();
  const route = load(routePath, { PUBLIC_DEMO: 'true', GEMINI_API_KEY: 'synthetic-key' }, Provider, () => {
    throw new Error('no budget transport expected');
  });
  for (let i = 0; i < 3; i++) {
    const response = await route.POST(post('198.51.100.4'));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fallback, undefined);
  }
  const limited = await route.POST(post('198.51.100.4'));
  const limitedBody = await limited.json();
  assert.equal(limited.status, 200);
  assert.equal(limitedBody.fallback, true);
  assert.equal(limitedBody.recommendations.length, 3);
  assert.match(limitedBody.message, /잠시 후/);
  assert.equal(state.calls, 3);

  const neighbour = await route.POST(post('198.51.100.5'));
  assert.equal((await neighbour.json()).fallback, undefined);
  assert.equal(state.calls, 4);
});

test('public demo keeps the shared global budget and reserves the full model chain per request', async () => {
  const commands = [];
  const { Provider } = provider();
  const env = {
    PUBLIC_DEMO: 'true', GEMINI_API_KEY: 'synthetic-key',
    AI_REDIS_REST_URL: 'https://redis.example.test', AI_REDIS_REST_TOKEN: 'synthetic-redis',
    AI_BUDGET_NAMESPACE: 'demo', AI_DAILY_CALL_LIMIT: '100',
  };
  const transport = async (url, opts) => { commands.push(JSON.parse(opts.body)); return Response.json({ result: 1 }); };
  const route = load(routePath, env, Provider, transport);
  const response = await route.POST(post('203.0.113.9'));
  assert.equal(response.status, 200);
  const reserve = commands[0];
  assert.equal(reserve[0], 'EVAL');
  assert.equal(reserve[2], 5); // day, minute, active, per-IP minute, per-IP day
  assert.equal(reserve[10], 2); // charged attempts: worst-case model chain (MODELS.length = 2)
  assert.equal(reserve[11], 100); // shared daily cap
  assert.equal(reserve[12], 3); // per-IP minute limit
  assert.equal(reserve[13], 20); // per-IP day limit
  assert.match(reserve[6], /^paid-ai:demo:ip:[0-9a-f]{24}:minute$/);
  assert.ok(!reserve[6].includes('203.0.113.9'), 'raw visitor address must not reach Redis keys');
  assert.equal(commands[1][0], 'ZREM');
});

test('public demo reports an exhausted per-visitor day without calling the provider', async () => {
  const { state, Provider } = provider();
  const transport = async () => Response.json({ result: 3 });
  const route = load(routePath, {
    PUBLIC_DEMO: 'true', GEMINI_API_KEY: 'synthetic-key',
    AI_REDIS_REST_URL: 'https://redis.example.test', AI_REDIS_REST_TOKEN: 'synthetic-redis',
    AI_BUDGET_NAMESPACE: 'demo',
  }, Provider, transport);
  const response = await route.POST(post('203.0.113.11'));
  const body = await response.json();
  assert.equal(body.fallback, true);
  assert.match(body.message, /내일/);
  assert.equal(state.calls, 0);
});

test('operator mode still refuses unauthenticated callers when PUBLIC_DEMO is off', async () => {
  const { state, Provider } = provider();
  const route = load(routePath, {
    GEMINI_API_KEY: 'synthetic-key', AI_ACCESS_TOKEN: 'a'.repeat(32),
  }, Provider);
  const response = await route.POST(post('203.0.113.12'));
  assert.equal(response.status, 401);
  assert.equal(state.calls, 0);
});

test('public demo also opens the body reader without a token', async () => {
  const guard = load(guardPath, { PUBLIC_DEMO: 'true', GEMINI_API_KEY: 'synthetic-key' });
  const body = await guard.readPaidJson(post('203.0.113.13'), 8192);
  assert.deepEqual(JSON.parse(JSON.stringify(body)), { target: 'friend', situation: 'birthday', budget: 50000 });
});

test('fallback text uses the object particle that matches the last syllable', async () => {
  class Provider { getGenerativeModel() { throw new Error('must never call Gemini'); } }
  const route = load(routePath, {}, Provider, () => { throw new Error('no network'); });
  const read = async (situation) => (await (await route.POST(post('203.0.113.14', {
    target: 'friend', situation, budget: 10000,
  }))).json()).recommendations[1].cardMessage;
  assert.match(await read('생일 축하'), /^생일 축하를 /);
  assert.match(await read('졸업 축하'), /^졸업 축하를 /);
  assert.match(await read('집들이'), /^집들이를 /);
  assert.match(await read('감사의 마음'), /^감사의 마음을 /);
  assert.match(await read('승진'), /^승진을 /);
});
