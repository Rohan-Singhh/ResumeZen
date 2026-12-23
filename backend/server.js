/**
 * ResumeZen API Server
 * Main application file
 */

// Load environment variables
require('dotenv').config();

// Import dependencies
const express = require('express');

// Import configuration from centralized config
const config = require('./config');

// Initialize Express app
const app = express();

// Get port from environment or use default
const PORT = process.env.PORT || 5000;

const analysisJobs = require('./services/analysisJobService');
const { warmUp: warmUpPdfParser } = require('./services/textExtractionService');

/** How long in-flight analyses get to finish on shutdown, in ms. */
const SHUTDOWN_GRACE_MS = 20000;
let server = null;

/**
 * Check critical environment variables
 */
const checkEnvironmentVariables = () => {
  const criticalVars = {
    'Cloudinary Cloud Name': process.env.CLOUDINARY_CLOUD_NAME,
    'Cloudinary API Key': process.env.CLOUDINARY_API_KEY,
    'Cloudinary API Secret': process.env.CLOUDINARY_API_SECRET,
    'JWT Secret': process.env.JWT_SECRET
  };

  const missingVars = Object.entries(criticalVars)
    .filter(([_, value]) => !value)
    .map(([name]) => name);

  if (missingVars.length > 0) {
    console.warn('⚠️  Missing critical environment variables:');
    missingVars.forEach(name => console.warn(`   - ${name}`));
    console.warn('⚠️  Check your .env file and restart the server.');
  } else {
    console.log('✅ All critical environment variables are set.');
  }
};

/**
 * Start server and initialize all components
 */
const startServer = async () => {
  try {
    // Check environment variables
    checkEnvironmentVariables();

    // Apply middleware
    config.middleware(app);

    // Connect to database
    await config.database.connect();

    // Set up API routes
    config.routes(app);

    // Configure error handling (must be last)
    config.errorHandlers(app);

    // Recover analysis jobs abandoned by a previous process, then keep watch
    analysisJobs.start();

    // Load the PDF parser now, while nobody is waiting, rather than during
    // the first upload. Done before listening so "accepting requests" means
    // ready to serve them at full speed.
    const warmUpMs = await warmUpPdfParser();
    console.log(`✅ PDF parser ready in ${warmUpMs}ms`);

    // Start the server
    server = app.listen(PORT, () => {
      console.log(`✅ Server is running on port ${PORT}`);
      console.log(`✅ API available at http://localhost:${PORT}/`);
      console.log(`✅ Environment: ${process.env.NODE_ENV || 'development'}`);
    });

    // Job matching still answers inside one request and can take a while
    server.timeout = 120000; // 120 seconds
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
};

/**
 * Graceful shutdown. The platform sends SIGTERM on every deploy and allows
 * about 30 seconds: stop accepting requests, give running analyses most of
 * that to finish, then fail and refund whatever is left before exiting.
 */
let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: shutting down`);

  try {
    if (server) server.close();
    await analysisJobs.shutdown(SHUTDOWN_GRACE_MS);
    await config.database.disconnect();
    process.exit(0);
  } catch (error) {
    console.error('Error during shutdown:', error);
    process.exit(1);
  }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Launch the application
startServer();

// For testing purposes
module.exports = app;