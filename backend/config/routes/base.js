const mongoose = require('mongoose');

const DB_STATES = ['disconnected', 'connected', 'connecting', 'disconnecting'];

/**
 * Time one round trip to the database.
 *
 * Every query the API makes pays at least this much, so it is the number to
 * look at first when requests feel slow: a few milliseconds means the service
 * and the database are in the same region, a few hundred means they are not.
 *
 * @returns {Promise<number|null>} Milliseconds, or null if the ping failed
 */
const pingDatabase = async () => {
  if (mongoose.connection.readyState !== 1) return null;
  const startedAt = process.hrtime.bigint();
  try {
    await mongoose.connection.db.admin().ping();
    return Math.round(Number(process.hrtime.bigint() - startedAt) / 1e5) / 10;
  } catch (error) {
    // A failed ping is the answer, not an exception to surface: the caller
    // reports the database as degraded.
    console.warn('Health check: database ping failed:', error.message);
    return null;
  }
};

/**
 * Configure base application routes (non-API)
 * @param {Express} app - Express application instance
 */
const configureBaseRoutes = (app) => {
  // Root route - health check
  app.get('/', (req, res) => {
    res.json({ 
      message: 'Welcome to ResumeZen API',
      version: '1.0.0',
      status: 'operational',
      timestamp: new Date().toISOString()
    });
  });
  
  // Liveness and database latency. Cheap enough for an uptime monitor to call
  // every few minutes, which also keeps a sleeping free-tier instance awake.
  app.get('/health', async (req, res) => {
    const pingMs = await pingDatabase();
    const healthy = pingMs !== null;
    res.set('Cache-Control', 'no-store');
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      uptimeSeconds: Math.round(process.uptime()),
      database: {
        state: DB_STATES[mongoose.connection.readyState] || 'unknown',
        pingMs
      }
    });
  });

  // API documentation route (can be implemented later)
  app.get('/docs', (req, res) => {
    res.json({
      message: 'API documentation',
      // This can be replaced with actual documentation later
      endpoints: [
        { path: '/api/auth/phone', method: 'POST', description: 'Phone authentication' },
        { path: '/api/auth/verify-token', method: 'POST', description: 'Verify authentication token' }
      ]
    });
  });
};

module.exports = configureBaseRoutes; 