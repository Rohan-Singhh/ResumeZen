import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reloadForNewBuild, withReloadOnMissingChunk } from './lazyRoute.js';

const memoryStorage = () => {
  const values = new Map();
  return { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) };
};

test('a chunk that loads is passed through untouched', async () => {
  let reloads = 0;
  const load = withReloadOnMissingChunk(() => Promise.resolve({ default: 'page' }), { storage: memoryStorage(), reload: () => reloads++ });
  assert.deepEqual(await load(), { default: 'page' });
  assert.equal(reloads, 0);
});

test('a missing chunk reloads the page once and keeps the fallback on screen', async () => {
  let reloads = 0;
  const load = withReloadOnMissingChunk(() => Promise.reject(new Error('Failed to fetch dynamically imported module')), { storage: memoryStorage(), now: 1_000, reload: () => reloads++ });
  const settled = await Promise.race([load().then(() => 'resolved', () => 'rejected'), new Promise((r) => setTimeout(() => r('pending'), 20))]);
  assert.equal(settled, 'pending');
  assert.equal(reloads, 1);
});

test('a chunk still missing right after a reload surfaces the error instead of looping', async () => {
  const storage = memoryStorage();
  let reloads = 0;
  assert.equal(reloadForNewBuild({ storage, now: 1_000, reload: () => reloads++ }), true);
  const load = withReloadOnMissingChunk(() => Promise.reject(new Error('gone')), { storage, now: 6_000, reload: () => reloads++ });
  await assert.rejects(load(), /gone/);
  assert.equal(reloads, 1);
});

test('a later deploy in the same tab reloads again', () => {
  const storage = memoryStorage();
  let reloads = 0;
  reloadForNewBuild({ storage, now: 1_000, reload: () => reloads++ });
  assert.equal(reloadForNewBuild({ storage, now: 1_000 + 31_000, reload: () => reloads++ }), true);
  assert.equal(reloads, 2);
});

test('without storage there is no reload, so it cannot loop', () => {
  let reloads = 0;
  const storage = { getItem: () => { throw new Error('blocked'); }, setItem: () => {} };
  assert.equal(reloadForNewBuild({ storage, now: 1, reload: () => reloads++ }), false);
  assert.equal(reloads, 0);
});
