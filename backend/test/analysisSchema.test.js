const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SCORE_WEIGHTS,
  AnalysisValidationError,
  buildAnalysisRecord,
  computeOverallScore
} = require('../services/analysisSchema');

const validReply = () => ({
  contactInformation: { name: 'Asha Rao', email: 'asha@example.com' },
  summary: 'Backend engineer.',
  skills: { technical: ['Go', 'Kafka', ''], soft: 'not a list' },
  workExperience: [{ company: 'Acme', position: 'SDE', responsibilities: ['Ran the queue'] }, 'junk'],
  education: [{ institution: 'VIT', degree: 'B.Tech' }],
  certifications: [],
  strengths: ['Quantified impact'],
  recruiterScreening: { brutalFeedback: ['No scale numbers'], redFlags: [] },
  atsOptimization: { score: 70, missingKeywords: ['gRPC'], formattingIssues: [] },
  technicalDepth: { score: '80', stackRelevance: 'Relevant', overusedBuzzwords: [], skillGaps: [] },
  impactAndOwnership: { score: 60.4, weakVerbs: ['Helped'], missingMetrics: [], recommendedMetricInjections: [] },
  rubric: { keywordAlignment: 50, clarity: 90, riskSignals: 100 }
});

test('weights sum to 1', () => {
  const total = Object.values(SCORE_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
});

test('a valid reply becomes a record with a server-computed score', () => {
  const record = buildAnalysisRecord(validReply());
  // 60*.25 + 50*.20 + 80*.20 + 70*.15 + 90*.10 + 100*.10 = 70.5
  assert.equal(record.overallScore, 71);
  assert.equal(record.recruiterScreening.verdict, 'Borderline');
  assert.equal(record.hiringRiskLevel, 'Medium');
  assert.equal(record.technicalDepth.score, 80, 'numeric strings are accepted');
  assert.equal(record.impactAndOwnership.score, 60, 'scores are rounded');
  assert.deepEqual(record.skills, { technical: ['Go', 'Kafka'], soft: [] });
  assert.equal(record.workExperience.length, 1);
  assert.equal(record.workExperience[0].duration, 'NA');
  assert.equal(record.contactInformation.phone, 'NA');
});

test('the model cannot set the headline score, verdict or risk level', () => {
  const reply = validReply();
  reply.overallScore = 100;
  reply.hiringRiskLevel = 'Low';
  reply.recruiterScreening.verdict = 'Pass';
  const record = buildAnalysisRecord(reply);
  assert.equal(record.overallScore, 71);
  assert.equal(record.recruiterScreening.verdict, 'Borderline');
  assert.equal(record.hiringRiskLevel, 'Medium');
});

test('missing optional dimensions renormalise instead of zeroing', () => {
  const reply = validReply();
  delete reply.rubric;
  const record = buildAnalysisRecord(reply);
  // (60*.25 + 80*.20 + 70*.15) / .60 = 69.17
  assert.equal(record.overallScore, 69);
  assert.deepEqual(record.rubric, { keywordAlignment: null, clarity: null, riskSignals: null });
});

test('replies that are not a report are rejected, not scored as zero', () => {
  const cases = [
    { error: 'rate limited' },
    [],
    null,
    'text',
    { ...validReply(), atsOptimization: { score: 'high' } },
    { ...validReply(), technicalDepth: { score: 850 } },
    { ...validReply(), impactAndOwnership: {} }
  ];
  for (const reply of cases) {
    assert.throws(() => buildAnalysisRecord(reply), AnalysisValidationError, JSON.stringify(reply));
  }
});

test('computeOverallScore with nothing graded is 0', () => {
  assert.equal(computeOverallScore({}), 0);
});
