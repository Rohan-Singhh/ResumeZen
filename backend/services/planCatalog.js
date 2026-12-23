/**
 * Plan catalogue
 *
 * The list of plans on offer is a handful of rows that change only when an
 * admin reseeds them, yet it was read from the database on every request that
 * touched plans: listing them, loading a user's plans (via populate), and
 * reserving a credit. This keeps one copy in memory.
 *
 * Staleness is bounded three ways: entries expire after a short TTL, the seed
 * endpoint clears the cache, and a lookup that misses reloads once before
 * giving up, so a plan created moments ago is still found.
 *
 * The cache is per process. With one instance that is exact; with several,
 * each would hold its own copy for at most one TTL.
 */

const Plan = require('../models/Plan');

const TTL_MS = 5 * 60 * 1000;

let cache = null; // { loadedAt, plans, byId, byCode }
let loading = null;

const load = async () => {
  // Frozen: these objects are shared by every request that reads the cache.
  const plans = (await Plan.find().sort({ price: 1 }).lean()).map((plan) => Object.freeze(plan));
  cache = {
    loadedAt: Date.now(),
    plans,
    byId: new Map(plans.map((plan) => [String(plan._id), plan])),
    byCode: new Map(plans.map((plan) => [plan.code, plan]))
  };
  return cache;
};

/** Concurrent callers share one database read instead of each starting their own. */
const refresh = () => {
  if (!loading) {
    loading = load().finally(() => { loading = null; });
  }
  return loading;
};

const current = async () => {
  if (cache && Date.now() - cache.loadedAt < TTL_MS) return cache;
  return refresh();
};

/** Look up through the cache, reloading once if the key is not there. */
const lookup = async (pick) => {
  const found = pick(await current());
  if (found) return found;
  return pick(await refresh()) || null;
};

/** @returns {Promise<Object[]>} All plans, cheapest first */
const listPlans = async () => (await current()).plans;

/** @returns {Promise<Object|null>} */
const getPlanById = (id) => lookup((c) => c.byId.get(String(id)));

/** @returns {Promise<Object|null>} */
const getPlanByCode = (code) => lookup((c) => c.byCode.get(String(code)));

/**
 * Replace each user plan's `planId` with the plan it refers to: what
 * `.populate('planId')` does, without the extra query. A reference to a plan
 * that no longer exists becomes null, as it does with populate.
 *
 * @param {Object[]} userPlans - Lean UserPlan documents
 * @returns {Promise<Object[]>}
 */
const attachPlans = async (userPlans) => {
  if (userPlans.length === 0) return [];
  let { byId } = await current();
  if (userPlans.some((userPlan) => !byId.has(String(userPlan.planId)))) {
    ({ byId } = await refresh());
  }
  return userPlans.map((userPlan) => ({
    ...userPlan,
    planId: byId.get(String(userPlan.planId)) || null
  }));
};

/** Drop the cached copy. Call after anything that changes the plans. */
const invalidate = () => {
  cache = null;
};

module.exports = {
  TTL_MS,
  listPlans,
  getPlanById,
  getPlanByCode,
  attachPlans,
  invalidate
};
