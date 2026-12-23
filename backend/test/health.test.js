const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const configureBaseRoutes = require('../config/routes/base');

const start = async () => {
  const app = express();
  configureBaseRoutes(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

test('health reports degraded, with a 503, when the database is not connected', async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/health`);
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.status, 'degraded');
    assert.deepEqual(body.database, { state: 'disconnected', pingMs: null });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(typeof body.uptimeSeconds, 'number');
  } finally {
    server.close();
  }
});
