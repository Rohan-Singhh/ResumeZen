/**
 * OCR Service
 * Handles text extraction from images and PDF files
 */

const { ocrSpace } = require('ocr-space-api-wrapper');

/**
 * Format OCR results into a clean, structured format
 * @param {Object} ocrResult - Raw OCR result from the API
 * @returns {Object} - Formatted OCR results
 */
const formatOcrResults = (ocrResult) => {
  if (!ocrResult || !ocrResult.ParsedResults || ocrResult.ParsedResults.length === 0) {
    return {
      text: '',
      metadata: {
        exitCode: ocrResult?.OCRExitCode || -1,
        processingTimeInMs: ocrResult?.ProcessingTimeInMilliseconds || 0
      }
    };
  }

  // Extract text from all parsed results
  const text = ocrResult.ParsedResults
    .map(result => result.ParsedText)
    .join('\n');

  const metadata = {
    exitCode: ocrResult.OCRExitCode,
    processingTimeInMs: ocrResult.ProcessingTimeInMilliseconds,
    ocrEngine: ocrResult.OCREngine || 2,
    isPdf: ocrResult.IsErroredOnProcessing === false
  };

  return { text, metadata };
};

/**
 * Build the OCR Space request options.
 *
 * `isOverlayRequired` and `isCreateSearchablePdf` are deliberately off: the
 * overlay (per-word bounding boxes) and the generated searchable PDF were
 * never read downstream, but both inflate OCR processing time and response
 * size on every single analysis.
 *
 * @param {Object} options - Caller options
 * @returns {Object} - OCR Space options
 */
const buildOcrOptions = (options = {}) => {
  const apiKey = process.env.OCR_SPACE_API_KEY;
  if (!apiKey) {
    throw new Error('OCR API key is not configured. Please set OCR_SPACE_API_KEY in environment variables.');
  }

  return {
    apiKey,
    language: options.language || 'eng',
    OCREngine: options.OCREngine || options.ocrEngine || options.engine || 2,
    isTable: options.isTable === true,
    scale: options.scale !== false,
    isOverlayRequired: false,
    isCreateSearchablePdf: false
  };
};

/**
 * Extract text directly from an in-memory file buffer.
 *
 * Used for images and for PDFs without a usable text layer (see
 * textExtractionService.js). The buffer goes to the OCR API as a data URI.
 *
 * @param {Buffer} buffer - File contents
 * @param {string} mimeType - File MIME type, e.g. 'application/pdf'
 * @param {Object} options - Additional OCR options
 * @returns {Promise<Object>} - OCR results
 */
const extractTextFromBuffer = async (buffer, mimeType = 'application/pdf', options = {}) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('extractTextFromBuffer requires a non-empty Buffer');
  }

  const ocrOptions = buildOcrOptions(options);
  const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`;

  const result = await ocrSpace(dataUri, ocrOptions);
  const formatted = formatOcrResults(result);
  formatted.metadata.sourceType = 'buffer';

  if (!formatted.text) {
    throw new Error(
      result?.ErrorMessage
        ? `OCR failed: ${[].concat(result.ErrorMessage).join('; ')}`
        : 'OCR returned no text'
    );
  }

  return formatted;
};

module.exports = {
  extractTextFromBuffer,
  formatOcrResults
};
