const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const express = require('express');
const configureCompression = require('../config/middleware/compression');

const get = (port, path) => new Promise((resolve, reject) => {
  http.get({ port, path, host: '127.0.0.1', headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});

test('large JSON responses are compressed, small ones are not', async () => {
  const app = express();
  configureCompression(app);
  const jobs = Array.from({ length: 200 }, (_, i) => ({ id: i, title: 'Backend Engineer', company: 'Acme', location: 'Remote' }));
  app.get('/big', (req, res) => res.json({ jobs }));
  app.get('/small', (req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const { port } = server.address();

  try {
    const big = await get(port, '/big');
    assert.equal(big.headers['content-encoding'], 'gzip');
    const plain = zlib.gunzipSync(big.body);
    assert.deepEqual(JSON.parse(plain).jobs.length, 200);
    assert.ok(big.body.length < plain.length / 4, `expected at least 4x smaller, got ${plain.length} -> ${big.body.length}`);

    const small = await get(port, '/small');
    assert.equal(small.headers['content-encoding'], undefined);
  } finally {
    server.close();
  }
});
