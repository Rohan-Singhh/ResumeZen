const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sniffFileType } = require('../services/fileType');
const { extractResumeText, isUsableTextLayer } = require('../services/textExtractionService');

const pdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'text-resume.pdf'));
const failingOcr = async () => { throw new Error('OCR must not be called'); };
const quiet = async (fn) => {
  const { log, warn } = console;
  console.log = console.warn = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn }); }
};

test('file type comes from the bytes, not the claimed MIME type', () => {
  assert.deepEqual(sniffFileType(pdf), { mime: 'application/pdf', ext: 'pdf' });
  assert.equal(sniffFileType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])).mime, 'image/png');
  assert.equal(sniffFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])).mime, 'image/jpeg');
  assert.equal(sniffFileType(Buffer.concat([Buffer.from('\n\n'), pdf])).mime, 'application/pdf');
  assert.equal(sniffFileType(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(sniffFileType(Buffer.from('MZ\x90\x00 definitely an exe')), null);
  assert.equal(sniffFileType(Buffer.alloc(0)), null);
  assert.equal(sniffFileType('not a buffer'), null);
});

test('a text PDF is read from its text layer without calling OCR', async () => {
  const before = Buffer.from(pdf);
  const result = await extractResumeText(pdf, 'application/pdf', { ocr: failingOcr });
  assert.equal(result.source, 'pdf-text');
  assert.match(result.text, /Asha Rao/);
  assert.match(result.text, /Cut settlement latency from 900ms to 210ms/);
  assert.ok(before.equals(pdf), 'the upload buffer must stay intact for the storage upload');
});

test('a scanned PDF falls back to OCR', async () => {
  const result = await quiet(() => extractResumeText(pdf, 'application/pdf', {
    pdfText: async () => ({ text: '  \n ', pages: 1 }),
    ocr: async () => ({ text: 'text recovered by ocr' })
  }));
  assert.deepEqual([result.source, result.text], ['ocr', 'text recovered by ocr']);
});

test('a PDF the parser cannot read falls back to OCR', async () => {
  const result = await quiet(() => extractResumeText(pdf, 'application/pdf', {
    pdfText: async () => { throw new Error('bad XRef entry'); },
    ocr: async () => ({ text: 'ocr text' })
  }));
  assert.equal(result.source, 'ocr');
});

test('images go straight to OCR, and an OCR failure propagates', async () => {
  const ok = await extractResumeText(Buffer.from([1]), 'image/png', {
    pdfText: failingOcr,
    ocr: async (buf, mime) => ({ text: `ocr:${mime}` })
  });
  assert.deepEqual([ok.source, ok.text], ['ocr', 'ocr:image/png']);

  await assert.rejects(
    extractResumeText(Buffer.from([1]), 'image/png', { ocr: async () => { throw new Error('OCR returned no text'); } }),
    /OCR returned no text/
  );
});

test('garbled or near-empty text layers are not trusted', () => {
  assert.equal(isUsableTextLayer('short'), false);
  assert.equal(isUsableTextLayer('\u25a1\u25a0\u2022'.repeat(200)), false);
  assert.equal(isUsableTextLayer('Experienced backend engineer. '.repeat(20)), true);
});

test('warming up loads the parser so the next PDF is read without the start-up cost', async () => {
  const { warmUp, readPdfTextLayer } = require('../services/textExtractionService');
  const ms = await warmUp();
  assert.equal(typeof ms, 'number');

  const startedAt = Date.now();
  const { text } = await readPdfTextLayer(pdf);
  assert.match(text, /Asha Rao/);
  assert.ok(Date.now() - startedAt < 1000, 'a warmed parser reads a small PDF quickly');
});
