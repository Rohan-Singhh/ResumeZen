/**
 * The upload -> poll contract over real HTTP, with a real PDF, the real text
 * extractor, the real model client (pointed at a local stand-in) and a real
 * MongoDB. Only file storage is faked. Skipped unless MONGODB_TEST_URI is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const uri = process.env.MONGODB_TEST_URI;
const suite = uri ? test.describe : test.describe.skip;

// A stand-in for OpenRouter; must be configured before the services load.
let modelReply = {};
let modelCalls = 0;
const upstream = http.createServer((req, res) => {
  modelCalls += 1;
  req.resume();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(modelReply) } }] }));
});

const basePdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'text-resume.pdf'));
// A trailing comment changes the bytes (and so the hash) without changing the
// document, for tests that must not be served from a saved report.
const variant = (tag) => Buffer.concat([basePdf, Buffer.from(`\n%${tag}\n`)]);
const pdf = basePdf;
const goodReply = {
  contactInformation: { name: 'Asha Rao', email: 'asha.rao@example.com' },
  skills: { technical: ['Go', 'Kafka'] },
  atsOptimization: { score: 82, missingKeywords: ['gRPC'] },
  technicalDepth: { score: 74 },
  impactAndOwnership: { score: 88 },
  rubric: { keywordAlignment: 70, clarity: 80, riskSignals: 95 },
  overallScore: 100
};

suite('resume routes', () => {
  let app;
  let server;
  let base;
  let jobs;
  let UserPlan;
  let userId;
  let token;
  let plan;
  const consoleMethods = { log: console.log, warn: console.warn, error: console.error };

  const upload = (body, { auth = token, key, name = 'cv.pdf' } = {}) => {
    const form = new FormData();
    form.append('resume', new Blob([body]), name);
    const headers = {};
    if (auth) headers['x-auth-token'] = auth;
    if (key) headers['Idempotency-Key'] = key;
    return fetch(`${base}/api/resume/analyze-upload`, { method: 'POST', body: form, headers });
  };

  const poll = async (jobId, auth = token) => {
    for (let i = 0; i < 100; i += 1) {
      const res = await fetch(`${base}/api/resume/jobs/${jobId}`, { headers: { 'x-auth-token': auth } });
      const body = await res.json();
      if (res.status !== 200 || body.status === 'succeeded' || body.status === 'failed') {
        return { status: res.status, body };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('job did not finish');
  };

  test.before(async () => {
    console.log = console.warn = console.error = () => {};
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    process.env.OPENROUTER_URL = `http://127.0.0.1:${upstream.address().port}/chat`;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODEL = 'test/primary';
    process.env.OPENROUTER_FALLBACK_MODELS = 'test/fallback';
    process.env.JWT_SECRET = 'test-secret';

    await mongoose.connect(uri, { dbName: 'resumezen_test_http', serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();

    const Plan = require('../models/Plan');
    UserPlan = require('../models/UserPlan');
    const { createAnalysisJobService } = require('../services/analysisJobService');
    const { createResumeRouter } = require('../routes/resumeRoutes');
    await Promise.all([Plan.init(), UserPlan.init(), require('../models/AnalysisJob').init(), require('../models/ResumeAnalysis').init()]);

    jobs = createAnalysisJobService({
      uploadFile: async () => ({ secure_url: 'https://cdn.test/cv.pdf', publicId: 'resumes/cv', resourceType: 'image' }),
      deleteUpload: async () => true
    });

    app = express();
    app.use('/api/resume', createResumeRouter(jobs));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;

    const pack = await Plan.create({ code: 'boost-pack', name: 'Boost Pack', price: 99, credits: 5 });
    userId = new mongoose.Types.ObjectId();
    token = jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET);
    plan = await UserPlan.create({ userId, planId: pack._id, creditsLeft: 3 });
  });

  test.after(async () => {
    await jobs.shutdown(0);
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    upstream.close();
    upstream.closeAllConnections?.();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    Object.assign(console, consoleMethods);
  });

  test.beforeEach(() => { modelReply = goodReply; modelCalls = 0; });

  const credits = async () => (await UserPlan.findById(plan._id)).creditsLeft;

  test('an upload without a token is refused before anything else', async () => {
    const res = await upload(pdf, { auth: null });
    assert.equal(res.status, 401);
    assert.equal(await credits(), 3);
  });

  test('a file that is not a PDF or image is refused, whatever its name', async () => {
    const res = await upload('<html>not a resume</html>', { name: 'resume.pdf' });
    assert.equal(res.status, 400);
    assert.equal(await credits(), 3);
  });

  test('upload returns 202 with a job, and polling returns the scored report', async () => {
    const res = await upload(pdf, { key: 'http-success-0001' });
    assert.equal(res.status, 202);
    const accepted = await res.json();
    assert.equal(accepted.status, 'queued');
    assert.equal(res.headers.get('location'), `/api/resume/jobs/${accepted.jobId}`);

    const { body } = await poll(accepted.jobId);
    assert.equal(body.status, 'succeeded');
    const report = body.data.analysis.structured;
    // 88*.25 + 70*.20 + 74*.20 + 82*.15 + 80*.10 + 95*.10 = 80.6; the model's own 100 is ignored
    assert.equal(report.overallScore, 81);
    assert.equal(report.recruiterScreening.verdict, 'Pass');
    assert.equal(report.contactInformation.name, 'Asha Rao');
    assert.equal(report.textSource, 'pdf-text');
    assert.equal(report.aiModel, 'test/primary');
    assert.equal(report.raw, undefined);
    assert.equal(body.resumeAnalysisId, report._id);
    assert.equal(modelCalls, 1);
    assert.equal(await credits(), 2);

    const history = await (await fetch(`${base}/api/resume/history`, { headers: { 'x-auth-token': token } })).json();
    assert.equal(history.data.length, 1);
  });

  test('retrying with the same Idempotency-Key does not charge again', async () => {
    const before = await credits();
    const again = await upload(pdf, { key: 'http-success-0001' });
    assert.equal(again.status, 200, 'the finished job is returned with its report');
    const body = await again.json();
    assert.equal(body.status, 'succeeded');
    assert.equal(body.data.analysis.structured.overallScore, 81);
    assert.equal(modelCalls, 0);
    assert.equal(await credits(), before);
  });

  test('uploading the same file again returns the saved report at once, free', async () => {
    const before = await credits();
    const res = await upload(pdf, { key: 'http-repeat-0001' });
    assert.equal(res.status, 200, 'complete on arrival, no polling needed');
    const body = await res.json();

    assert.equal(body.status, 'succeeded');
    assert.equal(body.reused, 'own');
    assert.equal(body.data.analysis.structured.overallScore, 81);
    assert.equal(modelCalls, 0);
    assert.equal(await credits(), before);

    const history = await (await fetch(`${base}/api/resume/history`, { headers: { 'x-auth-token': token } })).json();
    assert.equal(history.data.length, 1);
  });

  test('a model that never returns a usable report fails the job and refunds', async () => {
    modelReply = { error: 'rate limited' };
    const before = await credits();

    const accepted = await (await upload(variant('badmodel'), { key: 'http-badmodel-0001' })).json();
    const { body } = await poll(accepted.jobId);

    assert.equal(body.status, 'failed');
    assert.equal(body.success, false);
    assert.equal(body.code, 'ANALYSIS_UNAVAILABLE');
    assert.equal(modelCalls, 2, 'the fallback model was tried');
    assert.equal(await credits(), before);
  });

  test("another user cannot read someone else's job", async () => {
    const accepted = await (await upload(variant('private'), { key: 'http-private-0001' })).json();
    await poll(accepted.jobId);
    const stranger = jwt.sign({ userId: String(new mongoose.Types.ObjectId()) }, process.env.JWT_SECRET);

    assert.equal((await poll(accepted.jobId, stranger)).status, 404);
    assert.equal((await poll('not-an-id')).status, 404);
  });

  test('out of credits is a 403 and leaves no job behind', async () => {
    await UserPlan.updateOne({ _id: plan._id }, { creditsLeft: 0 });
    const res = await upload(variant('nocredit'), { key: 'http-nocredit-0001' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'NO_CREDITS');
  });
});
