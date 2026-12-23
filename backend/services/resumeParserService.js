/**
 * Resume Parser Service
 * 
 * Handles resume parsing and OCR text extraction
 */

const { extractResumeText } = require('./textExtractionService');
const { analyzeResume } = require('./aiAnalysisService');
const ResumeAnalysis = require('../models/ResumeAnalysis');
const { capResumeText } = require('./resumeText');

/**
 * Extract text from a resume already held in memory.
 * @param {Buffer} buffer - File contents
 * @param {string} mimeType - Detected MIME type
 * @returns {Promise<Object>} Extracted text, and where it came from
 */
const extractResumeTextFromBuffer = async (buffer, mimeType) => {
  try {
    const { text, source, durationMs } = await extractResumeText(buffer, mimeType);
    console.log(`[extract] ${source} in ${durationMs}ms, ${text.length} chars`);
    return { success: true, data: { extractedText: text, source } };
  } catch (error) {
    console.error('Resume text extraction error:', error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Analyze resume text using AI.
 * @param {string} text - Resume text to analyze
 * @returns {Promise<Object>} - Analysis results
 */
const analyzeResumeWithAI = async (text) => {
  try {
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('Invalid or empty resume text provided');
    }

    const analysisResult = await analyzeResume(text);
    if (!analysisResult.success) {
      throw new Error(analysisResult.error || 'Failed to analyze resume with AI');
    }

    return { success: true, data: analysisResult.data };
  } catch (error) {
    console.error('Resume AI analysis error:', error.message);
    return { success: false, error: error.message };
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
    const analysis = await analyzeResumeWithAI(truncatedText);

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
        textSource: extraction.data.source,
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
