const test = require('node:test');
const assert = require('node:assert/strict');
const { capResumeText, looksLikeResume, MAX_RESUME_CHARS } = require('../services/resumeText');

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

test('a resume is recognised as one', () => {
  const check = looksLikeResume(resume);
  assert.equal(check.ok, true);
  assert.ok(check.sections.includes('experience'));
  assert.ok(check.sections.includes('education'));
});

test('documents that are not resumes are refused', () => {
  const invoice = [
    'INVOICE #4411',
    'Billed to: Acme Corp, 12 Market Road',
    ...Array.from({ length: 20 }, (_, i) => `Item ${i}: consulting hours, quantity 4, amount 2000`),
    'Total due: 160000. Payment within 30 days by bank transfer.'
  ].join('\n');
  assert.equal(looksLikeResume(invoice).ok, false);

  const essay = 'The monsoon arrived late that year and the river stayed low. '.repeat(30);
  assert.equal(looksLikeResume(essay).ok, false);

  assert.deepEqual(
    [looksLikeResume('Rohan\nrohan@example.com').reason, looksLikeResume('').ok],
    ['too little text', false]
  );
});

test('section and contact detection handle the ways real resumes are written', () => {
  const variants = [
    'B.Tech in Computer Science, CGPA 8.9',
    'EDUCATION:\nBachelor of Engineering',
    'M. Tech, Example University'
  ];
  for (const line of variants) {
    assert.ok(looksLikeResume(`${line}\n${'filler word '.repeat(40)}`).sections.includes('education'), line);
  }

  const body = 'Experience\nBuilt things.\nSkills\nGo, Kafka\n' + 'filler word '.repeat(40);
  assert.equal(looksLikeResume(body).ok, false, 'two sections and no contact is not enough');
  assert.equal(looksLikeResume(`${body}\n+91 98765-43210`).ok, true);
  assert.equal(looksLikeResume(`${body}\ngithub.com/someone`).ok, true);
  assert.equal(looksLikeResume(`${body}\nme@example.com`).ok, true);
  assert.equal(looksLikeResume(`${body}\nexperienced @ scale`).ok, false);
});

test('pathological whitespace is handled in linear time', () => {
  const hostile = `${' '.repeat(200000)}x\n${'9 '.repeat(100000)}`;
  const startedAt = Date.now();
  capResumeText(hostile);
  looksLikeResume(hostile);
  assert.ok(Date.now() - startedAt < 1000);
});
