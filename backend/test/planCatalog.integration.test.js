/**
 * Plan catalogue cache against a real MongoDB. Skipped unless
 * MONGODB_TEST_URI is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const uri = process.env.MONGODB_TEST_URI;
const suite = uri ? test.describe : test.describe.skip;

const Plan = require('../models/Plan');
const planCatalog = require('../services/planCatalog');

suite('plan catalogue', () => {
  let reads;
  let originalFind;

  test.before(async () => {
    await mongoose.connect(uri, { dbName: 'resumezen_test_plans', serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    await Plan.init();
    await Plan.create({ code: 'boost-pack', name: 'Boost Pack', price: 70, credits: 5 });
    await Plan.create({ code: 'one-time-check', name: 'One-Time Check', price: 19, credits: 1 });

    // Count how many times the catalogue actually goes to the database.
    originalFind = Plan.find;
    Plan.find = function counted(...args) {
      reads += 1;
      return originalFind.apply(this, args);
    };
  });

  test.beforeEach(() => {
    reads = 0;
    planCatalog.invalidate();
  });

  test.after(async () => {
    Plan.find = originalFind;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  test('repeated reads hit the database once', async () => {
    const first = await planCatalog.listPlans();
    await planCatalog.listPlans();
    await planCatalog.getPlanByCode('boost-pack');
    await planCatalog.getPlanById(first[0]._id);

    assert.deepEqual(first.map((p) => p.code), ['one-time-check', 'boost-pack'], 'cheapest first');
    assert.equal(reads, 1);
  });

  test('concurrent first reads share one query', async () => {
    await Promise.all(Array.from({ length: 10 }, () => planCatalog.listPlans()));
    assert.equal(reads, 1);
  });

  test('entries expire after the TTL', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    await planCatalog.listPlans();
    t.mock.timers.tick(planCatalog.TTL_MS - 1);
    await planCatalog.listPlans();
    assert.equal(reads, 1);

    t.mock.timers.tick(2);
    await planCatalog.listPlans();
    assert.equal(reads, 2);
  });

  test('a plan created after the cache was filled is still found', async () => {
    await planCatalog.listPlans();
    const created = await Plan.create({ code: 'unlimited-pack', name: 'Unlimited Pack', price: 500, credits: 999, isUnlimited: true });

    const found = await planCatalog.getPlanById(created._id);
    assert.equal(found.code, 'unlimited-pack');
    assert.equal(reads, 2, 'one reload on the miss');

    await Plan.deleteOne({ _id: created._id });
    planCatalog.invalidate();
  });

  test('an unknown plan is null, and costs at most one reload', async () => {
    await planCatalog.listPlans();
    assert.equal(await planCatalog.getPlanByCode('no-such-plan'), null);
    assert.equal(reads, 2);
  });

  test('attachPlans matches populate, including a dangling reference', async () => {
    const [cheap] = await planCatalog.listPlans();
    const gone = new mongoose.Types.ObjectId();
    const attached = await planCatalog.attachPlans([
      { _id: 1, planId: cheap._id, creditsLeft: 3 },
      { _id: 2, planId: gone, creditsLeft: 1 }
    ]);

    assert.equal(attached[0].planId.code, 'one-time-check');
    assert.equal(attached[0].creditsLeft, 3);
    assert.equal(attached[1].planId, null);
    assert.deepEqual(await planCatalog.attachPlans([]), []);
  });

  test('cached plans cannot be modified by a caller', async () => {
    const [plan] = await planCatalog.listPlans();
    assert.throws(() => { 'use strict'; plan.price = 0; }, TypeError);
  });
});
