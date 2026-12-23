/**
 * Job pipeline against a real MongoDB.
 *
 * The guarantees under test are concurrency and crash-safety properties of
 * conditional updates, which a mocked database cannot demonstrate. Runs when
 * MONGODB_TEST_URI is set and is skipped otherwise:
 *
 *   docker run -d -p 27017:27017 mongo:7
 *   MONGODB_TEST_URI=mongodb://127.0.0.1:27017 npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const uri = process.env.MONGODB_TEST_URI;
const suite = uri ? test.describe : test.describe.skip;

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'test-key';

const AnalysisJob = require('../models/AnalysisJob');
const ResumeAnalysis = require('../models/ResumeAnalysis');
const Plan = require('../models/Plan');
const UserPlan = require('../models/UserPlan');
const { CreditError } = require('../services/creditService');
const { createAnalysisJobService } = require('../services/analysisJobService');
const { buildAnalysisRecord } = require('../services/analysisSchema');

const RESUME_TEXT = [
  'Asha Rao', 'asha@example.com',
  'Summary', 'Backend engineer with three years building payment systems at scale.',
  'Experience', 'Acme Payments, Software Engineer. Cut settlement latency from 900ms to 210ms.',
  'Owned the ledger service handling four million transactions a day across three regions.',
  'Education', 'B.Tech Computer Science, 2022',
  'Skills', 'Go, Node.js, PostgreSQL, Kafka, Redis, Kubernetes'
].join('\n');

const report = () => buildAnalysisRecord({
  contactInformation: { name: 'Asha Rao' },
  atsOptimization: { score: 70 },
  technicalDepth: { score: 80 },
  impactAndOwnership: { score: 60 }
});

const file = { buffer: Buffer.from('%PDF-1.4 fake'), name: 'cv.pdf', mime: 'application/pdf', size: 13 };

/** A service wired to fakes for everything outside the database. */
const makeService = (overrides = {}) => {
  const calls = { upload: 0, deleted: [], analyze: 0 };
  const service = createAnalysisJobService({
    uploadFile: async () => {
      calls.upload += 1;
      return { secure_url: `https://cdn.test/${calls.upload}.pdf`, publicId: `resumes/${calls.upload}`, resourceType: 'image' };
    },
    deleteUpload: async (publicId) => { calls.deleted.push(publicId); return true; },
    extractText: async () => ({ text: RESUME_TEXT, source: 'pdf-text', durationMs: 1 }),
    analyze: async () => {
      calls.analyze += 1;
      return { success: true, data: { structured: report(), raw: '{}', model: 'test/model' } };
    },
    ...overrides
  });
  return { service, calls };
};

suite('analysis jobs', () => {
  let userId;
  let plans;
  const services = [];
  const tracked = (made) => { services.push(made.service); return made; };

  const givePlan = async (credits, { unlimited = false } = {}) => UserPlan.create({
    userId,
    planId: (unlimited ? plans.unlimited : plans.pack)._id,
    creditsLeft: credits
  });
  const creditsLeft = async (planDoc) => (await UserPlan.findById(planDoc._id)).creditsLeft;
  const pending = async (planDoc) => (await UserPlan.findById(planDoc._id)).pendingJobs.length;

  const quiet = { log: console.log, warn: console.warn, error: console.error };

  test.before(async () => {
    console.log = console.warn = console.error = () => {};
    await mongoose.connect(uri, { dbName: 'resumezen_test_jobs' });
    await mongoose.connection.dropDatabase();
    await Promise.all([AnalysisJob.init(), ResumeAnalysis.init(), UserPlan.init(), Plan.init()]);
    plans = {
      pack: await Plan.create({ code: 'boost-pack', name: 'Boost Pack', price: 99, credits: 5 }),
      unlimited: await Plan.create({ code: 'unlimited-pack', name: 'Unlimited Pack', price: 499, credits: 0, isUnlimited: true })
    };
  });

  test.beforeEach(() => { userId = new mongoose.Types.ObjectId(); });

  test.after(async () => {
    for (const service of services) await service.shutdown(0);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    Object.assign(console, quiet);
  });

  test('a successful job charges one credit and saves one report', async () => {
    const plan = await givePlan(3);
    const { service, calls } = tracked(makeService());

    const { job, created } = await service.submit({ userId, idempotencyKey: 'key-success-1', file });
    assert.equal(created, true);
    assert.equal(job.status, 'queued');
    await service.idle();

    const { job: done, report: saved } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.stage, 'done');
    assert.equal(saved.overallScore, 69);
    assert.equal(saved.aiModel, 'test/model');
    assert.equal(saved.textSource, 'pdf-text');
    assert.equal(saved.raw, undefined, 'the raw model text is not served');
    assert.equal(String(saved.jobId), String(job._id));
    assert.equal(await creditsLeft(plan), 2);
    assert.equal(await pending(plan), 0, 'the reservation is settled');
    assert.deepEqual(calls.deleted, []);
  });

  test('the same idempotency key resolves to one job and one charge', async () => {
    const plan = await givePlan(3);
    const { service, calls } = tracked(makeService());

    const [a, b] = await Promise.all([
      service.submit({ userId, idempotencyKey: 'key-retry-1', file }),
      service.submit({ userId, idempotencyKey: 'key-retry-1', file })
    ]);
    await service.idle();
    const c = await service.submit({ userId, idempotencyKey: 'key-retry-1', file });

    assert.equal(String(a.job._id), String(b.job._id));
    assert.equal(String(a.job._id), String(c.job._id));
    assert.equal(c.created, false);
    assert.equal(c.job.status, 'succeeded');
    assert.equal(calls.analyze, 1);
    assert.equal(await creditsLeft(plan), 2);
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 1);
  });

  test('parallel uploads cannot share the last credit', async () => {
    const plan = await givePlan(1);
    const { service } = tracked(makeService());

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => service.submit({ userId, idempotencyKey: `key-race-${i}`, file }))
    );
    await service.idle();

    const accepted = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    assert.equal(accepted.length, 1);
    assert.equal(refused.length, 5);
    assert.ok(refused.every((r) => r.reason instanceof CreditError && r.reason.code === 'NO_CREDITS'));
    assert.equal(await creditsLeft(plan), 0);
    assert.equal(await AnalysisJob.countDocuments({ userId }), 1, 'refused uploads leave no job behind');
  });

  test('a user with no plan is refused and can retry the same upload later', async () => {
    const { service } = tracked(makeService());
    await assert.rejects(
      service.submit({ userId, idempotencyKey: 'key-noplan-1', file }),
      (error) => error instanceof CreditError && error.code === 'NO_PLAN'
    );

    await givePlan(1);
    const { created } = await service.submit({ userId, idempotencyKey: 'key-noplan-1', file });
    assert.equal(created, true);
    await service.idle();
  });

  test('a failed analysis refunds the credit and deletes the upload', async () => {
    const plan = await givePlan(2);
    const { service, calls } = tracked(makeService({
      analyze: async () => ({ success: false, error: 'all models failed' })
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-fail-1', file });
    await service.idle();

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'ANALYSIS_UNAVAILABLE');
    assert.doesNotMatch(done.error.message, /all models failed/, 'internal detail is not exposed');
    assert.equal(await creditsLeft(plan), 2);
    assert.equal(await pending(plan), 0);
    assert.deepEqual(calls.deleted, ['resumes/1']);
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 0);
  });

  test('a document that is not a resume never reaches the model', async () => {
    const plan = await givePlan(1);
    const { service, calls } = tracked(makeService({
      extractText: async () => ({ text: 'INVOICE #4411\n' + 'Item: consulting hours, amount 2000\n'.repeat(30), source: 'pdf-text' })
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-invoice-1', file });
    await service.idle();

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.error.code, 'NOT_A_RESUME');
    assert.equal(calls.analyze, 0);
    assert.equal(await creditsLeft(plan), 1);
  });

  test('an unexpected error is reported generically and still refunds', async () => {
    const plan = await givePlan(1);
    const { service } = tracked(makeService({
      analyze: async () => { throw new Error('ECONNRESET at 10.0.0.4'); }
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-crash-1', file });
    await service.idle();

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.error.code, 'INTERNAL');
    assert.doesNotMatch(done.error.message, /ECONNRESET/);
    assert.equal(await creditsLeft(plan), 1);
  });

  test('an unlimited plan is used without touching credits', async () => {
    const pack = await givePlan(2);
    const unlimited = await givePlan(0, { unlimited: true });
    const { service } = tracked(makeService());

    const { job } = await service.submit({ userId, idempotencyKey: 'key-unlimited-1', file });
    await service.idle();

    assert.equal((await service.getForUser(job._id, userId)).job.status, 'succeeded');
    assert.equal(await creditsLeft(pack), 2);
    assert.equal(await creditsLeft(unlimited), 0);
  });

  test('a job is only visible to its owner', async () => {
    await givePlan(1);
    const { service } = tracked(makeService());
    const { job } = await service.submit({ userId, idempotencyKey: 'key-owner-1', file });
    await service.idle();
    assert.equal(await service.getForUser(job._id, new mongoose.Types.ObjectId()), null);
  });

  test('the reaper refunds a job whose process died, exactly once', async () => {
    const plan = await givePlan(1);
    // What a crash leaves behind: credit taken, job stuck mid-flight, upload stored.
    const jobId = new mongoose.Types.ObjectId();
    await UserPlan.updateOne({ _id: plan._id }, { $inc: { creditsLeft: -1 }, $push: { pendingJobs: jobId } });
    await AnalysisJob.create({
      _id: jobId, userId, idempotencyKey: 'key-dead-1', status: 'processing', stage: 'analyzing',
      heartbeatAt: new Date(Date.now() - 10 * 60 * 1000),
      file: { publicId: 'resumes/orphan', resourceType: 'image' }
    });

    const { service, calls } = tracked(makeService());
    assert.equal(await service.reapStale(), 1);
    assert.equal(await service.reapStale(), 0);

    const { job } = await service.getForUser(jobId, userId);
    assert.equal(job.status, 'failed');
    assert.equal(job.error.code, 'INTERRUPTED');
    assert.equal(await creditsLeft(plan), 1, 'refunded once, not twice');
    assert.deepEqual(calls.deleted, ['resumes/orphan']);
  });

  test('the reaper completes a job that died after saving its report', async () => {
    const plan = await givePlan(1);
    const jobId = new mongoose.Types.ObjectId();
    await UserPlan.updateOne({ _id: plan._id }, { $inc: { creditsLeft: -1 }, $push: { pendingJobs: jobId } });
    await AnalysisJob.create({
      _id: jobId, userId, idempotencyKey: 'key-dead-2', status: 'processing', stage: 'saving',
      heartbeatAt: new Date(Date.now() - 10 * 60 * 1000)
    });
    await ResumeAnalysis.create({ userId, planId: plan._id, jobId, resumeUrl: 'https://cdn.test/x.pdf', ...report() });

    const { service } = tracked(makeService());
    assert.equal(await service.reapStale(), 1);

    const { job, report: saved } = await service.getForUser(jobId, userId);
    assert.equal(job.status, 'succeeded');
    assert.ok(saved);
    assert.equal(await creditsLeft(plan), 0, 'the user got the report, so the credit stays spent');
    assert.equal(await pending(plan), 0);
  });

  test('a live job is left alone by the reaper', async () => {
    await givePlan(1);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { service } = tracked(makeService({
      analyze: async () => { await gate; return { success: true, data: { structured: report(), raw: '{}', model: 'm' } }; }
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-live-1', file });
    await new Promise((r) => setTimeout(r, 100));
    await AnalysisJob.updateOne({ _id: job._id }, { heartbeatAt: new Date(0) });
    assert.equal(await service.reapStale(), 0);

    release();
    await service.idle();
    assert.equal((await service.getForUser(job._id, userId)).job.status, 'succeeded');
  });

  test('shutdown fails and refunds a job that cannot finish in time', async () => {
    const plan = await givePlan(1);
    const { service, calls } = makeService({ analyze: () => new Promise(() => {}) });

    const { job } = await service.submit({ userId, idempotencyKey: 'key-shutdown-1', file });
    await new Promise((r) => setTimeout(r, 100));
    await service.shutdown(50);

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'INTERRUPTED');
    assert.equal(await creditsLeft(plan), 1);
    assert.deepEqual(calls.deleted, ['resumes/1']);

    await assert.rejects(
      service.submit({ userId, idempotencyKey: 'key-shutdown-2', file }),
      /restarting/
    );
  });
});
