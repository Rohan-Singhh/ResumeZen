/**
 * Resume Routes
 *
 * Two endpoints, both authenticated:
 *   POST /api/resume/analyze-upload — upload + text extraction + AI analysis
 *   GET  /api/resume/history        — the user's past analyses
 *
 * The previous unauthenticated helpers (/parse, /parse-url, /extract-text,
 * /analyze, /ai-analysis, /process) were removed: nothing in the app called
 * them, and they let anyone spend the project's OCR and OpenRouter quota.
 */

const express = require('express');
const router = express.Router();
const fileUpload = require('express-fileupload');
const rateLimit = require('express-rate-limit');
const { extractResumeTextFromBuffer, analyzeExtraction } = require('../services/resumeParserService');
const { uploadPdfFromBuffer, deleteUploadedFile } = require('../services/uploadService');
const { sniffFileType } = require('../services/fileType');
const authMiddleware = require('../middleware/authMiddleware');
const UserPlan = require('../models/UserPlan');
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

// Each analysis costs an OCR and a model call. Credits bound the total, this
// bounds the rate for a single account (unlimited plans included).
const analyzeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `analyze:${req.user.userId}`,
  message: { success: false, message: 'Too many analyses in a short time. Please wait a few minutes.' }
});

/**
 * Upload + Process directly from RAM
 * POST /api/resume/analyze-upload
 */
router.post('/analyze-upload', authMiddleware, analyzeLimiter, parseUpload, async (req, res) => {
  // Replaced with the real refund once a credit has been deducted, so the
  // catch-all below can return the credit for unexpected errors too.
  let refundCredit = async () => {};
  let discardUpload = async () => {};

  try {
    if (!req.files || !req.files.resume) {
      return res.status(400).json({ success: false, message: 'No resume file uploaded' });
    }

    const file = req.files.resume;
    const userId = req.user.userId;

    // Decide what the file is from its bytes; file.mimetype is client-supplied.
    const fileType = sniffFileType(file.data);
    if (!fileType) {
      return res.status(400).json({
        success: false,
        message: 'Only PDF and image files (PNG, JPG) are allowed'
      });
    }

    // 1. Verify and deduct credit BEFORE uploading to save Cloudinary storage and bandwidth
    const userPlans = await UserPlan.find({ userId, isActive: true }).populate('planId').sort({ purchasedAt: -1 });
    if (!userPlans || userPlans.length === 0) {
      return res.status(403).json({ success: false, message: 'No active plan found' });
    }

    const now = new Date();
    const candidate = userPlans.find(p =>
      p.planId && (!p.expiresAt || new Date(p.expiresAt) > now) && (p.planId.isUnlimited || p.creditsLeft > 0)
    );

    if (!candidate) {
      return res.status(403).json({ success: false, message: 'No credits remaining' });
    }

    const isUnlimited = Boolean(candidate.planId.isUnlimited);
    const planCreditCap = Number(candidate.planId.credits ?? 0);

    // Deduct credit atomically: creditsLeft must still be > 0 at write time,
    // so parallel uploads can never both consume the same last credit (the
    // old find -> modify -> save pattern allowed exactly that race).
    let userPlan = candidate;
    if (!isUnlimited) {
      userPlan = await UserPlan.findOneAndUpdate(
        {
          _id: candidate._id,
          userId,
          isActive: true,
          creditsLeft: { $gt: 0 }
        },
        { $inc: { creditsLeft: -1 } },
        { new: true }
      );
      if (!userPlan) {
        return res.status(403).json({ success: false, message: 'No credits remaining' });
      }
      console.log(`[analyze-upload] Deducted 1 credit for user ${userId}.`);
    }

    // Refund helper — every failure path below must go through this.
    // Atomic increment capped at the plan's original credit count so repeated
    // failures cannot push credits above what was purchased, and guarded so a
    // failure that refunds and then throws is not refunded a second time.
    let refunded = false;
    const refund = async (reason) => {
      if (isUnlimited || refunded) return;
      refunded = true;
      await UserPlan.updateOne(
        { _id: userPlan._id, userId, isActive: true, creditsLeft: { $lt: planCreditCap } },
        { $inc: { creditsLeft: 1 } }
      );
      console.log(`[analyze-upload] Refunded 1 credit for user ${userId}: ${reason}`);
    };
    refundCredit = refund;

    // Nothing about the analysis is client-configurable: the OCR settings and
    // the model chain are server decisions (the model override in particular
    // let a caller choose what each credit cost us).
    const options = { userId, planId: userPlan._id };
    const startedAt = Date.now();

    // 2. Upload to Cloudinary and extract the text concurrently. Extraction
    // reads the bytes we already hold, so the upload is off the critical path.
    const [uploadSettled, extractionSettled] = await Promise.allSettled([
      uploadPdfFromBuffer(file.data, file.name || 'resume.pdf'),
      extractResumeTextFromBuffer(file.data, fileType.mime)
    ]);

    if (uploadSettled.status === 'rejected') {
      await refund('Cloudinary upload failed');
      throw new Error('Cloudinary upload failed: ' + uploadSettled.reason?.message);
    }
    const uploadResult = uploadSettled.value;
    // From here on, a failure must not leave the file behind in storage.
    discardUpload = () => deleteUploadedFile(uploadResult.publicId, uploadResult.resourceType);

    if (extractionSettled.status === 'rejected' || !extractionSettled.value.success) {
      const reason = extractionSettled.status === 'rejected'
        ? extractionSettled.reason?.message
        : extractionSettled.value.error;
      console.warn(`[analyze-upload] Text extraction failed: ${reason}`);
      await refund('text extraction failed');
      await discardUpload();
      return res.status(422).json({
        success: false,
        code: 'UNREADABLE',
        message: 'Failed to read text from your resume'
      });
    }

    const extractedAt = Date.now();
    console.log(`[analyze-upload] upload+extraction ${extractedAt - startedAt}ms`);

    // 3. Analyze the extracted text
    const processResult = await analyzeExtraction(extractionSettled.value, {
      ...options,
      resumeUrl: uploadResult.secure_url
    });

    console.log(`[analyze-upload] analysis ${Date.now() - extractedAt}ms, total ${Date.now() - startedAt}ms`);

    if (!processResult.success) {
      await refund('analysis failed');
      await discardUpload();
      return res.status(422).json({
        success: false,
        code: processResult.code || 'ANALYSIS_FAILED',
        message: processResult.error || 'Failed to process resume'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Resume processed successfully',
      data: processResult.data,
      fileInfo: {
        url: uploadResult.secure_url,
        publicId: uploadResult.public_id
      },
      resumeAnalysisId: processResult.data.resumeAnalysisId || null
    });

  } catch (error) {
    console.error('Analyze-Upload error:', error);
    // e.g. analyzeExtraction throwing instead of returning success: false —
    // previously the user lost the credit in this case.
    await refundCredit('unexpected error').catch((refundError) => {
      console.error('[analyze-upload] Refund failed:', refundError);
    });
    await discardUpload();
    // The cause is in the server log; internal error text stays off the wire.
    return res.status(500).json({
      success: false,
      message: 'Something went wrong while analyzing your resume. No credit was used.'
    });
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

module.exports = router;
