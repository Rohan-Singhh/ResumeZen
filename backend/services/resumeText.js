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
  // Trailing whitespace is stripped line by line rather than with a regex:
  // this runs on untrusted text, and `[ \t]+\n` backtracks quadratically on a
  // long run of spaces.
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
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

/**
 * Headings and vocabulary that mark the standard parts of a resume. Matched as
 * whole words against lower-cased text with punctuation removed, so "B.Tech"
 * and "btech" are the same term.
 */
const SECTION_TERMS = {
  experience: ['work experience', 'professional experience', 'experience', 'employment', 'work history', 'internship', 'internships'],
  education: ['education', 'academics', 'university', 'college', 'btech', 'b tech', 'mtech', 'm tech', 'bachelor', 'master', 'degree', 'cgpa', 'gpa'],
  skills: ['skills', 'technologies', 'tech stack', 'tools', 'competencies'],
  projects: ['project', 'projects', 'portfolio', 'open source'],
  summary: ['summary', 'objective', 'profile', 'about me'],
  credentials: ['certification', 'certifications', 'achievement', 'achievements', 'award', 'awards', 'publications']
};

/** Lower-case, drop dots, turn every other non-alphanumeric run into one space. */
const toSearchable = (text) => {
  const words = String(text || '')
    .toLowerCase()
    .replaceAll('.', '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return ` ${words.join(' ')} `;
};

const DIGITS_IN_A_PHONE_NUMBER = 10;

/** An email address, a profile link, or a phone number somewhere in the text. */
const hasContactDetails = (text) => {
  const lower = text.toLowerCase();
  if (lower.includes('linkedin.com/') || lower.includes('github.com/')) return true;

  const tokens = lower.split(/\s+/);
  const hasEmail = tokens.some((token) => {
    const at = token.indexOf('@');
    return at > 0 && token.indexOf('.', at + 2) !== -1;
  });
  if (hasEmail) return true;

  // A phone number is written with spaces, dashes and brackets in any order;
  // look for a line that still has enough digits once those are gone.
  return text.split('\n').some((line) => {
    const digits = line.replace(/\D/g, '').length;
    return digits >= DIGITS_IN_A_PHONE_NUMBER && digits <= DIGITS_IN_A_PHONE_NUMBER + 3;
  });
};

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
  const searchable = toSearchable(body);
  const sections = Object.entries(SECTION_TERMS)
    .filter(([, terms]) => terms.some((term) => searchable.includes(` ${term} `)))
    .map(([name]) => name);

  if (words < MIN_RESUME_WORDS) {
    return { ok: false, reason: 'too little text', sections };
  }

  const hasContact = hasContactDetails(body);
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
