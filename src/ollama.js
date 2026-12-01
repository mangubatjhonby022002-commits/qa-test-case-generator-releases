// Local Ollama API client for offline, API-key-free test case generation.
// Targets http://localhost:11434 by default with conservative VRAM settings for 6 GB GPUs.

const DEFAULT_OLLAMA_URL = 'http://localhost:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen3:4b';
const DEFAULT_NUM_CTX = 8192;
const DEFAULT_TEMPERATURE = 0.2;
const OLLAMA_REQUEST_TIMEOUT_MS = 180000;

function normalizeOllamaUrl(url) {
  const raw = String(url || process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL).trim();
  return (raw || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
}

function getOllamaModel(model) {
  const raw = String(model || process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim();
  return raw || DEFAULT_OLLAMA_MODEL;
}

function modelMatches(installedName, requestedName) {
  const a = String(installedName || '').toLowerCase().trim();
  const b = String(requestedName || '').toLowerCase().trim();
  if (!a || !b) return false;
  if (a === b) return true;
  // Ollama tags "qwen3:4b" vs "qwen3:4b-instruct" or "llama3" vs "llama3:latest"
  if (!b.includes(':') && a === `${b}:latest`) return true;
  return false;
}

/**
 * Check whether the local Ollama server is reachable and has the requested model installed.
 */
async function testOllamaConnection({
  url,
  model,
  fetchImpl = globalThis.fetch
} = {}) {
  const baseUrl = normalizeOllamaUrl(url);
  const targetModel = getOllamaModel(model);
  if (typeof fetchImpl !== 'function') {
    return { ok: false, running: false, modelInstalled: false, models: [], message: 'HTTP fetch is not available in this runtime.' };
  }

  let res;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(5000)
      : undefined;
    res = await fetchImpl(`${baseUrl}/api/tags`, { method: 'GET', signal });
  } catch (err) {
    return {
      ok: false,
      running: false,
      modelInstalled: false,
      models: [],
      message: `Ollama is not running at ${baseUrl}. Start Ollama (open the Ollama app or run "ollama serve") and try again.`
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      running: false,
      modelInstalled: false,
      models: [],
      message: `Ollama at ${baseUrl} returned HTTP ${res.status}. Ensure Ollama is running properly.`
    };
  }

  let models = [];
  try {
    const data = await res.json();
    models = (Array.isArray(data?.models) ? data.models : []).map(m => String(m?.name || m?.model || '').trim()).filter(Boolean);
  } catch (_) {}

  const installed = models.some(m => modelMatches(m, targetModel));
  if (!installed) {
    return {
      ok: false,
      running: true,
      modelInstalled: false,
      models,
      message: `Ollama is running, but model "${targetModel}" is not installed. Run: ollama pull ${targetModel}`
    };
  }

  return {
    ok: true,
    running: true,
    modelInstalled: true,
    models,
    message: `Connected to Ollama (${baseUrl}). Model "${targetModel}" is ready.`
  };
}

/**
 * Call local Ollama /api/chat with conservative memory settings (num_ctx: 8192, temperature: 0.2).
 */
async function callOllama({
  prompt,
  url,
  model,
  numCtx = Number(process.env.OLLAMA_NUM_CTX || DEFAULT_NUM_CTX),
  temperature = Number(process.env.OLLAMA_TEMPERATURE ?? DEFAULT_TEMPERATURE),
  timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || OLLAMA_REQUEST_TIMEOUT_MS),
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = normalizeOllamaUrl(url);
  const targetModel = getOllamaModel(model);
  const safeCtx = Number.isFinite(numCtx) && numCtx >= 2048 ? numCtx : DEFAULT_NUM_CTX;
  const safeTemp = Number.isFinite(temperature) ? temperature : DEFAULT_TEMPERATURE;

  const sendChat = async (includeThinkFlag) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload = {
        model: targetModel,
        stream: false,
        format: 'json',
        ...(includeThinkFlag ? { think: false } : {}),
        options: {
          temperature: safeTemp,
          num_ctx: safeCtx,
          num_predict: Number(process.env.OLLAMA_MAX_TOKENS || 4096)
        },
        messages: [
          {
            role: 'system',
            content: 'You are a senior QA engineer. Always output valid, complete JSON matching the exact requested schema. Never include markdown fences or commentary outside JSON.'
          },
          { role: 'user', content: prompt }
        ]
      };
      const res = await fetchImpl(`${baseUrl}/api/chat`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const body = await res.text();
      return { res, body };
    } catch (err) {
      if (controller.signal.aborted) {
        const timeoutErr = new Error(`Ollama request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
        timeoutErr.code = 'OLLAMA_TIMEOUT';
        throw timeoutErr;
      }
      const netErr = new Error(`Ollama is not running at ${baseUrl}. Start Ollama (open the Ollama app or run "ollama serve") and try again. (${err.message})`);
      netErr.code = 'OLLAMA_UNREACHABLE';
      throw netErr;
    } finally {
      clearTimeout(timer);
    }
  };

  let { res, body } = await sendChat(true);
  // Older Ollama versions may reject the `think` field with HTTP 400
  if (res.status === 400 && /think/i.test(body)) {
    ({ res, body } = await sendChat(false));
  }

  if (res.status === 404 || (res.status === 400 && /model.*not found/i.test(body))) {
    const err = new Error(`Ollama model "${targetModel}" is not installed. Run: ollama pull ${targetModel}`);
    err.code = 'OLLAMA_MODEL_MISSING';
    throw err;
  }
  if (!res.ok) {
    throw new Error(`Ollama error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(body);
  } catch (_) {
    throw new Error(`Ollama returned invalid API JSON: ${body.slice(0, 200)}`);
  }

  const text = String(data?.message?.content ?? data?.response ?? '');
  const finish = data?.done_reason || (data?.done ? 'stop' : 'length');
  return { text, finish };
}

module.exports = {
  DEFAULT_OLLAMA_URL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_NUM_CTX,
  DEFAULT_TEMPERATURE,
  normalizeOllamaUrl,
  getOllamaModel,
  testOllamaConnection,
  callOllama
};
