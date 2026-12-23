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

/** Headings and vocabulary that mark the standard parts of a resume. */
const SECTION_SIGNALS = {
  experience: /\b(work\s+experience|professional\s+experience|experience|employment|work\s+history|internships?)\b/i,
  education: /\b(education|academics?|university|college|b\.?\s?tech|b\.?\s?e\b|bachelor|master|m\.?\s?tech|degree|cgpa|gpa)\b/i,
  skills: /\b(skills|technologies|tech\s+stack|tools|competencies)\b/i,
  projects: /\b(projects?|portfolio|open\s+source)\b/i,
  summary: /\b(summary|objective|profile|about\s+me)\b/i,
  credentials: /\b(certifications?|achievements?|awards?|publications?)\b/i
};

const CONTACT_SIGNAL = /[\w.+-]+@[\w-]+\.[\w.-]+|linkedin\.com\/|github\.com\/|(?:\+?\d[\s-]?){10,13}/i;

const MIN_RESUME_WORDS = 40;

/**
 * Decide whether extracted text is plausibly a resume, before any model call
 * is paid for.
 *
 * The previous check ran after the analysis had been generated and saved, and
 * passed any document containing one short line that did not start with a
 * digit — an invoice qualified. This one asks for the structure a resume
 * actually has: several recognisable sections, and a way to contact the person.
 *
 * @param {string} text - Extracted text
 * @returns {{ ok: boolean, reason: string | null, sections: string[] }}
 */
const looksLikeResume = (text) => {
  const body = String(text || '');
  const words = body.split(/\s+/).filter(Boolean).length;
  const sections = Object.entries(SECTION_SIGNALS)
    .filter(([, pattern]) => pattern.test(body))
    .map(([name]) => name);

  if (words < MIN_RESUME_WORDS) {
    return { ok: false, reason: 'too little text', sections };
  }

  const hasContact = CONTACT_SIGNAL.test(body);
  const ok = sections.length >= 3 || (sections.length === 2 && hasContact);
  return {
    ok,
    reason: ok ? null : 'missing the sections a resume normally has',
    sections
  };
};

module.exports = {
  MAX_RESUME_CHARS,
  capResumeText,
  looksLikeResume
};
