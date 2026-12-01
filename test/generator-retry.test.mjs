import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { analyzeInput } = require('../src/generator.js');
const envKeys = ['GEMINI_API_KEY', 'GEMINI_DELAY_MS', 'GEMINI_MAX_RETRIES'];
const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
const logs = [];
const waits = [];
const timeoutDurations = [];
let responses = [];
let requests = 0;

process.env.GEMINI_API_KEY = 'test-key';
process.env.GEMINI_DELAY_MS = '0';
console.error = (...args) => logs.push(args.join(' '));
console.warn = (...args) => logs.push(args.join(' '));
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms === 120000) {
    timeoutDurations.push(ms);
    return 1;
  }
  waits.push(ms);
  queueMicrotask(() => callback(...args));
  return 1;
};
globalThis.fetch = async () => {
  requests++;
  return responses.shift();
};

const resultResponse = () => new Response(JSON.stringify({
  candidates: [{
    content: { parts: [{ text: JSON.stringify({ testCases: [{ title: 'Create item' }] }) }] },
    finishReason: 'STOP'
  }]
}), { status: 200 });

try {
  console.log('--- Starting Gemini Retry Test Suite ---');

  process.env.GEMINI_MAX_RETRIES = '2';
  responses = [
    new Response(JSON.stringify({ error: { details: [{ retryDelay: '12s' }] } }), { status: 429 }),
    new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 500 }),
    resultResponse()
  ];
  const result = await analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' });
  assert.equal(result.modules[0].testCases.length, 1);
  assert.equal(requests, 3);
  assert.deepEqual(waits, [14000, 10000]);
  assert.ok(logs.some(line => line.includes('HTTP 429') && line.includes('retryDelay')));
  assert.ok(logs.some(line => line.includes('HTTP 500') && line.includes('"message":"busy"')));
  assert.ok(logs.some(line => line.includes('Retrying HTTP 429 (1/2)') && line.includes('in 14000 ms')));
  console.log('✓ Retry-After delay is honored and missing retryDelay uses exponential backoff');

  requests = 0;
  waits.length = 0;
  process.env.GEMINI_MAX_RETRIES = '99';
  responses = Array.from({ length: 6 }, () =>
    new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 429 }));
  await assert.rejects(
    analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' }),
    /Gemini busy \(HTTP 429\)/
  );
  assert.equal(requests, 6, 'Gemini retries must be capped at five retries');
  assert.equal(waits.length, 5, 'The final failed attempt must not schedule another wait');
  console.log('✓ Retry count is capped at five retries');

  requests = 0;
  waits.length = 0;
  process.env.GEMINI_MAX_RETRIES = '1';
  responses = [
    new Response(JSON.stringify({ error: { details: [{ retryDelay: '500s' }] } }), { status: 429 }),
    new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 429 })
  ];
  await assert.rejects(
    analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' }),
    /Gemini busy \(HTTP 429\)/
  );
  assert.deepEqual(waits, [90000], 'A single retry wait must not exceed 90 seconds');
  console.log('✓ Retry wait is capped at 90 seconds');

  requests = 0;
  waits.length = 0;
  delete process.env.GEMINI_MAX_RETRIES;
  responses = Array.from({ length: 4 }, () =>
    new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 429 }));
  await assert.rejects(
    analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' }),
    /Gemini busy \(HTTP 429\)/
  );
  assert.equal(requests, 4, 'The default should make one initial request plus three retries');
  console.log('✓ Default retry count is three');

  requests = 0;
  waits.length = 0;
  process.env.GEMINI_MAX_RETRIES = '3';
  responses = [new Response(JSON.stringify({ error: { message: 'PerDay quota exhausted' } }), { status: 429 })];
  await assert.rejects(
    analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' }),
    error => error.code === 'QUOTA_EXHAUSTED' && /daily quota exhausted/i.test(error.message)
  );
  assert.equal(requests, 1, 'Daily quota exhaustion must not be retried');
  assert.equal(waits.length, 0, 'Daily quota exhaustion must not back off');
  console.log('✓ PerDay quota errors fail fast with QUOTA_EXHAUSTED');

  process.env.GEMINI_MAX_RETRIES = '0';
  const normalTimer = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms === 120000) {
      timeoutDurations.push(ms);
      queueMicrotask(() => callback(...args));
      return 2;
    }
    return normalTimer(callback, ms, ...args);
  };
  globalThis.fetch = async (url, options) => new Promise((resolve, reject) => {
    if (options.signal.aborted) return reject(new Error('aborted'));
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  await assert.rejects(
    analyzeInput({ text: 'A user can create a request.', inputType: 'Issue summary', mode: 'smoke' }),
    /Gemini request timed out after 120 seconds/
  );
  assert.ok(timeoutDurations.includes(120000), 'The request timeout must be 120 seconds');
  console.log('✓ Requests abort after the 120-second timeout');
} finally {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
