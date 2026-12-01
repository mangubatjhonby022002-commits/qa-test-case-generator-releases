import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const envKeys = ['GEMINI_API_KEY', 'GEMINI_DELAY_MS', 'GEMINI_MAX_RETRIES', 'GEMINI_MODEL'];
const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
process.env.GEMINI_API_KEY = 'test-key';
process.env.GEMINI_DELAY_MS = '0';
process.env.GEMINI_MAX_RETRIES = '0';
delete process.env.GEMINI_MODEL;

const prompts = [];
const urls = [];
globalThis.fetch = async (url, options) => {
  urls.push(String(url));
  prompts.push(JSON.parse(options.body).contents[0].parts[0].text);
  const result = {
    modules: [{
      moduleName: 'Equipment',
      summary: 'Manage equipment.',
      portals: ['Admin Portal'],
      testCases: [{
        requirementRef: 'REQ-01',
        module: 'Add Equipment',
        title: 'Add equipment successfully',
        type: 'Positive',
        steps: '1. Add equipment.',
        expectedResult: '1. Equipment is saved.'
      }]
    }],
    testCases: [{
      scenario: 'Create Equipment', title: 'Create equipment successfully',
      steps: '1. Add equipment.', expectedResult: '1. Equipment is saved.'
    }]
  };
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] }, finishReason: 'STOP' }]
  }), { status: 200 });
};

try {
  console.log('--- Starting Smoke Single-Call Test Suite ---');
  const { analyzeInput } = require('../src/generator.js');
  const filler = 'Shared BRD context for the test. '.repeat(100);
  const brd = `# 1. Introduction\n${filler}\n\n# 2. Equipment Module Overview\nREQ-01 The user can add equipment.\n\n# 3. Dashboard\nREQ-02 The user can view occupancy.\n${filler}`;
  const result = await analyzeInput({
    text: brd, inputType: 'BRD document', sourceName: 'Long Smoke BRD', mode: 'smoke'
  });

  assert.equal(prompts.length, 1, 'Smoke module identification and test generation must use one Gemini call');
  assert.match(urls[0], /models\/gemini-2\.5-flash-lite:generateContent/);
  assert.match(prompts[0], /single pass/i);
  assert.match(prompts[0], /REQ-01/);
  assert.match(prompts[0], /REQ-02/);
  assert.equal(result.modules[0].moduleName, 'Equipment');
  assert.equal(result.modules[0].testCases.length, 1);

  process.env.GEMINI_MODEL = 'custom-test-model';
  await analyzeInput({ text: 'A user can create equipment.', inputType: 'Issue summary', mode: 'smoke' });
  assert.match(urls[1], /models\/custom-test-model:generateContent/);
  console.log('✓ Long Smoke BRD uses one call, and default/custom model names are honored');
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
