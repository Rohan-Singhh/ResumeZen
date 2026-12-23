/**
 * Resume text helpers
 *
 * Pure functions over the extracted resume text. No I/O, so they are cheap to
 * unit test and safe to call from anywhere in the pipeline.
 */

/**
 * Upper bound on what is sent to the model. A dense two-page resume is roughly
 * 6-8k characters; 15k leaves headroom for three pages while keeping the
 * prompt inside the context window of the smaller fallback models.
 */
const MAX_RESUME_CHARS = 15000;

/**
 * Normalise whitespace and cap the text length.
 *
 * This replaces the old per-section regex truncation, which matched the first
 * occurrence of a word like "skills" anywhere in the document and cut whatever
 * followed it — in practice deleting experience bullets from ordinary resumes
 * before the model ever saw them. A resume is read top-down, so if something
 * has to go it should be the tail, and only when the document is oversized.
 *
 * @param {string} text - Extracted resume text
 * @param {number} maxChars - Maximum characters to keep
 * @returns {{ text: string, truncated: boolean }}
 */
const capResumeText = (text, maxChars = MAX_RESUME_CHARS) => {
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false };
  }

  // Cut on a line boundary so the model never sees half a bullet.
  const slice = cleaned.slice(0, maxChars);
  const lastBreak = slice.lastIndexOf('\n');
  const kept = lastBreak > maxChars * 0.8 ? slice.slice(0, lastBreak) : slice;
  return { text: kept.trimEnd(), truncated: true };
};

module.exports = {
  MAX_RESUME_CHARS,
  capResumeText
};
