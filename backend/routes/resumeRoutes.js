/**
 * Resume Routes
 *
 * All authenticated:
 *   POST /api/resume/analyze-upload — accept a resume, return a job id (202)
 *   GET  /api/resume/jobs/:id       — poll a job; carries the report when done
 *   GET  /api/resume/history        — the user's past analyses
 *
 * Analysis runs in the background (services/analysisJobService.js). The upload
 * request only validates the file, reserves a credit and creates the job.
 */

const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const fileUpload = require('express-fileupload');
const rateLimit = require('express-rate-limit');
const defaultJobs = require('../services/analysisJobService');
const { ServiceBusyError } = defaultJobs;
const { CreditError } = require('../services/creditService');
const { sniffFileType } = require('../services/fileType');
const authMiddleware = require('../middleware/authMiddleware');
const ResumeAnalysis = require('../models/ResumeAnalysis');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5MB

// Parses the multipart body into RAM. Mounted on the upload route only, and
// after authentication, so an anonymous caller cannot make the server buffer
// megabytes before being turned away.
const parseUpload = fileUpload({
  useTempFiles: false,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  abortOnLimit: true
});

// Each analysis costs a model call. Credits bound the total, this bounds the
// rate for a single account (unlimited plans included).
const analyzeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `analyze:${req.user.userId}`,
  message: { success: false, message: 'Too many analyses in a short time. Please wait a few minutes.' }
});

// Job polling is exempt from the global per-IP limit (config/middleware/
// rateLimit.js) and bounded per account here. A client polling every two
// seconds makes 300 requests in ten minutes; this allows a few jobs at once.
const pollLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 900,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `poll:${req.user.userId}`,
  message: { success: false, message: 'Too many status checks. Please wait a moment.' }
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * The key that makes a retried upload resolve to the original job. Clients
 * send one per upload attempt; a request without a valid key gets a fresh one,
 * which simply means it cannot be de-duplicated.
 */
const idempotencyKeyFor = (req) => {
  const supplied = req.get('Idempotency-Key');
  return supplied && IDEMPOTENCY_KEY.test(supplied) ? supplied : crypto.randomUUID();
};

/**
 * The polling payload. When the job has succeeded it carries the report in the
 * same shape the dashboard already reads (`data.analysis.structured`).
 */
const serializeJob = (job, report = null) => {
  const body = {
    success: job.status !== 'failed',
    jobId: job._id,
    status: job.status,
    stage: job.stage,
    // 'own' or 'shared' when the report came from a saved one, else null
    reused: job.reuse || null
  };

  if (job.status === 'failed') {
    body.code = job.error?.code || 'ANALYSIS_FAILED';
    body.message = job.error?.message || 'The analysis could not be completed.';
    body.httpStatus = job.error?.httpStatus || 422;
  }

  if (job.status === 'succeeded' && report) {
    body.message = 'Resume processed successfully';
    body.resumeAnalysisId = report._id;
    body.data = {
      analysis: { structured: report, model: report.aiModel || null },
      resumeAnalysisId: report._id
    };
    body.fileInfo = { url: report.resumeUrl, publicId: job.file?.publicId || null };
  }

  return body;
};

/**
 * Build the router around a job service. The service is a parameter so tests
 * can exercise the HTTP contract without calling storage or a model.
 *
 * @param {Object} jobs - Analysis job service
 * @returns {express.Router}
 */
const createResumeRouter = (jobs = defaultJobs) => {
  const router = express.Router();

  /**
   * Submit a resume for analysis
   * POST /api/resume/analyze-upload
   *
   * Responds 202 with a job id. Sending the same Idempotency-Key again returns
   * the same job without charging another credit.
   */
  router.post('/analyze-upload', authMiddleware, analyzeLimiter, parseUpload, async (req, res) => {
    try {
      const file = req.files?.resume;
      if (!file || Array.isArray(file)) {
        return res.status(400).json({ success: false, message: 'No resume file uploaded' });
      }

      // Decide what the file is from its bytes; file.mimetype is client-supplied.
      const fileType = sniffFileType(file.data);
      if (!fileType) {
        return res.status(400).json({
          success: false,
          message: 'Only PDF and image files (PNG, JPG) are allowed'
        });
      }

      const { job } = await jobs.submit({
        userId: req.user.userId,
        idempotencyKey: idempotencyKeyFor(req),
        file: {
          buffer: file.data,
          name: file.name || `resume.${fileType.ext}`,
          mime: fileType.mime,
          size: file.size
        }
      });

      res.set('Location', `/api/resume/jobs/${job._id}`);

      // A job can be complete on arrival: a retried upload, or a file this
      // account has analysed before. Answer with the report instead of making
      // the client poll for something that is already there.
      if (job.status === 'succeeded') {
        const found = await jobs.getForUser(job._id, req.user.userId);
        if (found?.report) return res.status(200).json(serializeJob(found.job, found.report));
      }

      return res.status(202).json(serializeJob(job));
    } catch (error) {
      if (error instanceof CreditError) {
        return res.status(403).json({ success: false, code: error.code, message: error.message });
      }
      if (error instanceof ServiceBusyError) {
        return res.status(503).set('Retry-After', '30').json({ success: false, code: 'BUSY', message: error.message });
      }
      console.error('Analyze-upload error:', error);
      // The cause is in the server log; internal error text stays off the wire.
      return res.status(500).json({
        success: false,
        message: 'Something went wrong while submitting your resume. No credit was used.'
      });
    }
  });

  /**
   * Poll an analysis job
   * GET /api/resume/jobs/:id
   */
  router.get('/jobs/:id', authMiddleware, pollLimiter, async (req, res) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(404).json({ success: false, message: 'Job not found' });
      }

      // Scoped to the caller: another user's job id is indistinguishable from a
      // missing one.
      const found = await jobs.getForUser(req.params.id, req.user.userId);
      if (!found) {
        return res.status(404).json({ success: false, message: 'Job not found' });
      }

      res.set('Cache-Control', 'no-store');
      return res.status(200).json(serializeJob(found.job, found.report));
    } catch (error) {
      console.error('Error fetching analysis job:', error);
      return res.status(500).json({ success: false, message: 'Error fetching analysis status' });
    }
  });

  /**
   * Get resume analysis history for the authenticated user
   * GET /api/resume/history
   * Returns all ResumeAnalysis records for the user, most recent first
   */
  router.get('/history', authMiddleware, async (req, res) => {
    try {
      const userId = req.user.userId;
      // Exclude `raw` (the full AI response blob) — it is debug-only and dominates
      // the payload. `.lean()` skips Mongoose document hydration for a read-only list.
      const history = await ResumeAnalysis.find({ userId })
        .select('-raw')
        .sort({ createdAt: -1 })
        .lean();
      return res.status(200).json({ success: true, data: history });
    } catch (error) {
      console.error('Error fetching resume analysis history:', error);
      return res.status(500).json({ success: false, message: 'Error fetching history' });
    }
  });

  return router;
};

module.exports = createResumeRouter();
module.exports.createResumeRouter = createResumeRouter;
