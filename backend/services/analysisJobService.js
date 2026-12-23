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
 *
 * The stored copy of the file is deliberately not part of that: the report is
 * saved and shown as soon as the analysis is done, and the file is attached
 * to it when its upload lands (`fileStatus` on the report says where that is).
 *
 * Reaching a terminal status and performing its side effects (refund, cleanup)
 * are separate writes, so a crash can land between them. Every side effect is
 * idempotent and a job stays `finalized: false` until they are confirmed; the
 * reaper repeats them for any terminal job that is not finalized.
 */

const AnalysisJob = require('../models/AnalysisJob');
const ResumeAnalysis = require('../models/ResumeAnalysis');
const credits = require('./creditService');
const { toObjectId } = credits;
const { uploadPdfFromBuffer, deleteUploadedFile } = require('./uploadService');
const { extractResumeText } = require('./textExtractionService');
const crypto = require('node:crypto');
const { analyzeResume, ANALYSIS_VERSION } = require('./aiAnalysisService');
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
  reapIntervalMs: 60 * 1000,
  /**
   * How long after a job turns terminal the reaper re-checks its side effects.
   * Long enough for a pipeline that was still running in this process to
   * notice and withdraw whatever it wrote.
   */
  finalizeAfterMs: 30 * 1000,
  /**
   * A report still waiting for its file after this long belonged to a process
   * that died mid-upload. Well above the longest an upload can take (three
   * attempts of twenty seconds).
   */
  filePendingMs: 5 * 60 * 1000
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
  capacity: () => new JobFailure(
    'CAPACITY',
    "Today's free analysis capacity is used up. Your credit has been refunded. Please try again in a little while.",
    503
  ),
  interrupted: () => new JobFailure(
    'INTERRUPTED',
    'The analysis was interrupted before it finished. Your credit has been refunded. Please try again.',
    503
  ),
  internal: () => new JobFailure('INTERNAL', 'Something went wrong while analyzing your resume. No credit was used.', 500)
};

const isDuplicateKey = (error) => error?.code === 11000;

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * What makes up "the analysis" in a report: everything derived from the file
 * and nothing that belongs to an account (owner, plan, job, file link).
 */
const ANALYSIS_FIELDS = [
  'contactInformation', 'summary', 'skills', 'workExperience', 'education', 'certifications',
  'strengths', 'recruiterScreening', 'atsOptimization', 'technicalDepth', 'impactAndOwnership',
  'rubric', 'overallScore', 'hiringRiskLevel', 'aiModel', 'textSource'
];

const pickAnalysis = (report) =>
  Object.fromEntries(ANALYSIS_FIELDS.filter((key) => report[key] !== undefined).map((key) => [key, report[key]]));

const RESTARTING = 'The server is restarting. Please try again in a moment.';

/**
 * @param {Object} overrides - Dependencies and tunables, replaceable in tests
 */
const createAnalysisJobService = (overrides = {}) => {
  const deps = {
    uploadFile: uploadPdfFromBuffer,
    deleteUpload: deleteUploadedFile,
    extractText: extractResumeText,
    analyze: analyzeResume,
    analysisVersion: ANALYSIS_VERSION,
    ...overrides
  };
  const config = { ...DEFAULTS, ...overrides.config };

  /** jobId -> { job, file } waiting for a worker slot */
  const waiting = [];
  /** jobId -> Promise of the running job */
  const active = new Map();
  /** File uploads still in flight, including ones whose job has already failed. */
  const cleanups = new Set();
  const trackCleanup = (promise) => {
    cleanups.add(promise);
    promise.finally(() => cleanups.delete(promise));
  };
  let accepting = true;
  /** Uploads past the admission check but not yet in `waiting`. */
  let admitting = 0;
  let reapTimer = null;

  // ─── State transitions ─────────────────────────────────────

  const touch = (jobId, set = {}) =>
    AnalysisJob.updateOne(
      { _id: jobId, status: 'processing' },
      { $set: { ...set, heartbeatAt: new Date() } }
    );

  /**
   * Undo what a failed job may have left behind: the reserved credit, a saved
   * report, the stored file. Each step is idempotent, so this is safe to run
   * again after a crash or alongside a pipeline that is still winding down.
   *
   * @returns {Promise<boolean>} True if this call returned a credit
   */
  const cleanUpFailed = async (job) => {
    const refunded = await credits.refundCredit(job.userId, job._id);
    await ResumeAnalysis.deleteOne({ jobId: job._id });
    if (job.file?.publicId && !job.file.deleted) {
      const deleted = await deps.deleteUpload(job.file.publicId, job.file.resourceType || 'image');
      if (deleted) await AnalysisJob.updateOne({ _id: job._id }, { $set: { 'file.deleted': true } });
    }
    return refunded;
  };

  /**
   * Fail a job, return its credit and remove its report and upload. The status
   * change is conditional on the job not being finished, so a job is failed at
   * most once even if a worker and the reaper race.
   *
   * The job is left `finalized: false` on purpose. If this process dies before
   * the cleanup completes, or a pipeline in flight writes a report after it,
   * the reaper's later pass repeats the cleanup and only then finalizes.
   */
  const failJob = async (jobId, failure) => {
    const job = await AnalysisJob.findOneAndUpdate(
      { _id: jobId, status: { $in: ['queued', 'processing'] } },
      {
        $set: {
          status: 'failed',
          finalized: false,
          error: { code: failure.code, message: failure.message, httpStatus: failure.httpStatus },
          heartbeatAt: new Date()
        }
      },
      { new: true }
    );
    if (!job) return null;

    const refunded = await cleanUpFailed(job);
    console.log(`[job ${job._id}] failed: ${failure.code}${refunded ? ' (credit refunded)' : ''}`);
    return job;
  };

  /** Thrown inside the pipeline when the job was failed or removed underneath it. */
  const abandoned = () => new JobFailure('ABANDONED', 'The job is no longer active.', 503);

  /**
   * Record progress, and confirm the job is still ours to work on. A job that
   * was failed (shutdown, reaper) or deleted (account removal) matches nothing.
   */
  const advance = async (jobId, set) => {
    const result = await touch(jobId, set);
    if (result.matchedCount !== 1) throw abandoned();
  };

  // ─── The pipeline ──────────────────────────────────────────

  // ─── File storage ──────────────────────────────────────────

  /**
   * Store the uploaded file and record it on its job.
   *
   * The file is recorded on the job the moment it lands, so that whatever
   * fails the job afterwards knows to remove it. If the job has already
   * failed or been removed by then, nobody else knows about the file, so it
   * is removed here. Never rejects.
   *
   * @returns {Promise<Object|null>} The stored file, or null if there is none
   */
  const storeFile = (job, file) => {
    const task = (async () => {
      let stored;
      try {
        stored = await deps.uploadFile(file.buffer, file.name || 'resume.pdf');
      } catch (error) {
        console.error(`[job ${job._id}] could not store the file:`, error?.message || error);
        return null;
      }

      let recorded = false;
      try {
        const result = await AnalysisJob.updateOne(
          { _id: job._id, status: { $in: ['processing', 'succeeded'] } },
          {
            $set: {
              'file.url': stored.secure_url,
              'file.publicId': stored.publicId,
              'file.resourceType': stored.resourceType
            }
          }
        );
        recorded = result.matchedCount === 1;
      } catch (error) {
        console.error(`[job ${job._id}] could not record the stored file:`, error.message);
      }
      if (recorded) return stored;

      console.warn(`[job ${job._id}] removing a file stored after the job ended`);
      await deps.deleteUpload(stored.publicId, stored.resourceType || 'image');
      return null;
    })();
    // Nothing on the request path waits for this; keep a handle for shutdown.
    trackCleanup(task);
    return task;
  };

  /**
   * Finish a report that was saved while its file was still uploading: add
   * the link, or record that there will not be one. If the report has gone in
   * the meantime, the file has no owner and is removed.
   */
  const attachFile = async (reportId, stored) => {
    if (!stored) {
      await ResumeAnalysis.updateOne({ _id: reportId, fileStatus: 'pending' }, { $set: { fileStatus: 'failed' } });
      return;
    }
    const attached = await ResumeAnalysis.updateOne(
      { _id: reportId, fileStatus: 'pending' },
      { $set: { resumeUrl: stored.secure_url, fileStatus: 'stored' } }
    );
    if (attached.matchedCount !== 1) {
      await deps.deleteUpload(stored.publicId, stored.resourceType || 'image');
    }
  };

  /** Run a file task in the background, logging instead of rejecting. */
  const inBackground = (promise, what) => {
    trackCleanup(promise.catch((error) => console.error(`[jobs] ${what} failed:`, error)));
  };

  /** Use the analysis of a report already saved for an identical file. */
  const reuseSaved = async (job, saved) => {
    await advance(job._id, { stage: 'saving', reuse: 'shared' });
    return { analysisFields: pickAnalysis(saved), extractMs: 0, analyzeMs: 0, source: 'a saved report' };
  };

  /** Check the extracted text and run it through the model chain. */
  const analyzeFresh = async (job, extractionSettled, startedAt) => {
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

    await advance(job._id, { stage: 'analyzing', 'timings.extractMs': extractMs });
    const analyzeStartedAt = Date.now();
    const analysis = await deps.analyze(text);
    if (!analysis.success) {
      console.error(`[job ${job._id}] analysis failed:`, analysis.error);
      // Every model saying "rate limited" is not a fault; say so plainly.
      throw analysis.reason === 'rate_limited' ? FAILURES.capacity() : FAILURES.analysisUnavailable();
    }
    const analyzeMs = Date.now() - analyzeStartedAt;

    await advance(job._id, { stage: 'saving', 'timings.analyzeMs': analyzeMs });
    return {
      analysisFields: {
        ...analysis.data.structured,
        aiModel: analysis.data.model,
        textSource: extraction.source,
        raw: analysis.data.raw || null
      },
      extractMs,
      analyzeMs,
      source: `${analysis.data.model}, text via ${extraction.source}`
    };
  };

  const runPipeline = async (job, file) => {
    const startedAt = Date.now();

    // An identical file already analysed under the current prompt, by any
    // account. The bytes are the same, so the analysis is too: copy it rather
    // than spend a model call. Only the analysis is copied, never the other
    // account's record or file link; this account still stores its own file.
    const saved = job.fileHash
      ? await ResumeAnalysis.findOne({ fileHash: job.fileHash, analysisVersion: deps.analysisVersion })
        .sort({ createdAt: -1 }).select(ANALYSIS_FIELDS.join(' ')).lean()
      : null;

    // Storing the file runs alongside everything else and nothing waits for
    // it: the report is what the user paid for, and the stored copy is only a
    // link back to the file. If the file has landed by the time the analysis
    // is done, the report is saved with its link. If not, the report is saved
    // and shown now, and the link is attached when the upload finishes.
    const upload = { settled: false, stored: null };
    const uploading = storeFile(job, file).then((stored) => {
      upload.settled = true;
      upload.stored = stored;
      return stored;
    });

    let outcome;
    if (saved) {
      outcome = await reuseSaved(job, saved);
    } else {
      const [extractionSettled] = await Promise.allSettled([deps.extractText(file.buffer, file.mime)]);
      outcome = await analyzeFresh(job, extractionSettled, startedAt);
    }
    const { analysisFields, extractMs, analyzeMs, source } = outcome;

    // Decided once, here: the upload may land between now and the write.
    const fileLanded = upload.settled;
    const storedNow = fileLanded ? upload.stored : null;
    let fileStatus = 'pending';
    if (fileLanded) fileStatus = storedNow ? 'stored' : 'failed';

    // Written last: nothing reaches history unless every step succeeded.
    const report = await ResumeAnalysis.create({
      userId: job.userId,
      planId: job.userPlanId,
      jobId: job._id,
      resumeUrl: storedNow ? storedNow.secure_url : null,
      fileStatus,
      fileStatusAt: fileStatus === 'pending' ? new Date() : null,
      fileHash: job.fileHash,
      analysisVersion: deps.analysisVersion,
      ...analysisFields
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
      // The job was failed or removed underneath us and its credit already
      // returned. Withdraw the report and the file so nothing is left over.
      // A file still uploading finds the job gone when it lands and removes
      // itself (see storeFile).
      await ResumeAnalysis.deleteOne({ _id: report._id });
      if (storedNow) await deps.deleteUpload(storedNow.publicId, storedNow.resourceType || 'image');
      return;
    }

    await credits.settleCredit(job.userId, job._id);
    await AnalysisJob.updateOne({ _id: job._id }, { $set: { finalized: true } });

    if (!fileLanded) {
      inBackground(uploading.then((stored) => attachFile(report._id, stored)), `attaching the file to report ${report._id}`);
    }
    console.log(
      `[job ${job._id}] succeeded in ${totalMs}ms (extract ${extractMs}ms, analyze ${analyzeMs}ms, from ${source}, file ${fileStatus})`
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
      // If the error struck after the report was saved, failing the job also
      // removes that report: a refunded job never keeps its output.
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
   * A saved report whose file was never stored gets it from this upload of
   * the same bytes. Claiming the report first (pending, conditionally) means
   * two repeat uploads cannot both store a copy.
   */
  const attachMissingFile = (job, report, file) => {
    if (report.resumeUrl || report.fileStatus === 'pending') return;
    inBackground((async () => {
      const claimed = await ResumeAnalysis.updateOne(
        { _id: report._id, resumeUrl: null, fileStatus: { $ne: 'pending' } },
        { $set: { fileStatus: 'pending', fileStatusAt: new Date() } }
      );
      if (claimed.modifiedCount !== 1) return;
      await attachFile(report._id, await storeFile(job, file));
    })(), `storing the missing file for report ${report._id}`);
  };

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

    const fileHash = sha256(file.buffer);

    // This account has already analysed these exact bytes under the current
    // prompt. Point a finished job at that report: no credit, no model call,
    // no second copy in history.
    const own = await ResumeAnalysis.findOne({ userId, fileHash, analysisVersion: deps.analysisVersion })
      .sort({ createdAt: -1 }).select('_id resumeUrl fileStatus').lean();
    if (own) {
      try {
        const job = await AnalysisJob.create({
          userId,
          idempotencyKey,
          fileHash,
          reuse: 'own',
          status: 'succeeded',
          stage: 'done',
          finalized: true,
          resumeAnalysisId: own._id,
          file: { name: file.name, mime: file.mime, size: file.size }
        });
        console.log(`[job ${job._id}] reused this account's saved report ${own._id}; no credit taken`);
        attachMissingFile(job, own, file);
        return { job, created: true };
      } catch (error) {
        if (isDuplicateKey(error)) {
          return { job: await AnalysisJob.findOne({ userId, idempotencyKey }), created: false };
        }
        throw error;
      }
    }

    if (!accepting) throw new ServiceBusyError(RESTARTING);
    // The check and the increment run with no await between them, so
    // concurrent uploads cannot all pass and buffer more files than allowed.
    if (waiting.length + admitting >= config.maxQueued) {
      throw new ServiceBusyError('We are handling a lot of resumes right now. Please try again in a minute.');
    }

    admitting += 1;
    try {
      return await admit({ userId, idempotencyKey, file, fileHash });
    } finally {
      admitting -= 1;
    }
  };

  const admit = async ({ userId, idempotencyKey, file, fileHash }) => {
    // Fail fast: an account with nothing to spend is refused here, before a
    // job exists. This is only a look at the balance. The credit itself is
    // still taken after the job is created, so that a credit is never taken
    // without a record of what it paid for.
    const spendable = await credits.findSpendablePlans(userId);

    let job;
    try {
      job = await AnalysisJob.create({
        userId,
        idempotencyKey,
        fileHash,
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
      const reservation = await credits.reserveCredit(userId, job._id, spendable);
      job.userPlanId = reservation.userPlanId;
      await job.save();
    } catch (error) {
      // No job without a credit. Removing it also frees the key, so the same
      // upload can be retried after the user buys a plan.
      await credits.refundCredit(userId, job._id).catch(() => {});
      await AnalysisJob.deleteOne({ _id: job._id });
      throw error;
    }

    // Shutdown may have begun while the writes above were in flight. Its sweep
    // of the queue has already run, so this job must not be started.
    if (!accepting) {
      await failJob(job._id, FAILURES.interrupted());
      throw new ServiceBusyError(RESTARTING);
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
          await AnalysisJob.updateOne({ _id }, { $set: { finalized: true } });
          recovered += 1;
        }
        continue;
      }

      if (await failJob(_id, FAILURES.interrupted())) recovered += 1;
    }
    if (recovered > 0) console.log(`[jobs] reaper recovered ${recovered} abandoned job(s)`);

    await finalizeTerminal();
    return recovered;
  };

  /**
   * Confirm the side effects of jobs that reached a terminal state. Covers a
   * process that died between marking a job failed and refunding it, and a
   * pipeline that saved a report just after its job was failed.
   */
  const finalizeTerminal = async () => {
    const settledBefore = new Date(Date.now() - config.finalizeAfterMs);
    const pending = await AnalysisJob.find({
      status: { $in: ['succeeded', 'failed'] },
      finalized: false,
      heartbeatAt: { $lt: settledBefore }
    }).lean();

    for (const job of pending) {
      if (active.has(String(job._id))) continue;
      if (job.status === 'failed') {
        const refunded = await cleanUpFailed(job);
        if (refunded) console.log(`[job ${job._id}] reaper returned a credit left behind by a crash`);
      } else {
        await credits.settleCredit(job.userId, job._id);
      }
      await AnalysisJob.updateOne({ _id: job._id }, { $set: { finalized: true } });
    }

    // A report still waiting for its file long after any upload could have
    // finished: the process storing it died. Stop the spinner; the same file
    // can be uploaded again to attach it.
    await ResumeAnalysis.updateMany(
      { fileStatus: 'pending', fileStatusAt: { $lt: new Date(Date.now() - config.filePendingMs) } },
      { $set: { fileStatus: 'failed' } }
    );
  };

  /**
   * Remove every trace of a user's jobs, for account deletion. In-flight jobs
   * are failed first; their pipelines then find the job gone and withdraw any
   * report or file they produce.
   *
   * @param {string} rawUserId
   */
  const purgeUser = async (rawUserId) => {
    const userId = toObjectId(rawUserId);
    const inFlight = await AnalysisJob.find({ userId, status: { $in: ['queued', 'processing'] } })
      .select('_id').lean();
    for (const { _id } of inFlight) {
      await failJob(_id, FAILURES.interrupted());
    }

    // Failed jobs that were never cleaned up still own a file in storage.
    const unfinished = await AnalysisJob.find({ userId, status: 'failed', finalized: false }).lean();
    for (const job of unfinished) {
      await cleanUpFailed(job);
    }

    await AnalysisJob.deleteMany({ userId });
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

    // Running jobs and file uploads still in flight share one grace period.
    if (active.size > 0 || cleanups.size > 0) {
      let timer;
      const grace = new Promise((resolve) => { timer = setTimeout(resolve, graceMs); });
      await Promise.race([Promise.allSettled([...active.values(), ...cleanups]), grace]);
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
    while (active.size > 0 || waiting.length > 0 || cleanups.size > 0) {
      await Promise.allSettled([...active.values(), ...cleanups]);
    }
  };

  return { submit, getForUser, purgeUser, reapStale, start, shutdown, idle };
};

module.exports = createAnalysisJobService();
module.exports.createAnalysisJobService = createAnalysisJobService;
module.exports.JobFailure = JobFailure;
module.exports.ServiceBusyError = ServiceBusyError;
