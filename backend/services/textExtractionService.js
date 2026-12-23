/**
 * Text extraction
 *
 * Gets the text out of an uploaded resume. PDFs are read from their text layer
 * first, which is what an applicant tracking system does, takes milliseconds
 * and is lossless. OCR is the fallback for scanned PDFs and for images.
 */

const { extractTextFromBuffer: ocrFromBuffer } = require('./ocrService');

/** Below this many non-space characters a PDF is treated as having no usable text layer. */
const MIN_TEXT_LAYER_CHARS = 200;
/** Share of those characters that must be letters or digits (guards against broken font maps). */
const MIN_READABLE_RATIO = 0.5;

const PDF_TEXT_TIMEOUT_MS = 15000;
const OCR_TIMEOUT_MS = 60000;

const withTimeout = (promise, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Read a PDF's embedded text layer.
 * @param {Buffer} buffer - PDF contents
 * @returns {Promise<{ text: string, pages: number }>}
 */
const readPdfTextLayer = async (buffer) => {
  // Required lazily: the parser is large, and a load failure (for example on
  // an unsupported Node version) should degrade to OCR, not crash the server.
  const { PDFParse } = require('pdf-parse');
  // pdf.js takes ownership of the bytes it is given, and the same upload is
  // also being streamed to storage and may still go to OCR. Hand it a copy.
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return { text: result.text || '', pages: result.total || 0 };
  } finally {
    await parser.destroy().catch(() => {});
  }
};

/**
 * Whether extracted text is good enough to analyse without OCR.
 * @param {string} text - Text layer contents
 * @returns {boolean}
 */
const isUsableTextLayer = (text) => {
  const compact = String(text || '').replace(/\s+/g, '');
  if (compact.length < MIN_TEXT_LAYER_CHARS) return false;
  const readable = (compact.match(/[\p{L}\p{N}]/gu) || []).length;
  return readable / compact.length >= MIN_READABLE_RATIO;
};

/**
 * Extract the text of a resume.
 *
 * @param {Buffer} buffer - File contents
 * @param {string} mime - Detected MIME type (see fileType.js)
 * @param {Object} deps - Injectable for tests
 * @returns {Promise<{ text: string, source: 'pdf-text' | 'ocr', durationMs: number }>}
 * @throws {Error} When no text could be recovered
 */
const extractResumeText = async (buffer, mime, deps = {}) => {
  const pdfText = deps.pdfText || readPdfTextLayer;
  const ocr = deps.ocr || ocrFromBuffer;
  const startedAt = Date.now();

  if (mime === 'application/pdf') {
    try {
      const { text } = await withTimeout(pdfText(buffer), PDF_TEXT_TIMEOUT_MS, 'PDF text extraction');
      if (isUsableTextLayer(text)) {
        return { text, source: 'pdf-text', durationMs: Date.now() - startedAt };
      }
      console.log('[extract] PDF has no usable text layer, falling back to OCR');
    } catch (error) {
      console.warn(`[extract] PDF text layer unreadable (${error.message}), falling back to OCR`);
    }
  }

  const result = await withTimeout(ocr(buffer, mime), OCR_TIMEOUT_MS, 'OCR');
  return { text: result.text, source: 'ocr', durationMs: Date.now() - startedAt };
};

module.exports = {
  MIN_TEXT_LAYER_CHARS,
  extractResumeText,
  isUsableTextLayer,
  readPdfTextLayer
};
