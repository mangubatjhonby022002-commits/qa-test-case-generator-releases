import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcgen-rate-limit-'));
const envKeys = ['APP_TMP_DIR', 'APP_OUT_DIR', 'APP_TEMPLATE_PATH', 'CONCURRENCY', 'GEMINI_API_KEY', 'GEMINI_DELAY_MS', 'GEMINI_MAX_RETRIES', 'MAX_UPLOAD_MB'];
const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

Object.assign(process.env, {
  APP_TMP_DIR: path.join(tempDir, 'tmp'),
  APP_OUT_DIR: path.join(tempDir, 'output'),
  APP_TEMPLATE_PATH: path.resolve('README.md'),
  CONCURRENCY: '1',
  GEMINI_API_KEY: 'test-key',
  GEMINI_DELAY_MS: '0',
  GEMINI_MAX_RETRIES: '0',
  MAX_UPLOAD_MB: '0'
});

let geminiRequests = 0;
let quotaExhausted = false;
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
    geminiRequests++;
    const message = quotaExhausted ? 'PerDay quota exhausted' : 'rate limited';
    return new Response(JSON.stringify({ error: { message } }), { status: 429 });
  }
  return originalFetch(url, options);
};

const { app } = require('../server.js');
const server = app.listen(0);

try {
  console.log('--- Starting Rate-Limited Batch Test Suite ---');
  const form = new FormData();
  form.append('mode', 'smoke');
  form.append('pasted', JSON.stringify([
    { type: 'Issue summary', text: 'A user can create a request.' },
    { type: 'Issue summary', text: 'A user can edit a request.' }
  ]));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const start = await originalFetch(`${baseUrl}/api/generate`, { method: 'POST', body: form });
  assert.equal(start.status, 200);
  const { jobId } = await start.json();

  let job;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await originalFetch(`${baseUrl}/api/jobs/${jobId}`);
    job = await response.json();
    if (job.done) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(job.done, true, 'the batch should finish cleanly after rate limiting');
  assert.equal(geminiRequests, 1, 'the batch should not start the next BRD');
  assert.deepEqual(job.items.map(item => item.status), ['pending', 'pending']);
  assert.deepEqual(job.items.map(item => item.error), ['Rate limited, run again', 'Rate limited, run again']);
  assert.match(job.summary, /Stopped after rate limiting/);
  console.log('✓ Rate-limited BRD and unstarted BRDs remain pending and the batch stops');

  const upload = new FormData();
  upload.append('brds', new Blob(['x']), 'large.txt');
  const oversized = await originalFetch(`${baseUrl}/api/generate`, { method: 'POST', body: upload });
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /File too large/);
  console.log('✓ Oversized uploads show a clear file-size error');

  quotaExhausted = true;
  const quotaForm = new FormData();
  quotaForm.append('mode', 'smoke');
  quotaForm.append('pasted', JSON.stringify([
    { type: 'Issue summary', text: 'A user can create a request.' },
    { type: 'Issue summary', text: 'A user can edit a request.' }
  ]));
  const quotaStart = await originalFetch(`${baseUrl}/api/generate`, { method: 'POST', body: quotaForm });
  const { jobId: quotaJobId } = await quotaStart.json();
  let quotaJob;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await originalFetch(`${baseUrl}/api/jobs/${quotaJobId}`);
    quotaJob = await response.json();
    if (quotaJob.done) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(quotaJob.done, true);
  assert.equal(geminiRequests, 2, 'Quota exhaustion must not retry or start another BRD');
  assert.deepEqual(quotaJob.items.map(item => item.status), ['pending', 'pending']);
  assert.deepEqual(quotaJob.items.map(item => item.error), ['Quota exhausted, run again', 'Quota exhausted, run again']);
  assert.match(quotaJob.summary, /daily quota is exhausted/);
  console.log('✓ Daily quota exhaustion stops the batch and marks remaining BRDs pending');
} finally {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}
