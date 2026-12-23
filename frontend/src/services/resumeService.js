import axios from 'axios';

/** How often to ask the server whether an analysis has finished. */
const POLL_INTERVAL_MS = 2000;
/** Give up waiting after this long; the job keeps running and lands in history. */
const POLL_TIMEOUT_MS = 4 * 60 * 1000;
/** Consecutive failed polls tolerated before treating the connection as lost. */
const MAX_POLL_FAILURES = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A unique key per upload attempt, so a retried request is charged once. */
export const newIdempotencyKey = () =>
  globalThis.crypto?.randomUUID?.() ||
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

/** Shape a failed job like a failed HTTP response, so callers handle one kind of error. */
const jobError = (job) => {
  const error = new Error(job.message || 'The analysis could not be completed.');
  error.response = {
    status: job.httpStatus || 422,
    data: { success: false, code: job.code, message: job.message }
  };
  return error;
};

/**
 * Submit the upload. The request is safe to repeat: the server resolves the
 * same Idempotency-Key to the same job, so a dropped connection is retried
 * once rather than surfaced as a failure (or charged twice).
 */
const submitUpload = async (file, idempotencyKey) => {
  const send = () => {
    const formData = new FormData();
    formData.append('resume', file);
    return axios.post('/api/resume/analyze-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data', 'Idempotency-Key': idempotencyKey },
      timeout: 60000
    });
  };

  try {
    return await send();
  } catch (error) {
    if (error.response) throw error; // the server answered; retrying won't change it
    return send();
  }
};

/**
 * Upload a resume and wait for its analysis.
 *
 * The server accepts the file, returns a job id, and does the work in the
 * background; this polls the job until it finishes.
 *
 * @param {File} file - The resume file
 * @param {Object} [options]
 * @param {string} [options.idempotencyKey] - Reuse to retry the same upload
 * @param {(stage: string) => void} [options.onStage] - Called as the job moves between stages
 * @returns {Promise<Object>} - The finished analysis response
 */
export const analyzeUploadResume = async (file, options = {}) => {
  const { idempotencyKey = newIdempotencyKey(), onStage } = options;

  const { data: submitted } = await submitUpload(file, idempotencyKey);

  let job = submitted;
  let lastStage = null;
  let failures = 0;
  const deadline = Date.now() + POLL_TIMEOUT_MS;

  for (;;) {
    if (job.stage && job.stage !== lastStage) {
      lastStage = job.stage;
      onStage?.(job.stage);
    }
    if (job.status === 'succeeded' && job.data?.analysis?.structured) return job;
    if (job.status === 'failed') throw jobError(job);
    if (!job.jobId) throw jobError({ message: 'The server did not accept the upload.', httpStatus: 500 });

    if (Date.now() > deadline) {
      throw jobError({
        code: 'STILL_RUNNING',
        httpStatus: 504,
        message: 'This is taking longer than usual. Your report will appear on the overview when it is ready.'
      });
    }

    await sleep(POLL_INTERVAL_MS);
    try {
      ({ data: job } = await axios.get(`/api/resume/jobs/${job.jobId}`, { timeout: 15000 }));
      failures = 0;
    } catch (error) {
      // A blip while polling is not a failed analysis; the job is still running.
      const status = error.response?.status;
      if (status && status < 500) throw error;
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) throw error;
    }
  }
};

/**
 * Fetch the user's resume analysis history.
 * @returns {Promise<Array>} - Array of ResumeAnalysis records (may be empty)
 */
export const getResumeHistory = async () => {
  const response = await axios.get('/api/resume/history');
  if (response.data?.success) {
    return response.data.data || [];
  }
  return [];
};
