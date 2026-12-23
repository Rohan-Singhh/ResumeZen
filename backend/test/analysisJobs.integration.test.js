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

// Each test gets its own bytes: an identical file is, by design, served from
// the report saved for it, which would couple unrelated tests together.
let fileSeq = 0;
const newFile = () => {
  const buffer = Buffer.from(`%PDF-1.4 fake ${++fileSeq}`);
  return { buffer, name: 'cv.pdf', mime: 'application/pdf', size: buffer.length };
};
let file = newFile();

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
    await mongoose.connect(uri, { dbName: 'resumezen_test_jobs', serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    await Promise.all([AnalysisJob.init(), ResumeAnalysis.init(), UserPlan.init(), Plan.init()]);
    plans = {
      pack: await Plan.create({ code: 'boost-pack', name: 'Boost Pack', price: 99, credits: 5 }),
      unlimited: await Plan.create({ code: 'unlimited-pack', name: 'Unlimited Pack', price: 499, credits: 0, isUnlimited: true })
    };
  });

  test.beforeEach(() => { userId = new mongoose.Types.ObjectId(); file = newFile(); });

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

  test('an account with nothing to spend is refused before any job is created', async () => {
    const { service, calls } = tracked(makeService());
    let jobsCreated = 0;
    const original = AnalysisJob.create;
    AnalysisJob.create = function counted(...args) {
      jobsCreated += 1;
      return original.apply(this, args);
    };

    try {
      // No plan at all.
      await assert.rejects(
        service.submit({ userId, idempotencyKey: 'key-early-1', file }),
        (error) => error instanceof CreditError && error.code === 'NO_PLAN'
      );
      // A plan, but its credits are spent.
      await givePlan(0);
      await assert.rejects(
        service.submit({ userId, idempotencyKey: 'key-early-2', file }),
        (error) => error instanceof CreditError && error.code === 'NO_CREDITS'
      );
    } finally {
      AnalysisJob.create = original;
    }

    assert.equal(jobsCreated, 0, 'nothing was written and removed again');
    assert.equal(await AnalysisJob.countDocuments({ userId }), 0);
    assert.equal(calls.upload, 0);
    assert.equal(calls.analyze, 0);
  });

  test('a repeat of an analysed file is still free with no credits left', async () => {
    const plan = await givePlan(1);
    const { service } = tracked(makeService());
    await service.submit({ userId, idempotencyKey: 'key-freerepeat-1', file });
    await service.idle();
    assert.equal(await creditsLeft(plan), 0);

    const repeat = await service.submit({ userId, idempotencyKey: 'key-freerepeat-2', file });
    assert.equal(repeat.job.status, 'succeeded');
    assert.equal(repeat.job.reuse, 'own');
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

  test('a crash between failing a job and refunding it does not lose the credit', async () => {
    const plan = await givePlan(1);
    // What that crash leaves: the job is already terminal, the credit still held.
    const jobId = new mongoose.Types.ObjectId();
    await UserPlan.updateOne({ _id: plan._id }, { $inc: { creditsLeft: -1 }, $push: { pendingJobs: jobId } });
    await AnalysisJob.create({
      _id: jobId, userId, idempotencyKey: 'key-halffail-1', status: 'failed', finalized: false,
      heartbeatAt: new Date(Date.now() - 10 * 60 * 1000),
      error: { code: 'INTERNAL', message: 'x', httpStatus: 500 },
      file: { publicId: 'resumes/halffail', resourceType: 'image' }
    });
    // A report written by a pipeline that was still running when the job failed.
    await ResumeAnalysis.create({ userId, planId: plan._id, jobId, resumeUrl: 'https://cdn.test/x.pdf', ...report() });

    const { service, calls } = tracked(makeService());
    await service.reapStale();
    await service.reapStale();

    assert.equal(await creditsLeft(plan), 1, 'returned once');
    assert.equal(await pending(plan), 0);
    assert.equal(await ResumeAnalysis.countDocuments({ jobId }), 0, 'a refunded job keeps no report');
    assert.deepEqual(calls.deleted, ['resumes/halffail'], 'the file is removed once');
    assert.equal((await AnalysisJob.findById(jobId)).finalized, true);
  });

  test('a job that was just failed is not re-processed before its pipeline settles', async () => {
    const plan = await givePlan(1);
    const { service, calls } = tracked(makeService({
      analyze: async () => ({ success: false, error: 'down' })
    }));
    const { job } = await service.submit({ userId, idempotencyKey: 'key-fresh-fail-1', file });
    await service.idle();
    await service.reapStale();

    assert.equal((await AnalysisJob.findById(job._id)).finalized, false, 'left for a later pass');
    assert.equal(await creditsLeft(plan), 1);
    assert.equal(calls.deleted.length, 1);
  });

  test('if recording success fails after the report is saved, the job fails cleanly', async () => {
    const plan = await givePlan(1);
    const { service, calls } = tracked(makeService());

    const original = AnalysisJob.findOneAndUpdate;
    AnalysisJob.findOneAndUpdate = function patched(filter, update, ...rest) {
      if (update?.$set?.status === 'succeeded') throw new Error('primary stepped down');
      return original.call(this, filter, update, ...rest);
    };
    let job;
    try {
      ({ job } = await service.submit({ userId, idempotencyKey: 'key-commit-fail-1', file }));
      await service.idle();
    } finally {
      AnalysisJob.findOneAndUpdate = original;
    }

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'INTERNAL');
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 0, 'no report left in history');
    assert.equal(await creditsLeft(plan), 1);
    assert.deepEqual(calls.deleted, ['resumes/1']);
  });

  test('concurrent uploads cannot exceed the queue limit', async () => {
    const plan = await givePlan(5);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { service } = tracked(makeService({
      config: { concurrency: 1, maxQueued: 2 },
      analyze: async () => { await gate; return { success: true, data: { structured: report(), raw: '{}', model: 'm' } }; }
    }));

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => service.submit({ userId, idempotencyKey: `key-admit-${i}`, file }))
    );
    const accepted = results.filter((r) => r.status === 'fulfilled').length;
    const busy = results.filter((r) => r.status === 'rejected' && /a lot of resumes/.test(r.reason.message)).length;

    assert.equal(accepted, 2);
    assert.equal(busy, 3);
    assert.equal(await creditsLeft(plan), 3, 'refused uploads were not charged');

    release();
    await service.idle();
  });

  test('an upload admitted while shutdown begins is refused and refunded', async () => {
    const plan = await givePlan(1);
    const { service, calls } = makeService();

    // Start shutting down at the exact point the old code was vulnerable:
    // after the admission check, while the job is being written.
    const original = AnalysisJob.create;
    let shuttingDown;
    AnalysisJob.create = async function patched(...args) {
      const created = await original.apply(this, args);
      shuttingDown = service.shutdown(0);
      return created;
    };
    try {
      await assert.rejects(
        service.submit({ userId, idempotencyKey: 'key-late-admit-1', file }),
        /restarting/
      );
    } finally {
      AnalysisJob.create = original;
    }
    await shuttingDown;

    const job = await AnalysisJob.findOne({ userId, idempotencyKey: 'key-late-admit-1' });
    assert.equal(job.status, 'failed');
    assert.equal(calls.analyze, 0, 'the job never started');
    assert.equal(await creditsLeft(plan), 1);
  });

  test('a file that finishes uploading after its job was failed is removed', async () => {
    const plan = await givePlan(1);
    let finishUpload;
    let finishAnalysis;
    const uploading = new Promise((resolve) => { finishUpload = resolve; });
    const analysing = new Promise((resolve) => { finishAnalysis = resolve; });
    const { service, calls } = makeService({
      uploadFile: async () => { await uploading; return { secure_url: 'https://cdn.test/late.pdf', publicId: 'resumes/late', resourceType: 'image' }; },
      analyze: async () => { await analysing; return { success: true, data: { structured: report(), raw: '{}', model: 'm' } }; }
    });

    await service.submit({ userId, idempotencyKey: 'key-late-upload-1', file });
    await new Promise((r) => setTimeout(r, 100));
    await service.shutdown(0);
    assert.deepEqual(calls.deleted, [], 'nothing to delete yet: the upload has not landed');

    // Both the upload and the model answer after the job was failed.
    finishUpload();
    finishAnalysis();
    await service.idle();
    assert.deepEqual(calls.deleted, ['resumes/late']);
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 0, 'no report was written for the failed job');
    assert.equal(await creditsLeft(plan), 1);
  });

  test('deleting an account stops its running job and leaves nothing behind', async () => {
    await givePlan(2);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { service, calls } = tracked(makeService({
      analyze: async () => { await gate; return { success: true, data: { structured: report(), raw: '{}', model: 'm' } }; }
    }));

    await service.submit({ userId, idempotencyKey: 'key-purge-1', file });
    await new Promise((r) => setTimeout(r, 100));
    await service.purgeUser(userId);
    assert.equal(await AnalysisJob.countDocuments({ userId }), 0);

    release();
    await service.idle();
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 0, 'the worker did not write a report afterwards');
    assert.equal(await AnalysisJob.countDocuments({ userId }), 0);
    assert.ok(calls.deleted.includes('resumes/1'));
  });

  test('the same file from the same account is free and reuses the saved report', async () => {
    const plan = await givePlan(1);
    const { service, calls } = tracked(makeService());

    const first = await service.submit({ userId, idempotencyKey: 'key-own-1', file });
    await service.idle();
    assert.equal(await creditsLeft(plan), 0, 'the first analysis used the only credit');

    const second = await service.submit({ userId, idempotencyKey: 'key-own-2', file });
    assert.equal(second.job.status, 'succeeded', 'complete on arrival');
    assert.equal(second.job.reuse, 'own');

    const original = await service.getForUser(first.job._id, userId);
    const repeat = await service.getForUser(second.job._id, userId);
    assert.equal(String(repeat.report._id), String(original.report._id), 'the same report, not a copy');
    assert.equal(calls.analyze, 1, 'the model ran once');
    assert.equal(calls.upload, 1, 'the file was stored once');
    assert.equal(await creditsLeft(plan), 0, 'no credit taken, and none was needed');
    assert.equal(await pending(plan), 0);
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 1, 'history has one entry');
  });

  test('the same file from another account costs a credit and reuses only the analysis', async () => {
    const { service, calls } = tracked(makeService());
    const alice = userId;
    await givePlan(1);
    const a = await service.submit({ userId: alice, idempotencyKey: 'key-shared-a', file });
    await service.idle();

    userId = new mongoose.Types.ObjectId();
    const bob = userId;
    const bobPlan = await givePlan(2);
    const b = await service.submit({ userId: bob, idempotencyKey: 'key-shared-b', file });
    assert.equal(b.job.status, 'queued', 'a normal, charged job');
    await service.idle();

    const aliceReport = (await service.getForUser(a.job._id, alice)).report;
    const { job: bobJob, report: bobReport } = await service.getForUser(b.job._id, bob);
    assert.equal(bobJob.status, 'succeeded');
    assert.equal(bobJob.reuse, 'shared');
    assert.equal(calls.analyze, 1, 'the model did not run again');
    assert.equal(await creditsLeft(bobPlan), 1, 'one credit taken');

    // The analysis is the same...
    assert.equal(bobReport.overallScore, aliceReport.overallScore);
    assert.deepEqual(bobReport.atsOptimization, aliceReport.atsOptimization);
    assert.equal(bobReport.aiModel, aliceReport.aiModel);
    // ...but the record is Bob's own, and nothing of Alice's account is in it.
    assert.notEqual(String(bobReport._id), String(aliceReport._id));
    assert.equal(String(bobReport.userId), String(bob));
    assert.equal(String(bobReport.planId), String(bobPlan._id));
    assert.equal(String(bobReport.jobId), String(b.job._id));
    assert.notEqual(bobReport.resumeUrl, aliceReport.resumeUrl, "Bob's report links Bob's own stored file");
    assert.equal(calls.upload, 2);
    assert.equal(await service.getForUser(a.job._id, bob), null, "Alice's job stays invisible to Bob");
  });

  test('a saved report is not reused after the prompt changes', async () => {
    await givePlan(2);
    const v1 = tracked(makeService({ analysisVersion: 'prompt-v1' }));
    await v1.service.submit({ userId, idempotencyKey: 'key-version-1', file });
    await v1.service.idle();

    const v2 = tracked(makeService({ analysisVersion: 'prompt-v2' }));
    const second = await v2.service.submit({ userId, idempotencyKey: 'key-version-2', file });
    assert.equal(second.job.status, 'queued');
    await v2.service.idle();

    assert.equal(v2.calls.analyze, 1, 'analysed again under the new prompt');
    assert.equal((await v2.service.getForUser(second.job._id, userId)).job.reuse, null);
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 2);
  });

  test('a different file is never served from a saved report', async () => {
    await givePlan(2);
    const { service, calls } = tracked(makeService());
    await service.submit({ userId, idempotencyKey: 'key-diff-1', file });
    await service.idle();
    await service.submit({ userId, idempotencyKey: 'key-diff-2', file: newFile() });
    await service.idle();
    assert.equal(calls.analyze, 2);
  });

  test('running out of model capacity is reported as that, and refunded', async () => {
    const plan = await givePlan(1);
    const { service } = tracked(makeService({
      analyze: async () => ({ success: false, error: 'Request failed with status code 429', reason: 'rate_limited' })
    }));
    const { job } = await service.submit({ userId, idempotencyKey: 'key-capacity-1', file });
    await service.idle();

    const { job: done } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'CAPACITY');
    assert.match(done.error.message, /capacity is used up/);
    assert.equal(done.error.httpStatus, 503);
    assert.equal(await creditsLeft(plan), 1);
  });

  test('a storage failure does not fail the analysis', async () => {
    const plan = await givePlan(1);
    const { service, calls } = tracked(makeService({
      uploadFile: async () => { throw Object.assign(new Error('Request Timeout'), { http_code: 499, name: 'TimeoutError' }); }
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-nostore-1', file });
    await service.idle();

    const { job: done, report: saved } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'succeeded', 'the user still gets the report');
    assert.equal(saved.overallScore, 69);
    assert.equal(saved.resumeUrl, null, 'saved without a link to the file');
    assert.equal(done.file.publicId, null);
    assert.equal(await creditsLeft(plan), 0, 'a delivered report is charged');
    assert.deepEqual(calls.deleted, [], 'nothing was stored, so nothing to remove');
  });

  test('the report is ready before a slow file store finishes, and the link follows', async () => {
    const plan = await givePlan(1);
    let finishUpload;
    const uploading = new Promise((resolve) => { finishUpload = resolve; });
    const { service, calls } = tracked(makeService({
      uploadFile: async () => { await uploading; return { secure_url: 'https://cdn.test/slow.pdf', publicId: 'resumes/slow', resourceType: 'image' }; }
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-slowstore-1', file });
    await new Promise((r) => setTimeout(r, 200));

    const early = await service.getForUser(job._id, userId);
    assert.equal(early.job.status, 'succeeded', 'the user has the report while the file is still uploading');
    assert.equal(early.report.overallScore, 69);
    assert.equal(early.report.fileStatus, 'pending');
    assert.equal(early.report.resumeUrl, null);
    assert.equal(await creditsLeft(plan), 0);

    finishUpload();
    await service.idle();
    const later = await service.getForUser(job._id, userId);
    assert.equal(later.report.fileStatus, 'stored');
    assert.equal(later.report.resumeUrl, 'https://cdn.test/slow.pdf');
    assert.equal(later.job.file.publicId, 'resumes/slow');
    assert.deepEqual(calls.deleted, []);
  });

  test('a file store that fails after the report was shown is recorded as failed', async () => {
    await givePlan(1);
    let failUpload;
    const uploading = new Promise((resolve, reject) => { failUpload = reject; });
    const { service } = tracked(makeService({ uploadFile: () => uploading }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-latefail-1', file });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await service.getForUser(job._id, userId)).report.fileStatus, 'pending');

    failUpload(new Error('Request Timeout'));
    await service.idle();
    const { job: done, report: saved } = await service.getForUser(job._id, userId);
    assert.equal(done.status, 'succeeded');
    assert.equal(saved.fileStatus, 'failed');
    assert.equal(saved.resumeUrl, null);
  });

  test('uploading the same file again attaches the copy that failed to store', async () => {
    const plan = await givePlan(1);
    let fail = true;
    const { service, calls } = tracked(makeService({
      uploadFile: async () => {
        calls.upload += 1;
        if (fail) throw new Error('Request Timeout');
        return { secure_url: 'https://cdn.test/second-try.pdf', publicId: 'resumes/second-try', resourceType: 'image' };
      }
    }));

    const first = await service.submit({ userId, idempotencyKey: 'key-reattach-1', file });
    await service.idle();
    assert.equal((await service.getForUser(first.job._id, userId)).report.fileStatus, 'failed');

    fail = false;
    const second = await service.submit({ userId, idempotencyKey: 'key-reattach-2', file });
    assert.equal(second.job.reuse, 'own');
    await service.idle();

    const { report: saved } = await service.getForUser(second.job._id, userId);
    assert.equal(saved.fileStatus, 'stored');
    assert.equal(saved.resumeUrl, 'https://cdn.test/second-try.pdf');
    assert.equal(calls.analyze, 1, 'the model was not asked again');
    assert.equal(await creditsLeft(plan), 0, 'and no credit was taken for the repeat');
    assert.equal(await ResumeAnalysis.countDocuments({ userId }), 1);

    // A report that already has its file is left alone.
    const uploadsBefore = calls.upload;
    await service.submit({ userId, idempotencyKey: 'key-reattach-3', file });
    await service.idle();
    assert.equal(calls.upload, uploadsBefore);
  });

  test('a report left waiting for its file by a dead process stops waiting', async () => {
    const plan = await givePlan(1);
    const stale = await ResumeAnalysis.create({
      userId, planId: plan._id, resumeUrl: null, ...report(),
      fileStatus: 'pending', fileStatusAt: new Date(Date.now() - 10 * 60 * 1000)
    });
    const fresh = await ResumeAnalysis.create({
      userId, planId: plan._id, resumeUrl: null, ...report(),
      fileStatus: 'pending', fileStatusAt: new Date()
    });

    const { service } = tracked(makeService());
    await service.reapStale();

    assert.equal((await ResumeAnalysis.findById(stale._id)).fileStatus, 'failed');
    assert.equal((await ResumeAnalysis.findById(fresh._id)).fileStatus, 'pending', 'an upload that may still be running is left alone');
  });

  test('a file that lands after its report was deleted is removed', async () => {
    await givePlan(1);
    let finishUpload;
    const uploading = new Promise((resolve) => { finishUpload = resolve; });
    const { service, calls } = tracked(makeService({
      uploadFile: async () => { await uploading; return { secure_url: 'https://cdn.test/orphan.pdf', publicId: 'resumes/orphan', resourceType: 'image' }; }
    }));

    const { job } = await service.submit({ userId, idempotencyKey: 'key-orphan-1', file });
    await new Promise((r) => setTimeout(r, 200));
    await ResumeAnalysis.deleteMany({ userId });

    finishUpload();
    await service.idle();
    assert.deepEqual(calls.deleted, ['resumes/orphan']);
    assert.equal((await service.getForUser(job._id, userId)).report, null);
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
