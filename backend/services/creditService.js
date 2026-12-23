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

const UserPlan = require('../models/UserPlan');
const planCatalog = require('./planCatalog');

const { toObjectId } = require('../utils/ids');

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
 * Read which of a user's plans could pay for an analysis. Read-only.
 *
 * Called before any work is done for an upload, so an account with nothing to
 * spend is turned away at once rather than after a job has been created and
 * has to be removed again.
 *
 * @param {string} rawUserId
 * @returns {Promise<{ unlimited: Object|null, withCredits: Object[] }>}
 * @throws {CreditError} When the user has no usable plan or no credits
 */
const findSpendablePlans = async (rawUserId) => {
  const userId = toObjectId(rawUserId);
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

  const unlimited = usable.find((p) => p.planId.isUnlimited) || null;
  // Newest purchase first.
  const withCredits = usable.filter((p) => p.creditsLeft > 0);

  if (!unlimited && withCredits.length === 0) {
    throw new CreditError('NO_CREDITS', 'No credits remaining');
  }
  return { unlimited, withCredits };
};

/**
 * Reserve one credit for a job.
 *
 * @param {string} rawUserId
 * @param {import('mongoose').Types.ObjectId} rawJobId
 * @param {Object} [spendable] - A result of findSpendablePlans read moments
 *   ago, to avoid reading the plans twice. It may be stale by now; that is
 *   safe, because the charge below re-checks the balance when it writes.
 * @returns {Promise<{ userPlanId: import('mongoose').Types.ObjectId, isUnlimited: boolean }>}
 * @throws {CreditError} When the user has no usable plan or no credits
 */
const reserveCredit = async (rawUserId, rawJobId, spendable) => {
  const userId = toObjectId(rawUserId);
  const jobId = toObjectId(rawJobId);
  const { unlimited, withCredits } = spendable || await findSpendablePlans(userId);

  // An unlimited plan costs nothing, so prefer it over spending a credit.
  if (unlimited) {
    return { userPlanId: unlimited._id, isUnlimited: true };
  }

  // The decrement is conditional on a credit still being there at write
  // time, so parallel uploads cannot share the last one; if a plan is drained
  // between the read and the write, try the next.
  for (const plan of withCredits) {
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
  findSpendablePlans,
  reserveCredit,
  settleCredit,
  refundCredit
};
