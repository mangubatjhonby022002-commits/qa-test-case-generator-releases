import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { testOllamaConnection, callOllama } = require('../src/ollama.js');
const {
  extractRequirements,
  batchRequirements,
  validateTestCasesPayload,
  dedupeTestCases
} = require('../src/requirements.js');
const { analyzeInput } = require('../src/generator.js');
const { writeWorkbook } = require('../src/templateWriter.js');
const { consolidate } = require('../src/consolidate.js');

const originalFetch = globalThis.fetch;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcgen-ollama-'));

try {
  console.log('--- Starting Local Ollama & Batching Test Suite ---');

  // 1. Connection detection
  {
    const ok = await testOllamaConnection({
      url: 'http://localhost:11434',
      model: 'qwen3:4b',
      fetchImpl: async () => new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), { status: 200 })
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.modelInstalled, true);

    const missing = await testOllamaConnection({
      url: 'http://localhost:11434',
      model: 'qwen3:4b',
      fetchImpl: async () => new Response(JSON.stringify({ models: [{ name: 'llama3:8b' }] }), { status: 200 })
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.running, true);
    assert.equal(missing.modelInstalled, false);
    assert.match(missing.message, /ollama pull qwen3:4b/);

    const down = await testOllamaConnection({
      url: 'http://localhost:11434',
      model: 'qwen3:4b',
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); }
    });
    assert.equal(down.ok, false);
    assert.equal(down.running, false);
    assert.match(down.message, /Ollama is not running/);
    console.log('✓ Test 1: Ollama connection detection handles running, missing model, and offline states');
  }

  // 2. Hardware-safe options & <think> stripping
  {
    let sentBody = null;
    const res = await callOllama({
      prompt: 'test',
      fetchImpl: async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return new Response(JSON.stringify({
          done: true,
          done_reason: 'stop',
          message: { content: '<think>reasoning</think>{"testCases":[{"title":"T1","steps":"1. Do","expectedResult":"1. Done"}]}' }
        }), { status: 200 });
      }
    });
    assert.equal(sentBody.model, 'qwen3:4b');
    assert.equal(sentBody.options.num_ctx, 8192);
    assert.equal(sentBody.options.temperature, 0.2);
    assert.equal(sentBody.format, 'json');
    assert.ok(res.text.includes('"T1"'));
    console.log('✓ Test 2: callOllama uses qwen3:4b, num_ctx=8192, temperature=0.2, format=json');
  }

  // 3. Requirement extraction & 3-5 batching without truncation
  {
    const reqText = Array.from({ length: 10 }, (_, i) =>
      `REQ-${String(i + 1).padStart(2, '0')} User can perform action ${i + 1} with validation ${i + 1}.`
    ).join('\n');
    const reqs = extractRequirements(reqText);
    assert.equal(reqs.length, 10);
    const batches = batchRequirements(reqs, { batchSize: 4 });
    assert.ok(batches.length === 3, `Expected 3 batches, got ${batches.length}`);
    assert.ok(batches.every(b => b.requirements.length >= 3 && b.requirements.length <= 5));
    const reassembled = batches.flatMap(b => b.requirements).join('\n');
    for (let i = 1; i <= 10; i++) {
      assert.ok(reassembled.includes(`REQ-${String(i).padStart(2, '0')}`), `REQ-${i} must not be truncated`);
    }
    console.log('✓ Test 3: 10 requirements batched into 3-5 per batch with zero truncation');
  }

  // 4. Schema validation & duplicate scenario detection
  {
    assert.throws(() => validateTestCasesPayload({ testCases: [] }), /empty/);
    assert.throws(() => validateTestCasesPayload({ testCases: [{ title: 'Only title' }] }), /incomplete/);
    const v = validateTestCasesPayload({
      testCases: [{ title: 'Valid TC', steps: '1. Open', expectedResult: '1. Opened' }]
    });
    assert.equal(v.validCount, 1);

    const { unique, skipped } = dedupeTestCases([
      { portal: 'Admin Portal', scenario: 'Add Item', title: 'Add item with valid fields', steps: '1. A', expectedResult: '1. B' },
      { portal: 'Admin Portal', scenario: 'Add Item', title: 'Add item with valid fields', steps: '1. A', expectedResult: '1. B' },
      { portal: 'Admin Portal', scenario: 'Edit Item', title: 'Edit item successfully', steps: '1. C', expectedResult: '1. D' }
    ]);
    assert.equal(unique.length, 2);
    assert.equal(skipped, 1);
    console.log('✓ Test 4: JSON schema validation and duplicate scenario detection work');
  }

  // 5. Retry on malformed JSON, sequential batching, resumable checkpoint, and Excel export
  {
    let calls = 0;
    let maxConcurrent = 0;
    let activeNow = 0;
    let failBatch2Once = true;

    globalThis.fetch = async (_url, opts) => {
      activeNow++;
      if (activeNow > maxConcurrent) maxConcurrent = activeNow;
      await new Promise(r => setTimeout(r, 5));
      calls++;
      try {
        const body = JSON.parse(opts.body);
        const prompt = body.messages[body.messages.length - 1].content;
        // First attempt of batch 1 returns malformed JSON to test retry
        if (calls === 1) {
          return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{bad json' } }), { status: 200 });
        }
        // Simulate Ollama going offline on batch 2 first time
        if (prompt.includes('Batch 2 of 2') && failBatch2Once) {
          failBatch2Once = false;
          throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
        }
        const isBatch2 = prompt.includes('Batch 2 of 2');
        const payload = isBatch2
          ? {
              moduleName: 'Inventory',
              portals: ['Admin Portal'],
              testCases: [
                { portal: 'Admin Portal', scenario: 'Delete Item', title: 'Delete inventory item', steps: '1. Click delete', expectedResult: '1. Item deleted', description: 'Verify item deletion' },
                // Duplicate of batch 1 to verify cross-batch deduplication
                { portal: 'Admin Portal', scenario: 'Add Item', title: 'Create inventory item', steps: '1. Click add', expectedResult: '1. Item created', description: 'Verify item creation' }
              ]
            }
          : {
              moduleName: 'Inventory',
              portals: ['Admin Portal'],
              testCases: [
                { portal: 'Admin Portal', scenario: 'Add Item', title: 'Create inventory item', steps: '1. Click add', expectedResult: '1. Item created', description: 'Verify item creation' }
              ]
            };
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify(payload) } }), { status: 200 });
      } finally {
        activeNow--;
      }
    };

    const bigModuleText = Array.from({ length: 7 }, (_, i) =>
      `REQ-${i + 1} The user can manage inventory item ${i + 1} on Admin Portal.`
    ).join('\n');

    const ckDir = path.join(tempDir, 'checkpoints');
    // First run: batch 1 retries malformed JSON & succeeds (saved to checkpoint); batch 2 fails (Ollama unreachable)
    await assert.rejects(
      analyzeInput({
        text: bigModuleText,
        inputType: 'Feature description',
        sourceName: 'INV-001',
        moduleHint: 'Inventory',
        provider: 'ollama',
        checkpointDir: ckDir,
        checkpointKey: 'inv-resume-test'
      }),
      /Ollama is not running/
    );
    const callsAfterFailure = calls; // 1 (malformed) + 1 (retry ok) + 1 (batch 2 unreachable) = 3
    assert.equal(callsAfterFailure, 3);

    // Resume run: batch 1 must be loaded from checkpoint (NOT re-called), only batch 2 runs!
    const progressEvents = [];
    const resumed = await analyzeInput({
      text: bigModuleText,
      inputType: 'Feature description',
      sourceName: 'INV-001',
      moduleHint: 'Inventory',
      provider: 'ollama',
      checkpointDir: ckDir,
      checkpointKey: 'inv-resume-test',
      onProgressInfo: info => progressEvents.push(info)
    });

    assert.equal(calls, callsAfterFailure + 1, 'Resumed run must skip completed batch 1');
    assert.equal(maxConcurrent, 1, 'Ollama generation must remain strictly sequential');
    assert.equal(resumed.modules[0].testCases.length, 2, 'Duplicate across batches must be skipped');
    assert.ok(progressEvents.some(e => e.completedBatches === 2 && e.totalBatches === 2 && e.generatedCount === 2));

    // Verify full Excel export with Summary tab + dynamic sheet naming
    const { specs } = consolidate([{ id: 0, name: 'INV-001', analysis: resumed }]);
    const outPath = path.join(tempDir, 'INV-001_TestCases.xlsx');
    const wbRes = await writeWorkbook({
      templatePath: path.resolve('templates/TC_Template.xlsx'),
      outPath,
      specs
    });
    assert.ok(fs.existsSync(outPath));
    assert.deepEqual(wbRes.sheets, ['INV-001(Admin)']);
    console.log('✓ Test 5: Retry, sequential execution, resumable checkpoints, deduplication, and Excel export verified');
  }
} finally {
  globalThis.fetch = originalFetch;
  fs.rmSync(tempDir, { recursive: true, force: true });
}
