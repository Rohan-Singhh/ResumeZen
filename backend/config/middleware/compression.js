const compression = require('compression');

/**
 * Compress responses.
 *
 * The API returns JSON, which compresses to a fraction of its size: the job
 * listing and the analysis history are tens of kilobytes uncompressed. Small
 * bodies are left alone, since compressing them costs more than it saves.
 *
 * @param {Express} app - Express application instance
 */
const configureCompression = (app) => {
  app.use(compression({ threshold: 1024 }));
};

module.exports = configureCompression;
