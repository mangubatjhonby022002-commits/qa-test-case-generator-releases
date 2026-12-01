import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractFromFile, extractFromUrl } = require('../src/parsers.js');
const originalFetch = globalThis.fetch;
const originalReadFile = fs.readFileSync;
const originalConsoleError = console.error;
const logs = [];

console.error = (...args) => logs.push(args.join(' '));
globalThis.fetch = async target => {
  const url = String(target);
  if (url.includes('/document/d/private/export')) return new Response('private response body', { status: 403 });
  if (url === 'https://share.example.test/report') {
    return new Response('<form><input type="password">Sign in to continue</form>', {
      status: 200, headers: { 'Content-Type': 'text/html' }
    });
  }
  if (url === 'https://example.test/missing') return new Response('not found response', { status: 404 });
  if (url === 'https://example.test/offline') throw new TypeError('fetch failed');
  throw new Error(`Unexpected URL: ${url}`);
};

try {
  console.log('--- Starting Input Error Test Suite ---');
  await assert.rejects(extractFromUrl('not a valid URL'), /Invalid link/);
  await assert.rejects(
    extractFromUrl('https://docs.google.com/document/d/private/edit'),
    /No file access/
  );
  await assert.rejects(extractFromUrl('https://share.example.test/report'), /URL needs a login/);
  await assert.rejects(extractFromUrl('https://example.test/missing'), /Invalid link.*404/);
  await assert.rejects(extractFromUrl('https://example.test/offline'), /Could not reach this link.*fetch failed/);

  fs.readFileSync = () => {
    const error = new Error('permission denied');
    error.code = 'EACCES';
    throw error;
  };
  await assert.rejects(extractFromFile('restricted.txt', 'restricted.txt'), /No file access/);
  assert.ok(logs.some(line => line.includes('HTTP 403') && line.includes('private response body')));
  assert.ok(logs.some(line => line.includes('HTTP 404') && line.includes('not found response')));
  console.log('✓ Invalid links, login/private URLs, file permissions, and network failures have clear reasons');
  console.log('✓ Failed URL responses log status and response body');
} finally {
  globalThis.fetch = originalFetch;
  fs.readFileSync = originalReadFile;
  console.error = originalConsoleError;
}
