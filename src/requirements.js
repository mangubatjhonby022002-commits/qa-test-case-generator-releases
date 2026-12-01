// Requirement extraction, 3-5 requirement batching, structured JSON validation,
// duplicate scenario detection, and resumable checkpoint persistence.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_BATCH_SIZE = 4; // 3-5 requirements per batch
const MAX_BATCH_CHARS = 12000; // fits comfortably inside 8,192-token context with prompt + output headroom

const normText = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const wordSet = s => new Set(normText(s).split(' ').filter(w => w.length > 2));

function jaccardSimilar(a, b, threshold = 0.85) {
  const A = wordSet(a);
  const B = wordSet(b);
  if (!A.size || !B.size) return normText(a) === normText(b);
  let hit = 0;
  for (const t of A) if (B.has(t)) hit++;
  return hit / (A.size + B.size - hit) >= threshold;
}

/**
 * Split a long single requirement block on line/sentence boundaries without dropping any text.
 */
function splitOversizedBlock(block, maxChars = 6000) {
  if (block.length <= maxChars) return [block];
  const lines = block.split('\n');
  const parts = [];
  let cur = '';
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > maxChars) {
      parts.push(cur.trim());
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  // Fallback if a single line itself exceeds maxChars
  const final = [];
  for (const p of parts) {
    if (p.length <= maxChars) { final.push(p); continue; }
    for (let i = 0; i < p.length; i += maxChars) {
      final.push(p.slice(i, i + maxChars));
    }
  }
  return final;
}

/**
 * Extract discrete requirements from BRD/module text.
 * Never truncates or drops requirements.
 */
function extractRequirements(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return [];

  const lines = raw.split('\n');
  // Requirement boundary patterns:
  // - Explicit IDs: FR-1, REQ-01, BR_2, UC-3, NFR-1, CR-12, etc.
  // - Numbered items / sub-sections: 1. Title, 3.1.2 ..., 1) ...
  // - Markdown headings: ## ...
  const reqStartRe = /^\s*(?:#{1,6}\s+\S|(?:FR|REQ|BR|UC|CR|AR|SR|NFR|TC)[-_ ]?\d+\b|\d+(?:\.\d+){0,3}[.)]\s+\S)/i;

  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (reqStartRe.test(line) && current.length) {
      const joined = current.join('\n').trim();
      if (joined) blocks.push(joined);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
  }

  // Merge tiny heading-only blocks (e.g. a 1-line "## Overview" heading) into the following block,
  // but never merge actual single-line requirement items (REQ-01 ..., sentences ending with '.', etc.).
  const reqIdLineRe = /^\s*(?:FR|REQ|BR|UC|CR|AR|SR|NFR|TC)[-_ ]?\d+\b/i;
  const merged = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const isShortHeading =
      b.split('\n').length === 1 &&
      b.length < 70 &&
      !reqIdLineRe.test(b) &&
      !/[.!?]$/.test(b.trim()) &&
      i + 1 < blocks.length;
    if (isShortHeading) {
      blocks[i + 1] = `${b}\n${blocks[i + 1]}`;
    } else {
      merged.push(b);
    }
  }

  // If no explicit requirement markers split it (or only 1 block for a long text), split by double-newline paragraphs or bullets
  let items = merged;
  if (items.length <= 1 && raw.length > 1200) {
    const paras = raw.split(/\n\s*\n+/).map(p => p.trim()).filter(Boolean);
    if (paras.length > 1) {
      items = paras;
    } else {
      const bullets = [];
      let cur = [];
      for (const line of lines) {
        if (/^\s*[-*•]\s+\S/.test(line) && cur.length) {
          bullets.push(cur.join('\n').trim());
          cur = [line];
        } else {
          cur.push(line);
        }
      }
      if (cur.length) bullets.push(cur.join('\n').trim());
      if (bullets.length > 1) items = bullets;
    }
  }

  // Ensure no individual item exceeds safe prompt limits
  return items.flatMap(b => splitOversizedBlock(b, 6000));
}

/**
 * Group extracted requirements into batches of 3-5 requirements (default 4)
 * while respecting maxBatchChars so each batch fits inside an 8,192-token context window.
 */
function batchRequirements(requirements, { batchSize = DEFAULT_BATCH_SIZE, maxBatchChars = MAX_BATCH_CHARS } = {}) {
  const list = Array.isArray(requirements) ? requirements.filter(r => String(r || '').trim()) : [];
  if (!list.length) return [];

  const target = Math.min(5, Math.max(3, Number(batchSize) || DEFAULT_BATCH_SIZE));
  const batches = [];
  let cur = [];
  let curChars = 0;

  for (const req of list) {
    const len = req.length;
    if (cur.length >= target || (cur.length > 0 && curChars + len + 2 > maxBatchChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(req);
    curChars += len + 2;
  }
  if (cur.length) batches.push(cur);

  // If the trailing batch has only 1-2 items and the previous batch has 4-5 items, rebalance to keep batches near 3-5
  if (batches.length >= 2) {
    const last = batches[batches.length - 1];
    const prev = batches[batches.length - 2];
    while (last.length < 3 && prev.length > 3) {
      const moved = prev[prev.length - 1];
      const prevChars = last.reduce((n, s) => n + s.length + 2, 0);
      if (prevChars + moved.length > maxBatchChars) break;
      last.unshift(prev.pop());
    }
  }

  return batches.map((reqs, idx) => ({
    batchIndex: idx,
    requirements: reqs,
    text: reqs.join('\n\n')
  }));
}

/**
 * Validate structured JSON returned by the AI for test cases.
 * Throws descriptive errors on malformed or incomplete payloads so retry handling can re-prompt.
 */
function validateTestCasesPayload(parsed, { allowEmpty = false } = {}) {
  if (!parsed || (typeof parsed !== 'object' && !Array.isArray(parsed))) {
    throw new Error('AI response JSON is not an object or array.');
  }
  const rawCases = Array.isArray(parsed) ? parsed : parsed.testCases;
  if (!Array.isArray(rawCases)) {
    throw new Error('AI response JSON is missing a "testCases" array.');
  }
  if (!rawCases.length && !allowEmpty) {
    throw new Error('AI response returned an empty "testCases" array.');
  }

  const valid = [];
  let incomplete = 0;
  for (const tc of rawCases) {
    if (!tc || typeof tc !== 'object') { incomplete++; continue; }
    const title = String(tc.title ?? '').trim();
    const steps = Array.isArray(tc.steps)
      ? tc.steps.map(s => String(s || '').trim()).filter(Boolean).join('\n')
      : String(tc.steps ?? '').trim();
    const expected = Array.isArray(tc.expectedResult)
      ? tc.expectedResult.map(s => String(s || '').trim()).filter(Boolean).join('\n')
      : String(tc.expectedResult ?? '').trim();

    if (!title || !steps || !expected) {
      incomplete++;
      continue;
    }
    valid.push(tc);
  }

  if (rawCases.length > 0 && valid.length === 0) {
    throw new Error(`All ${rawCases.length} test case(s) were incomplete (missing title, steps, or expectedResult).`);
  }

  return { validCount: valid.length, incompleteCount: incomplete };
}

/**
 * Validate consolidated workbook specs right before Excel export.
 */
function validateWorkbookSpecs(specs) {
  if (!Array.isArray(specs) || !specs.length) {
    throw new Error('Validation failed: no module sheets to export.');
  }
  for (const spec of specs) {
    if (!spec.name || !String(spec.name).trim()) {
      throw new Error('Validation failed: a module worksheet has an empty name.');
    }
    if (!Array.isArray(spec.testCases) || !spec.testCases.length) {
      throw new Error(`Validation failed: worksheet "${spec.name}" has no test cases.`);
    }
    for (const tc of spec.testCases) {
      if (!String(tc.title || '').trim() || !String(tc.steps || '').trim() || !String(tc.expectedResult || '').trim()) {
        throw new Error(`Validation failed: test case "${tc.title || '(untitled)'}" in "${spec.name}" is missing required fields (title, steps, or expectedResult).`);
      }
    }
  }
  return true;
}

/**
 * Detect and skip duplicate scenarios / test cases within and across batches.
 */
function dedupeTestCases(newCases, existingCases = []) {
  const unique = [];
  let skipped = 0;
  const pool = [...existingCases];

  for (const tc of newCases) {
    const portal = normText(tc.portal || 'Admin Portal');
    const scenario = normText(tc.scenario || tc.module || 'General');
    const title = normText(tc.title || '');
    if (!title) { skipped++; continue; }

    const dup = pool.some(prev => {
      const pPortal = normText(prev.portal || 'Admin Portal');
      if (pPortal !== portal) return false;
      const pTitle = normText(prev.title || '');
      if (pTitle === title) return true;
      const pScenario = normText(prev.scenario || prev.module || 'General');
      if (pScenario === scenario && jaccardSimilar(prev.title, tc.title, 0.85)) return true;
      if (jaccardSimilar(`${pScenario} ${prev.title}`, `${scenario} ${tc.title}`, 0.9)) return true;
      return false;
    });

    if (dup) {
      skipped++;
    } else {
      unique.push(tc);
      pool.push(tc);
    }
  }
  return { unique, skipped };
}

// ---- Resumable checkpoint persistence ----

function computeCheckpointKey({ text, mode, provider, model, moduleHint = '', portalHint = 'Auto' }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ text: String(text || ''), mode, provider, model, moduleHint, portalHint }))
    .digest('hex')
    .slice(0, 24);
}

function checkpointPath(dir, key) {
  return path.join(dir, `${String(key).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

function loadCheckpoint(dir, key) {
  if (!dir || !key) return null;
  const p = checkpointPath(dir, key);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch (_) {
    return null;
  }
}

function saveCheckpoint(dir, key, data) {
  if (!dir || !key) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(checkpointPath(dir, key), JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.warn(`[Checkpoint] Could not save ${key}:`, err.message);
  }
}

function clearCheckpoint(dir, key) {
  if (!dir || !key) return;
  const p = checkpointPath(dir, key);
  try {
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  } catch (_) {}
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  MAX_BATCH_CHARS,
  extractRequirements,
  batchRequirements,
  validateTestCasesPayload,
  validateWorkbookSpecs,
  dedupeTestCases,
  computeCheckpointKey,
  loadCheckpoint,
  saveCheckpoint,
  clearCheckpoint
};
