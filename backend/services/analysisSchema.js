/**
 * Analysis schema
 *
 * The contract between the model's JSON and what gets persisted. A reply that
 * does not satisfy it is treated as a failed model call, not as a report:
 * previously any parseable JSON (an upstream error object, scores sent as
 * strings) was coerced into an all-zero "Reject" and charged to the user.
 *
 * It also owns the scoring arithmetic. The model grades each dimension; the
 * weighted total, the verdict and the risk level are computed here so the same
 * sub-scores always produce the same headline number, whichever model answered.
 */

const { z } = require('zod');

// ─── Field coercions ─────────────────────────────────────────

const text = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() ? v.trim() : 'NA'),
  z.string()
);

const stringList = z.preprocess(
  (v) => (Array.isArray(v)
    ? v.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : []),
  z.array(z.string())
);

/** Accept 85, 85.4 and "85"; anything else is left for zod to reject. */
const toNumber = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return v;
};

// Out-of-range values are rejected rather than clamped: a model answering 850
// or -1 has not followed the rubric, and clamping would hide that.
const score = z.preprocess(toNumber, z.number().finite().min(0).max(100)).transform(Math.round);

const optionalScore = z.preprocess(
  (v) => (v === undefined || v === null || v === '' ? null : toNumber(v)),
  z.number().finite().min(0).max(100).nullable()
).transform((v) => (v === null ? null : Math.round(v)));

const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const object = (shape) => z.preprocess(asObject, z.object(shape));
const objectList = (shape) => z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((item) => item && typeof item === 'object') : []),
  z.array(z.object(shape))
);

// ─── Model output ────────────────────────────────────────────

/**
 * Extraction fields are lenient (a resume may simply have no certifications).
 * The three audit scores are required: without them there is no report.
 */
const modelOutputSchema = z.object({
  contactInformation: object({
    name: text, email: text, phone: text, location: text, linkedin: text
  }),
  summary: text,
  skills: object({ technical: stringList, soft: stringList }),
  workExperience: objectList({
    company: text,
    position: text,
    duration: text,
    responsibilities: stringList,
    achievements: stringList
  }),
  education: objectList({
    institution: text, degree: text, field: text, graduationDate: text
  }),
  certifications: stringList,

  strengths: stringList,
  recruiterScreening: object({ brutalFeedback: stringList, redFlags: stringList }),
  atsOptimization: object({
    score,
    missingKeywords: stringList,
    formattingIssues: stringList
  }),
  technicalDepth: object({
    score,
    stackRelevance: text,
    overusedBuzzwords: stringList,
    skillGaps: stringList
  }),
  impactAndOwnership: object({
    score,
    weakVerbs: stringList,
    missingMetrics: stringList,
    recommendedMetricInjections: stringList
  }),
  rubric: object({
    keywordAlignment: optionalScore,
    clarity: optionalScore,
    riskSignals: optionalScore
  })
});

// ─── Scoring ─────────────────────────────────────────────────

/** Weights from the scoring rubric in the system prompt. Must sum to 1. */
const SCORE_WEIGHTS = Object.freeze({
  impact: 0.25,
  keywordAlignment: 0.20,
  technicalDepth: 0.20,
  atsParseability: 0.15,
  clarity: 0.10,
  riskSignals: 0.10
});

/**
 * Weighted overall score. Dimensions the model did not grade are left out and
 * the remaining weights are renormalised, so a missing optional dimension
 * neither zeroes the score nor silently counts as full marks.
 *
 * @param {Object} dimensions - Dimension name -> score (0-100) or null
 * @returns {number} Integer 0-100
 */
const computeOverallScore = (dimensions) => {
  let weighted = 0;
  let weightUsed = 0;
  for (const [name, weight] of Object.entries(SCORE_WEIGHTS)) {
    const value = dimensions[name];
    if (typeof value === 'number' && Number.isFinite(value)) {
      weighted += value * weight;
      weightUsed += weight;
    }
  }
  return weightUsed > 0 ? Math.round(weighted / weightUsed) : 0;
};

const PASS_THRESHOLD = 75;
const BORDERLINE_THRESHOLD = 60;

const verdictFor = (overall) => {
  if (overall >= PASS_THRESHOLD) return 'Pass';
  if (overall >= BORDERLINE_THRESHOLD) return 'Borderline';
  return 'Reject';
};

const riskLevelFor = (overall) => {
  if (overall >= PASS_THRESHOLD) return 'Low';
  if (overall >= BORDERLINE_THRESHOLD) return 'Medium';
  return 'High';
};

// ─── Public API ──────────────────────────────────────────────

class AnalysisValidationError extends Error {
  constructor(issues) {
    super(`Model output failed validation: ${issues.join('; ')}`);
    this.name = 'AnalysisValidationError';
    this.issues = issues;
  }
}

/**
 * Validate a parsed model reply and turn it into the fields we persist.
 *
 * @param {unknown} ai - Parsed model output
 * @returns {Object} Fields ready for ResumeAnalysis
 * @throws {AnalysisValidationError} When the reply is not a usable report
 */
const buildAnalysisRecord = (ai) => {
  if (!ai || typeof ai !== 'object' || Array.isArray(ai)) {
    throw new AnalysisValidationError(['reply is not a JSON object']);
  }

  const parsed = modelOutputSchema.safeParse(ai);
  if (!parsed.success) {
    throw new AnalysisValidationError(
      parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
    );
  }

  const out = parsed.data;
  const overallScore = computeOverallScore({
    impact: out.impactAndOwnership.score,
    keywordAlignment: out.rubric.keywordAlignment,
    technicalDepth: out.technicalDepth.score,
    atsParseability: out.atsOptimization.score,
    clarity: out.rubric.clarity,
    riskSignals: out.rubric.riskSignals
  });

  return {
    ...out,
    overallScore,
    hiringRiskLevel: riskLevelFor(overallScore),
    recruiterScreening: {
      verdict: verdictFor(overallScore),
      ...out.recruiterScreening
    }
  };
};

module.exports = {
  SCORE_WEIGHTS,
  AnalysisValidationError,
  buildAnalysisRecord,
  computeOverallScore,
  verdictFor,
  riskLevelFor
};
