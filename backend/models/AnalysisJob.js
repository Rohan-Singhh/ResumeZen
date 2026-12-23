const mongoose = require('mongoose');

/**
 * AnalysisJob
 *
 * One resume analysis, from accepted upload to finished report. The upload
 * request only creates this document and returns its id; the work happens in
 * the background and the client polls GET /api/resume/jobs/:id.
 *
 * The document is also the idempotency record: (userId, idempotencyKey) is
 * unique, so a retried upload finds the original job instead of starting, and
 * charging for, a second one.
 */
const JOB_STATUSES = ['queued', 'processing', 'succeeded', 'failed'];
const JOB_STAGES = ['queued', 'extracting', 'analyzing', 'saving', 'done'];

/** Jobs are bookkeeping, not history. The report itself lives in ResumeAnalysis. */
const JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60;

const AnalysisJobSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAuth', required: true },
  idempotencyKey: { type: String, required: true },

  status: { type: String, enum: JOB_STATUSES, default: 'queued' },
  stage: { type: String, enum: JOB_STAGES, default: 'queued' },

  // Refreshed while a worker is alive on this job. A non-terminal job whose
  // heartbeat has gone quiet belonged to a process that died.
  heartbeatAt: { type: Date, default: Date.now },

  // SHA-256 of the uploaded bytes: the key for reusing a saved report.
  fileHash: { type: String, default: null },

  // Set when the report came from a saved one instead of a model call:
  // 'own' = this account analysed the same file before (no credit taken),
  // 'shared' = another account did (credit taken, analysis copied).
  reuse: { type: String, enum: ['own', 'shared', null], default: null },

  // The plan the credit came from. Null until a credit has been reserved.
  userPlanId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserPlan', default: null },

  file: {
    name: { type: String, default: null },
    mime: { type: String, default: null },
    size: { type: Number, default: null },
    url: { type: String, default: null },
    publicId: { type: String, default: null },
    resourceType: { type: String, default: null },
    deleted: { type: Boolean, default: false }
  },

  resumeAnalysisId: { type: mongoose.Schema.Types.ObjectId, ref: 'ResumeAnalysis', default: null },

  error: {
    code: { type: String, default: null },
    message: { type: String, default: null },
    httpStatus: { type: Number, default: null }
  },

  // False until the side effects of reaching a terminal state are known to be
  // complete: the credit refunded or settled, and for a failed job its report
  // and upload removed. The reaper finishes whatever a crash left undone.
  finalized: { type: Boolean, default: false },

  timings: {
    extractMs: { type: Number, default: null },
    analyzeMs: { type: Number, default: null },
    totalMs: { type: Number, default: null }
  }
}, { timestamps: true });

AnalysisJobSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
// The reaper's query: non-terminal jobs with a stale heartbeat
AnalysisJobSchema.index({ status: 1, heartbeatAt: 1 });
AnalysisJobSchema.index({ createdAt: 1 }, { expireAfterSeconds: JOB_RETENTION_SECONDS });

module.exports = mongoose.model('AnalysisJob', AnalysisJobSchema);
module.exports.JOB_STATUSES = JOB_STATUSES;
module.exports.JOB_STAGES = JOB_STAGES;
