const test = require('node:test');
const assert = require('node:assert/strict');
const { capResumeText, MAX_RESUME_CHARS } = require('../services/resumeText');

const bullets = Array.from(
  { length: 30 },
  (_, i) => `- Built service ${i} handling ${i * 100} rps with Kafka and Redis, cut p99 by ${i}%`
);

const resume = [
  'Rohan Example',
  'rohan@example.com',
  '',
  'Summary',
  'Backend engineer with strong skills in distributed systems.',
  '',
  'Skills',
  'Node, Go, Kafka',
  '',
  'Work Experience',
  'Acme Corp, SDE',
  ...bullets,
  '',
  'Education',
  'B.Tech CSE 2027'
].join('\n');

test('a normal resume reaches the model untouched', () => {
  const { text, truncated } = capResumeText(resume);
  assert.equal(truncated, false);
  // Regression: the old section truncation dropped 13 of these 30 bullets.
  for (const bullet of bullets) {
    assert.ok(text.includes(bullet), `missing: ${bullet}`);
  }
  assert.ok(text.includes('B.Tech CSE 2027'));
});

test('oversized text is cut from the tail on a line boundary', () => {
  const long = Array.from({ length: 2000 }, (_, i) => `line number ${i} of the document`).join('\n');
  const { text, truncated } = capResumeText(long);
  assert.equal(truncated, true);
  assert.ok(text.length <= MAX_RESUME_CHARS);
  assert.ok(text.startsWith('line number 0 '));
  assert.match(text, /of the document$/);
});

test('whitespace is normalised and empty input is safe', () => {
  assert.equal(capResumeText('a  \r\n\r\n\r\n\r\nb').text, 'a\n\nb');
  assert.deepEqual(capResumeText(undefined), { text: '', truncated: false });
});
