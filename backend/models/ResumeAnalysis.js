const mongoose = require('mongoose');

/**
 * ResumeAnalysis
 *
 * Shape mirrors what the AI actually returns (see getAnalysisPrompt in
 * services/aiAnalysisService.js). Two groups of fields:
 *
 *  - Extraction: contactInformation, skills, workExperience, education,
 *    certifications, summary. Drives the dashboard KPIs, the health radar,
 *    and the user profile sent to POST /api/jobs/match.
 *  - Audit: overallScore, hiringRiskLevel, recruiterScreening, atsOptimization,
 *    technicalDepth, impactAndOwnership, strengths. Drives the detail report.
 *    overallScore, hiringRiskLevel and the verdict are computed on the server
 *    from the dimension scores (services/analysisSchema.js), never taken from
 *    the model.
 *
 * The legacy `analysis` subdocument is no longer written but is kept in the
 * schema so records created before the migration still deserialize.
 */
const ResumeAnalysisSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'UserAuth',
    required: true,
  },
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'UserPlan',
    required: true,
  },
  // Link to the stored copy of the file. Null when storing it failed: the
  // analysis does not depend on the copy, so the report is saved regardless.
  resumeUrl: {
    type: String,
    default: null,
  },
  // The job that produced this report. Unique, so a job can never write two
  // reports; absent on records created before analysis moved to jobs.
  jobId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AnalysisJob',
  },

  // Whether the copy of the file has been stored. The report is saved as soon
  // as the analysis is done; storing the file may still be running then.
  //   pending - the upload is in flight, the link will follow
  //   stored  - resumeUrl is set
  //   failed  - the upload gave up; the same file can be uploaded again to attach it
  // Null on reports from before this field existed (resumeUrl says it all).
  fileStatus: { type: String, enum: ['pending', 'stored', 'failed', null], default: null },
  // When fileStatus last became 'pending', to detect an upload whose process died.
  fileStatusAt: { type: Date, default: null },

  // SHA-256 of the uploaded file and the prompt version that analysed it.
  // Together they identify "the same analysis": an identical file under the
  // same prompt gets the same report, so the model need not run again.
  fileHash: { type: String, default: null },
  analysisVersion: { type: String, default: null },

  // ─── Extraction ──────────────────────────────────────────
  contactInformation: {
    name: { type: String, default: 'NA' },
    email: { type: String, default: 'NA' },
    phone: { type: String, default: 'NA' },
    location: { type: String, default: 'NA' },
    linkedin: { type: String, default: 'NA' }
  },
  skills: {
    technical: { type: [String], default: [] },
    soft: { type: [String], default: [] }
  },
  workExperience: {
    type: [
      {
        _id: false,
        company: { type: String, default: 'NA' },
        position: { type: String, default: 'NA' },
        duration: { type: String, default: 'NA' },
        // Number of bullets for the role that state a measurable result.
        achievementCount: { type: Number, default: 0, min: 0 },
        // Written by reports from before the model stopped copying bullets
        // back; kept so those records still load.
        responsibilities: { type: [String], default: undefined },
        achievements: { type: [String], default: undefined }
      }
    ],
    default: []
  },
  education: {
    type: [
      {
        _id: false,
        institution: { type: String, default: 'NA' },
        degree: { type: String, default: 'NA' },
        field: { type: String, default: 'NA' },
        graduationDate: { type: String, default: 'NA' }
      }
    ],
    default: []
  },
  certifications: { type: [String], default: [] },
  summary: { type: String, default: 'NA' },

  // ─── Audit ───────────────────────────────────────────────
  overallScore: { type: Number, default: 0, min: 0, max: 100 },
  hiringRiskLevel: {
    type: String,
    enum: ['Low', 'Medium', 'High', 'Unknown'],
    default: 'Unknown'
  },
  strengths: { type: [String], default: [] },
  recruiterScreening: {
    verdict: {
      type: String,
      enum: ['Pass', 'Borderline', 'Reject', 'Unknown'],
      default: 'Unknown'
    },
    brutalFeedback: { type: [String], default: [] },
    redFlags: { type: [String], default: [] }
  },
  atsOptimization: {
    score: { type: Number, default: 0, min: 0, max: 100 },
    missingKeywords: { type: [String], default: [] },
    formattingIssues: { type: [String], default: [] }
  },
  technicalDepth: {
    score: { type: Number, default: 0, min: 0, max: 100 },
    stackRelevance: { type: String, default: 'NA' },
    overusedBuzzwords: { type: [String], default: [] },
    skillGaps: { type: [String], default: [] }
  },
  impactAndOwnership: {
    score: { type: Number, default: 0, min: 0, max: 100 },
    weakVerbs: { type: [String], default: [] },
    missingMetrics: { type: [String], default: [] },
    recommendedMetricInjections: { type: [String], default: [] }
  },

  // Dimensions graded by the model that have no section of their own. Null on
  // records created before server-side scoring, or when a model omits one.
  rubric: {
    keywordAlignment: { type: Number, default: null, min: 0, max: 100 },
    clarity: { type: Number, default: null, min: 0, max: 100 },
    riskSignals: { type: Number, default: null, min: 0, max: 100 }
  },

  // Which model in the fallback chain produced this report
  aiModel: { type: String, default: null },

  // 'pdf-text' when read from the PDF's own text layer, 'ocr' otherwise
  textSource: { type: String, enum: ['pdf-text', 'ocr', null], default: null },

  // ─── Legacy (read-only; written by pre-migration records) ─
  analysis: {
    type: {
      _id: false,
      strengths: { type: [String], default: undefined },
      areasForImprovement: { type: [String], default: undefined },
      missingKeywords: { type: [String], default: undefined },
      keywords: { type: [String], default: undefined },
      atsScore: { type: Number, default: undefined }
    },
    default: undefined
  },

  raw: { type: mongoose.Schema.Types.Mixed }, // Store the raw AI response for debugging
  createdAt: {
    type: Date,
    default: Date.now
  }
});

// History is always read as "this user's analyses, newest first"
ResumeAnalysisSchema.index({ userId: 1, createdAt: -1 });
ResumeAnalysisSchema.index({ jobId: 1 }, { unique: true, sparse: true });
// Lookup of a saved report for an uploaded file, newest first
ResumeAnalysisSchema.index({ fileHash: 1, analysisVersion: 1, createdAt: -1 }, { sparse: true });

module.exports = mongoose.model('ResumeAnalysis', ResumeAnalysisSchema);
