/**
 * Credit service
 *
 * Reserving, settling and refunding the credit an analysis costs.
 *
 * A reservation decrements `creditsLeft` and records the job id in
 * `pendingJobs` in one document update. That pairing is what makes the rest
 * safe without multi-document transactions:
 *
 *  - a refund is `$inc +1` and `$pull` of the job id, filtered on the id still
 *    being present, so it applies at most once however many times it is tried;
 *  - a process that dies right after charging leaves the id behind, so the
 *    stale-job reaper can still find and return the credit.
 */

const mongoose = require('mongoose');
const UserPlan = require('../models/UserPlan');
const planCatalog = require('./planCatalog');

/**
 * Ids arrive from request-derived values. Casting them here means a query can
 * only ever compare against an ObjectId, never against an operator object.
 */
const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

class CreditError extends Error {
  /**
   * @param {'NO_PLAN' | 'NO_CREDITS'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'CreditError';
    this.code = code;
  }
}

/**
 * Reserve one credit for a job.
 *
 * @param {string} userId
 * @param {import('mongoose').Types.ObjectId} jobId
 * @returns {Promise<{ userPlanId: import('mongoose').Types.ObjectId, isUnlimited: boolean }>}
 * @throws {CreditError} When the user has no usable plan or no credits
 */
const reserveCredit = async (rawUserId, rawJobId) => {
  const userId = toObjectId(rawUserId);
  const jobId = toObjectId(rawJobId);
  // Plan details come from the in-memory catalogue, not a populate query.
  const userPlans = await planCatalog.attachPlans(
    await UserPlan.find({ userId, isActive: true }).sort({ purchasedAt: -1 }).lean()
  );

  if (userPlans.length === 0) {
    throw new CreditError('NO_PLAN', 'No active plan found');
  }

  const now = new Date();
  const usable = userPlans.filter((p) =>
    p.planId && (!p.expiresAt || new Date(p.expiresAt) > now)
  );

  // An unlimited plan costs nothing, so prefer it over spending a credit.
  const unlimited = usable.find((p) => p.planId.isUnlimited);
  if (unlimited) {
    return { userPlanId: unlimited._id, isUnlimited: true };
  }

  // Newest purchase first. The decrement is conditional on a credit still
  // being there at write time, so parallel uploads cannot share the last one;
  // if a plan is drained between the read and the write, try the next.
  for (const plan of usable.filter((p) => p.creditsLeft > 0)) {
    const charged = await UserPlan.findOneAndUpdate(
      { _id: plan._id, userId, isActive: true, creditsLeft: { $gt: 0 } },
      { $inc: { creditsLeft: -1 }, $addToSet: { pendingJobs: jobId } },
      { new: true }
    );
    if (charged) {
      return { userPlanId: charged._id, isUnlimited: false };
    }
  }

  throw new CreditError('NO_CREDITS', 'No credits remaining');
};

/**
 * Mark a reservation as spent: the job produced a report.
 * @param {string} userId
 * @param {import('mongoose').Types.ObjectId} jobId
 */
const settleCredit = async (rawUserId, rawJobId) => {
  const userId = toObjectId(rawUserId);
  const jobId = toObjectId(rawJobId);
  await UserPlan.updateOne({ userId, pendingJobs: jobId }, { $pull: { pendingJobs: jobId } });
};

/**
 * Return the credit reserved for a job. Safe to call any number of times and
 * for jobs that were never charged (unlimited plans, or a failure before the
 * reservation): only a reservation that is still pending is refunded.
 *
 * @param {string} userId
 * @param {import('mongoose').Types.ObjectId} jobId
 * @returns {Promise<boolean>} True if a credit was returned by this call
 */
const refundCredit = async (rawUserId, rawJobId) => {
  const userId = toObjectId(rawUserId);
  const jobId = toObjectId(rawJobId);
  const result = await UserPlan.updateOne(
    { userId, pendingJobs: jobId },
    { $inc: { creditsLeft: 1 }, $pull: { pendingJobs: jobId } }
  );
  return result.modifiedCount === 1;
};

module.exports = {
  CreditError,
  toObjectId,
  reserveCredit,
  settleCredit,
  refundCredit
};
