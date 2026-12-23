const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SCORE_WEIGHTS,
  MAX_LIST_ITEMS,
  ANALYSIS_RESPONSE_SCHEMA,
  AnalysisValidationError,
  buildAnalysisRecord,
  computeOverallScore
} = require('../services/analysisSchema');

const validReply = () => ({
  contactInformation: { name: 'Asha Rao', email: 'asha@example.com' },
  summary: 'Backend engineer.',
  skills: { technical: ['Go', 'Kafka', ''], soft: 'not a list' },
  workExperience: [{ company: 'Acme', position: 'SDE', achievementCount: 3, responsibilities: ['Ran the queue'] }, 'junk'],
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
  assert.equal(record.workExperience[0].achievementCount, 3);
  assert.equal(record.workExperience[0].responsibilities, undefined, 'echoed bullets are not stored');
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

test('assessment lists are capped, facts from the resume are not', () => {
  const reply = validReply();
  const many = Array.from({ length: 12 }, (_, i) => `item ${i}`);
  reply.strengths = many;
  reply.atsOptimization.missingKeywords = many;
  reply.skills.technical = many;
  reply.certifications = many;

  const record = buildAnalysisRecord(reply);
  assert.equal(record.strengths.length, MAX_LIST_ITEMS);
  assert.deepEqual(record.strengths, many.slice(0, MAX_LIST_ITEMS), 'the first items are kept');
  assert.equal(record.atsOptimization.missingKeywords.length, MAX_LIST_ITEMS);
  assert.equal(record.skills.technical.length, 12);
  assert.equal(record.certifications.length, 12);
});

test('achievement counts come from the number, or from bullets in older output', () => {
  const reply = validReply();
  reply.workExperience = [
    { company: 'A', achievementCount: 2 },
    { company: 'B', achievements: ['Cut p95 by 40%', '', 'Saved 30% cost'] },
    { company: 'C' },
    { company: 'D', achievementCount: -4 },
    { company: 'E', achievementCount: '3' }
  ];
  const counts = buildAnalysisRecord(reply).workExperience.map((w) => w.achievementCount);
  assert.deepEqual(counts, [2, 2, 0, 0, 3]);
});

test('the strict response schema requires every key and allows no extras, at every level', () => {
  const visit = (node, path) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, `${path} allows extra keys`);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${path} required list`);
      for (const [key, child] of Object.entries(node.properties)) visit(child, `${path}.${key}`);
    } else if (node.type === 'array') {
      visit(node.items, `${path}[]`);
    }
  };
  visit(ANALYSIS_RESPONSE_SCHEMA.schema, 'root');
});

test('a reply shaped exactly like the strict schema validates', () => {
  // Build a minimal instance from the JSON Schema itself, so the two
  // descriptions of the output cannot drift apart unnoticed.
  const instance = (node) => {
    if (node.type === 'object') return Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, instance(v)]));
    if (node.type === 'array') return [instance(node.items)];
    if (node.type === 'integer') return 70;
    return 'text';
  };
  const record = buildAnalysisRecord(instance(ANALYSIS_RESPONSE_SCHEMA.schema));
  assert.equal(record.overallScore, 70);
  assert.equal(record.workExperience[0].achievementCount, 70);
  assert.deepEqual(Object.keys(record.rubric).sort(), ['clarity', 'keywordAlignment', 'riskSignals']);
});
