/**
 * Analysis job service
 *
 * Runs resume analysis in the background. The HTTP request validates the
 * upload, reserves a credit and returns a job id; a worker in this process
 * then extracts the text, calls the model and saves the report while the
 * client polls for the result.
 *
 * Why a job and not a long request: the work takes anywhere from a few seconds
 * to over a minute, depending on which model answers. Holding a browser
 * connection open that long meant client timeouts, a charge for a result the
 * user never saw, and a second charge when they retried.
 *
 * Why in-process and not a queue service: the app runs as a single instance,
 * and the upload is held in memory, so a broker would add infrastructure
 * without adding durability. State lives in MongoDB (AnalysisJob), and every
 * transition is a conditional update, so the worker can be moved behind a real
 * queue later without changing the HTTP contract.
 *
 * Failure handling, in one place:
 *  - any failed step fails the job, returns the credit and deletes the upload;
 *  - a process that dies mid-job stops heartbeating, and the reaper fails the
 *    job and returns the credit;
 *  - on shutdown, in-flight jobs get a grace period and are then failed and
 *    refunded rather than left to the reaper.
 */

const AnalysisJob = require('../models/AnalysisJob');
const ResumeAnalysis = require('../models/ResumeAnalysis');
const credits = require('./creditService');
const { toObjectId } = credits;
const { uploadPdfFromBuffer, deleteUploadedFile } = require('./uploadService');
const { extractResumeText } = require('./textExtractionService');
const { analyzeResume } = require('./aiAnalysisService');
const { capResumeText, looksLikeResume } = require('./resumeText');

const positiveInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const DEFAULTS = {
  /** Jobs processed at once. Each holds an upload in memory and a model call open. */
  concurrency: positiveInt(process.env.ANALYSIS_CONCURRENCY, 2),
  /** Jobs allowed to wait. Beyond this the upload is refused rather than buffered. */
  maxQueued: positiveInt(process.env.ANALYSIS_MAX_QUEUED, 20),
  heartbeatMs: 20 * 1000,
  /** A non-terminal job silent for this long is treated as abandoned. */
  staleMs: 3 * 60 * 1000,
  reapIntervalMs: 60 * 1000
};

/** A failure with a code the client can act on and the status it maps to. */
class JobFailure extends Error {
  constructor(code, message, httpStatus = 422) {
    super(message);
    this.name = 'JobFailure';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class ServiceBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ServiceBusyError';
  }
}

const FAILURES = {
  unreadable: () => new JobFailure('UNREADABLE', 'Failed to read text from your resume'),
  notAResume: () => new JobFailure(
    'NOT_A_RESUME',
    "This doesn't look like a resume. Upload a resume with sections such as experience, education and skills."
  ),
  analysisUnavailable: () => new JobFailure(
    'ANALYSIS_UNAVAILABLE',
    'Our AI models could not analyze your resume right now. Your credit has been refunded. Please try again later.',
    503
  ),
  storage: () => new JobFailure('STORAGE_FAILED', 'We could not store your resume. Please try again.', 502),
  interrupted: () => new JobFailure(
    'INTERRUPTED',
    'The analysis was interrupted before it finished. Your credit has been refunded. Please try again.',
    503
  ),
  internal: () => new JobFailure('INTERNAL', 'Something went wrong while analyzing your resume. No credit was used.', 500)
};

const isDuplicateKey = (error) => error?.code === 11000;

/**
 * @param {Object} overrides - Dependencies and tunables, replaceable in tests
 */
const createAnalysisJobService = (overrides = {}) => {
  const deps = {
    uploadFile: uploadPdfFromBuffer,
    deleteUpload: deleteUploadedFile,
    extractText: extractResumeText,
    analyze: analyzeResume,
    ...overrides
  };
  const config = { ...DEFAULTS, ...overrides.config };

  /** jobId -> { job, file } waiting for a worker slot */
  const waiting = [];
  /** jobId -> Promise of the running job */
  const active = new Map();
  let accepting = true;
  let reapTimer = null;

  // ─── State transitions ─────────────────────────────────────

  const touch = (jobId, set = {}) =>
    AnalysisJob.updateOne(
      { _id: jobId, status: 'processing' },
      { $set: { ...set, heartbeatAt: new Date() } }
    );

  /**
   * Fail a job, return its credit and delete its upload. The status change is
   * conditional on the job not being finished, so a job is failed (and
   * refunded) at most once even if a worker and the reaper race.
   */
  const failJob = async (jobId, failure, { fromStatuses = ['queued', 'processing'] } = {}) => {
    const job = await AnalysisJob.findOneAndUpdate(
      { _id: jobId, status: { $in: fromStatuses } },
      {
        $set: {
          status: 'failed',
          error: { code: failure.code, message: failure.message, httpStatus: failure.httpStatus },
          heartbeatAt: new Date()
        }
      },
      { new: true }
    );
    if (!job) return null;

    const refunded = await credits.refundCredit(job.userId, job._id);
    if (job.file?.publicId) {
      await deps.deleteUpload(job.file.publicId, job.file.resourceType || 'image');
    }
    console.log(`[job ${job._id}] failed: ${failure.code}${refunded ? ' (credit refunded)' : ''}`);
    return job;
  };

  // ─── The pipeline ──────────────────────────────────────────

  const runPipeline = async (job, file) => {
    const startedAt = Date.now();

    // Store the file and extract its text concurrently. Extraction reads the
    // bytes already in memory, so storage is off the critical path.
    const [uploadSettled, extractionSettled] = await Promise.allSettled([
      deps.uploadFile(file.buffer, file.name || 'resume.pdf'),
      deps.extractText(file.buffer, file.mime)
    ]);

    // Record the upload first, so a failure from here on can clean it up.
    if (uploadSettled.status === 'fulfilled') {
      const uploaded = uploadSettled.value;
      await touch(job._id, {
        'file.url': uploaded.secure_url,
        'file.publicId': uploaded.publicId,
        'file.resourceType': uploaded.resourceType
      });
    } else {
      console.error(`[job ${job._id}] storage upload failed:`, uploadSettled.reason?.message);
      throw FAILURES.storage();
    }

    if (extractionSettled.status === 'rejected') {
      console.warn(`[job ${job._id}] text extraction failed:`, extractionSettled.reason?.message);
      throw FAILURES.unreadable();
    }
    const extraction = extractionSettled.value;
    const extractMs = Date.now() - startedAt;

    const { text, truncated } = capResumeText(extraction.text);
    if (truncated) console.warn(`[job ${job._id}] resume text exceeded the cap and was cut from the tail`);

    // Refuse documents that are not resumes before paying for a model call.
    if (!looksLikeResume(text).ok) throw FAILURES.notAResume();

    await touch(job._id, { stage: 'analyzing', 'timings.extractMs': extractMs });
    const analyzeStartedAt = Date.now();
    const analysis = await deps.analyze(text);
    if (!analysis.success) {
      console.error(`[job ${job._id}] analysis failed:`, analysis.error);
      throw FAILURES.analysisUnavailable();
    }
    const analyzeMs = Date.now() - analyzeStartedAt;

    await touch(job._id, { stage: 'saving', 'timings.analyzeMs': analyzeMs });

    // Written last: nothing reaches history unless every step succeeded.
    const report = await ResumeAnalysis.create({
      userId: job.userId,
      planId: job.userPlanId,
      jobId: job._id,
      resumeUrl: uploadSettled.value.secure_url,
      ...analysis.data.structured,
      aiModel: analysis.data.model,
      textSource: extraction.source,
      raw: analysis.data.raw || null
    });

    const totalMs = Date.now() - startedAt;
    const finished = await AnalysisJob.findOneAndUpdate(
      { _id: job._id, status: 'processing' },
      {
        $set: {
          status: 'succeeded',
          stage: 'done',
          resumeAnalysisId: report._id,
          'timings.totalMs': totalMs,
          heartbeatAt: new Date()
        }
      }
    );

    if (!finished) {
      // The job was failed underneath us (shutdown or reaper) and its credit
      // already returned. Withdraw the report so the two stay consistent.
      await ResumeAnalysis.deleteOne({ _id: report._id });
      return;
    }

    await credits.settleCredit(job.userId, job._id);
    console.log(
      `[job ${job._id}] succeeded in ${totalMs}ms ` +
      `(extract ${extractMs}ms via ${extraction.source}, analyze ${analyzeMs}ms via ${analysis.data.model})`
    );
  };

  const runJob = async (job, file) => {
    const claimed = await AnalysisJob.findOneAndUpdate(
      { _id: job._id, status: 'queued' },
      { $set: { status: 'processing', stage: 'extracting', heartbeatAt: new Date() } },
      { new: true }
    );
    if (!claimed) return; // failed or taken while it waited

    const heartbeat = setInterval(() => {
      touch(claimed._id).catch(() => {});
    }, config.heartbeatMs);
    heartbeat.unref?.();

    try {
      await runPipeline(claimed, file);
    } catch (error) {
      if (!(error instanceof JobFailure)) {
        console.error(`[job ${claimed._id}] unexpected error:`, error);
      }
      await failJob(claimed._id, error instanceof JobFailure ? error : FAILURES.internal())
        .catch((failError) => console.error(`[job ${claimed._id}] could not record failure:`, failError));
    } finally {
      clearInterval(heartbeat);
    }
  };

  const pump = () => {
    while (active.size < config.concurrency && waiting.length > 0) {
      const { job, file } = waiting.shift();
      const id = String(job._id);
      const run = runJob(job, file)
        .catch((error) => console.error(`[job ${id}] worker crashed:`, error))
        .finally(() => {
          active.delete(id);
          pump();
        });
      active.set(id, run);
    }
  };

  // ─── Public API ────────────────────────────────────────────

  /**
   * Accept an upload for analysis.
   *
   * @param {Object} params
   * @param {string} params.userId
   * @param {string} params.idempotencyKey - Same key => same job, charged once
   * @param {{ buffer: Buffer, name: string, mime: string, size: number }} params.file
   * @returns {Promise<{ job: Object, created: boolean }>}
   * @throws {credits.CreditError | ServiceBusyError}
   */
  const submit = async ({ userId: rawUserId, idempotencyKey: rawKey, file }) => {
    const userId = toObjectId(rawUserId);
    const idempotencyKey = String(rawKey);

    const existing = await AnalysisJob.findOne({ userId, idempotencyKey });
    if (existing) return { job: existing, created: false };

    if (!accepting) throw new ServiceBusyError('The server is restarting. Please try again in a moment.');
    if (waiting.length >= config.maxQueued) {
      throw new ServiceBusyError('We are handling a lot of resumes right now. Please try again in a minute.');
    }

    let job;
    try {
      job = await AnalysisJob.create({
        userId,
        idempotencyKey,
        file: { name: file.name, mime: file.mime, size: file.size }
      });
    } catch (error) {
      // Two requests with the same key raced; the unique index picked a winner.
      if (isDuplicateKey(error)) {
        return { job: await AnalysisJob.findOne({ userId, idempotencyKey }), created: false };
      }
      throw error;
    }

    try {
      const reservation = await credits.reserveCredit(userId, job._id);
      job.userPlanId = reservation.userPlanId;
      await job.save();
    } catch (error) {
      // No job without a credit. Removing it also frees the key, so the same
      // upload can be retried after the user buys a plan.
      await credits.refundCredit(userId, job._id).catch(() => {});
      await AnalysisJob.deleteOne({ _id: job._id });
      throw error;
    }

    waiting.push({ job, file });
    pump();
    return { job, created: true };
  };

  /**
   * Load a job for its owner, with the report once it has one.
   * @returns {Promise<{ job: Object, report: Object | null } | null>}
   */
  const getForUser = async (jobId, userId) => {
    const job = await AnalysisJob.findOne({ _id: toObjectId(jobId), userId: toObjectId(userId) }).lean();
    if (!job) return null;
    const report = job.status === 'succeeded' && job.resumeAnalysisId
      ? await ResumeAnalysis.findById(job.resumeAnalysisId).select('-raw').lean()
      : null;
    return { job, report };
  };

  /**
   * Fail jobs whose worker has gone away, and return their credits.
   * @returns {Promise<number>} Number of jobs recovered
   */
  const reapStale = async () => {
    // Jobs waiting for a slot in this process are alive; keep them looking so.
    if (waiting.length > 0) {
      await AnalysisJob.updateMany(
        { _id: { $in: waiting.map((w) => w.job._id) }, status: 'queued' },
        { $set: { heartbeatAt: new Date() } }
      );
    }

    const cutoff = new Date(Date.now() - config.staleMs);
    const stale = await AnalysisJob.find({
      status: { $in: ['queued', 'processing'] },
      heartbeatAt: { $lt: cutoff }
    }).select('_id userId').lean();

    let recovered = 0;
    for (const { _id, userId } of stale) {
      if (active.has(String(_id)) || waiting.some((w) => String(w.job._id) === String(_id))) continue;

      // The process may have died after saving the report but before marking
      // the job done. The work is finished; complete it instead of refunding.
      const report = await ResumeAnalysis.findOne({ jobId: _id }).select('_id').lean();
      if (report) {
        const completed = await AnalysisJob.findOneAndUpdate(
          { _id, status: { $in: ['queued', 'processing'] } },
          { $set: { status: 'succeeded', stage: 'done', resumeAnalysisId: report._id, heartbeatAt: new Date() } }
        );
        if (completed) {
          await credits.settleCredit(userId, _id);
          recovered += 1;
        }
        continue;
      }

      if (await failJob(_id, FAILURES.interrupted())) recovered += 1;
    }
    if (recovered > 0) console.log(`[jobs] reaper recovered ${recovered} abandoned job(s)`);
    return recovered;
  };

  /** Start the periodic reaper. Runs once immediately to recover from a crash. */
  const start = () => {
    if (reapTimer) return;
    const run = () => reapStale().catch((error) => console.error('[jobs] reaper failed:', error));
    void run();
    reapTimer = setInterval(() => { void run(); }, config.reapIntervalMs);
    reapTimer.unref?.();
  };

  /**
   * Stop taking work and let in-flight jobs finish, up to a grace period.
   * Whatever is left is failed and refunded now, not left for the reaper.
   *
   * @param {number} graceMs - How long to wait for running jobs
   */
  const shutdown = async (graceMs = 20000) => {
    accepting = false;
    if (reapTimer) {
      clearInterval(reapTimer);
      reapTimer = null;
    }

    const abandoned = waiting.splice(0).map((w) => w.job._id);

    if (active.size > 0) {
      let timer;
      const grace = new Promise((resolve) => { timer = setTimeout(resolve, graceMs); });
      await Promise.race([Promise.allSettled(active.values()), grace]);
      clearTimeout(timer);
    }

    const unfinished = [...abandoned, ...active.keys()];
    for (const jobId of unfinished) {
      await failJob(jobId, FAILURES.interrupted())
        .catch((error) => console.error(`[job ${jobId}] could not fail on shutdown:`, error));
    }
    if (unfinished.length > 0) console.log(`[jobs] shutdown interrupted ${unfinished.length} job(s)`);
  };

  /** Resolves when nothing is queued or running. For tests. */
  const idle = async () => {
    while (active.size > 0 || waiting.length > 0) {
      await Promise.allSettled(active.values());
    }
  };

  return { submit, getForUser, reapStale, start, shutdown, idle };
};

module.exports = createAnalysisJobService();
module.exports.createAnalysisJobService = createAnalysisJobService;
module.exports.JobFailure = JobFailure;
module.exports.ServiceBusyError = ServiceBusyError;
