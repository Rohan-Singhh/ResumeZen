const test = require('node:test');
const assert = require('node:assert/strict');

process.env.CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'test';
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || 'test';
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || 'test';
const { withUploadRetry, isRetryableUploadError } = require('../services/uploadService');

const timeoutError = () => ({ message: 'Request Timeout', http_code: 499, name: 'TimeoutError' });
const quiet = async (fn) => {
  const { warn } = console;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};
const noSleep = async () => {};

test('a timed-out upload is retried and can succeed', async () => {
  let calls = 0;
  const result = await quiet(() => withUploadRetry(async () => {
    calls += 1;
    if (calls === 1) throw timeoutError();
    return { publicId: 'resumes/ok' };
  }, { sleep: noSleep }));

  assert.equal(calls, 2);
  assert.deepEqual(result, { publicId: 'resumes/ok' });
});

test('it gives up after three attempts and reports the last error', async () => {
  let calls = 0;
  await assert.rejects(
    quiet(() => withUploadRetry(async () => { calls += 1; throw timeoutError(); }, { sleep: noSleep })),
    (error) => error.http_code === 499
  );
  assert.equal(calls, 3, 'three attempts in all');
});

test('an error that will not change on retry is not retried', async () => {
  let calls = 0;
  await assert.rejects(
    withUploadRetry(async () => { calls += 1; throw { message: 'Invalid API key', http_code: 401 }; }, { sleep: noSleep }),
    (error) => error.http_code === 401
  );
  assert.equal(calls, 1);
});

test('which failures count as transient', () => {
  assert.equal(isRetryableUploadError(timeoutError()), true);
  assert.equal(isRetryableUploadError({ http_code: 503 }), true);
  assert.equal(isRetryableUploadError({ code: 'ECONNRESET' }), true);
  assert.equal(isRetryableUploadError({ http_code: 400, message: 'Invalid image file' }), false);
  assert.equal(isRetryableUploadError({ http_code: 401 }), false);
  assert.equal(isRetryableUploadError(null), false);
});

test('the wait grows between attempts', async () => {
  const waits = [];
  await assert.rejects(quiet(() => withUploadRetry(
    async () => { throw timeoutError(); },
    { delayMs: 100, sleep: async (ms) => { waits.push(ms); } }
  )));
  assert.deepEqual(waits, [100, 200]);
});
