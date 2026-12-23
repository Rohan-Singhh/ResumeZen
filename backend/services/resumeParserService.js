/**
 * Resume Parser Service
 * 
 * Handles resume parsing and OCR text extraction
 */

const { extractTextFromBuffer } = require('./ocrService');
const { analyzeResume } = require('./aiAnalysisService');
const ResumeAnalysis = require('../models/ResumeAnalysis');
const { capResumeText } = require('./resumeText');

/**
 * Build the statistics block the frontend shows alongside extracted text.
 * @param {Object} ocrResult - Result from the OCR service
 * @returns {Object} - Extraction payload
 */
const buildExtractionPayload = (ocrResult) => {
  const text = ocrResult.text;
  const lines = text.split('\n').filter(line => line.trim().length > 0);
  const avgLineLength = lines.length > 0
    ? lines.reduce((sum, line) => sum + line.length, 0) / lines.length
    : 0;

  return {
    extractedText: text,
    statistics: {
      wordCount: text.split(/\s+/).filter(Boolean).length,
      characterCount: text.length,
      alphanumericCount: (text.match(/[a-zA-Z0-9]/g) || []).length,
      lineCount: lines.length,
      avgLineLength: Math.round(avgLineLength * 100) / 100,
      processingTimeInMs: ocrResult.metadata?.processingTimeInMs || 0
    },
    metadata: ocrResult.metadata || {}
  };
};

/**
 * Normalize caller options into OCR service options.
 * @param {Object} options - Caller options
 * @returns {Object} - OCR options
 */
const toOcrOptions = (options = {}) => ({
  language: options.language || 'eng',
  scale: options.scale !== false,
  isTable: options.isTable === true,
  OCREngine: options.ocrEngine || options.engine || 2
});

/**
 * Extract text from a resume already held in memory.
 * @param {Buffer} buffer - File contents
 * @param {string} mimeType - File MIME type
 * @param {Object} options - OCR options
 * @returns {Promise<Object>} Extracted text and parsed content
 */
const extractResumeTextFromBuffer = async (buffer, mimeType, options = {}) => {
  try {
    const ocrResult = await extractTextFromBuffer(buffer, mimeType, toOcrOptions(options));
    return { success: true, data: buildExtractionPayload(ocrResult) };
  } catch (error) {
    console.error('Resume OCR extraction error:', error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Analyze resume using AI
 * @param {string} text - Resume text to analyze
 * @param {Object} options - Analysis options
 * @returns {Promise<Object>} - Analysis results
 */
const analyzeResumeWithAI = async (text, options = {}) => {
  try {
    console.log('Analyzing resume with AI...');
    console.log('Using AI model:', options.model || 'default');
    
    // Validate text input
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('Invalid or empty resume text provided');
    }
    
    // Call the AI service to analyze the resume
    const analysisResult = await analyzeResume(text, options);

    if (!analysisResult.success) {
      throw new Error(analysisResult.error || 'Failed to analyze resume with AI');
    }

    return {
      success: true,
      data: analysisResult.data
    };
  } catch (error) {
    console.error('Resume AI analysis error:', error);
    return {
      success: false,
      error: error.message
    };
  }
};

// Helper to detect likely name anywhere in text
function findLikelyName(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (
      line.length > 2 && line.length < 40 &&
      !line.match(/@/) && // not an email
      !line.match(/^\d/) // not a number
    ) {
      return line;
    }
  }
  return null;
}

// Helper to detect education keywords anywhere in text
function hasEducationAnywhere(text) {
  return /education|bachelor|master|phd|university|college|school|degree|diploma|qualification/i.test(text);
}

/**
 * Analyze already-extracted resume text with AI and persist the result.
 *
 * Split out from processResume so the URL path and the in-memory buffer path
 * share one implementation.
 *
 * @param {Object} extraction - Result of extractResumeText / ...FromBuffer
 * @param {Object} options - Processing options
 * @returns {Promise<Object>} - Processing results
 */
const analyzeExtraction = async (extraction, options = {}) => {
  try {
    const pdfUrl = options.resumeUrl;
    // Cap the total length only; every section reaches the model intact.
    const { text: truncatedText, truncated } = capResumeText(extraction.data.extractedText);
    if (truncated) {
      console.warn('[analyzeExtraction] Resume text exceeded the cap and was cut from the tail');
    }
    // Analyze the extracted text with AI
    const analysis = await analyzeResumeWithAI(truncatedText, options);

    if (!analysis.success) {
      return {
        success: false,
        error: 'We are sorry, but our AI models are currently experiencing high load and could not analyze your resume. Your credit has been refunded. Please try again later.'
      };
    }

    // Already validated and scored by buildAnalysisRecord (analysisSchema.js).
    const record = analysis.data.structured;

    // Search the OCR text directly as a safety net for the two fields we use to
    // decide whether the document was a resume at all.
    const likelyName = findLikelyName(extraction.data.extractedText);
    const hasEdu = hasEducationAnywhere(extraction.data.extractedText);
    if (record.contactInformation.name === 'NA' && likelyName) {
      record.contactInformation.name = likelyName;
    }

    // Save to ResumeAnalysis if userId and planId are provided
    let savedAnalysis = null;
    if (options.userId && options.planId && pdfUrl) {
      savedAnalysis = await ResumeAnalysis.create({
        userId: options.userId,
        planId: options.planId,
        resumeUrl: pdfUrl,
        ...record,
        aiModel: analysis.data.model,
        raw: analysis.data.raw || null
      });
    }

    // Return success if we recovered anything identifying about the candidate
    if (
      record.contactInformation.name !== 'NA' ||
      record.education.length > 0 ||
      likelyName ||
      hasEdu
    ) {
      return {
        success: true,
        data: {
          extraction: extraction.data,
          analysis: { structured: record, model: analysis.data.model },
          resumeAnalysisId: savedAnalysis ? savedAnalysis._id : null,
          warning: null
        }
      };
    }
    // If truly nothing useful, return error
    return {
      success: false,
      error: 'Failed to process resume',
      data: { extraction: extraction.data },
      status: 422
    };
  } catch (error) {
    console.error('Error processing resume:', error);
    return {
      success: false,
      error: error.message || 'Failed to process resume'
    };
  }
};

module.exports = {
  extractResumeTextFromBuffer,
  analyzeExtraction
};
