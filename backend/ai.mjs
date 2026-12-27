import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, STORAGE_DIR, nowIso, uid } from './db.mjs';

const SECRET_FILE = path.join(STORAGE_DIR, '.secret.key');

function loadMasterKey() {
  if (process.env.APP_ENCRYPTION_KEY) {
    return crypto.createHash('sha256').update(process.env.APP_ENCRYPTION_KEY).digest();
  }
  if (fs.existsSync(SECRET_FILE)) {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) return buf;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

const MASTER_KEY = loadMasterKey();

export function encryptSecret(plaintext) {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(ciphertext) {
  if (!ciphertext || typeof ciphertext !== 'string') return '';
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function getRawAiSettings() {
  return db.prepare('SELECT * FROM ai_settings WHERE id = 1').get();
}

export function sanitizeAiSettings(row) {
  return {
    provider: row.provider,
    model: row.model,
    base_url: row.base_url,
    has_key: Boolean(row.encrypted_api_key),
    monthly_request_limit: Number(row.monthly_request_limit || 0),
    input_price_per_1k: row.input_price_per_1k ?? null,
    output_price_per_1k: row.output_price_per_1k ?? null,
    fallback_enabled: Boolean(row.fallback_enabled),
    fallback_model: row.fallback_model || 'llama3.2',
    fallback_url: row.fallback_url || 'http://127.0.0.1:11434',
    enabled: Boolean(row.enabled),
  };
}

export function getMonthlyUsage() {
  const monthPrefix = new Date().toISOString().slice(0, 7); // YYYY-MM
  const agg = db.prepare(`
    SELECT
      COUNT(*) AS requests,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(estimated_cost), 0) AS estimated_cost
    FROM ai_usage
    WHERE substr(created_at, 1, 7) = ?
  `).get(monthPrefix);

  return {
    requests: Number(agg?.requests || 0),
    input_tokens: Number(agg?.input_tokens || 0),
    output_tokens: Number(agg?.output_tokens || 0),
    estimated_cost: Number(agg?.estimated_cost || 0),
  };
}

export function getUsageHistory(limit = 25) {
  return db.prepare(`
    SELECT id, provider, feature, status, latency_ms, input_tokens, output_tokens, estimated_cost, created_at
    FROM ai_usage
    ORDER BY created_at DESC
    LIMIT ?
  `).all(limit);
}

function logUsage({ userId, provider, feature, status, latencyMs, inputTokens, outputTokens, inputPrice, outputPrice }) {
  let cost = 0;
  if (inputPrice != null && outputPrice != null) {
    cost = (inputTokens / 1000) * Number(inputPrice) + (outputTokens / 1000) * Number(outputPrice);
  }
  db.prepare(`
    INSERT INTO ai_usage (id, user_id, provider, feature, status, latency_ms, input_tokens, output_tokens, estimated_cost, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    uid(),
    userId || null,
    provider,
    feature,
    status,
    Math.max(0, Math.round(latencyMs)),
    Math.max(0, Math.round(inputTokens || 0)),
    Math.max(0, Math.round(outputTokens || 0)),
    cost,
    nowIso()
  );
}

function defaultBaseUrl(provider) {
  if (provider === 'ollama') return 'http://127.0.0.1:11434';
  if (provider === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  if (provider === 'openai') return 'https://api.openai.com/v1';
  return '';
}

async function fetchJsonWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { ok: res.ok, status: res.status, json, rawText: text };
  } finally {
    clearTimeout(timer);
  }
}

async function invokeSingleProvider({ provider, model, baseUrl, apiKey, systemPrompt, userPrompt }) {
  const cleanBase = (baseUrl || defaultBaseUrl(provider)).replace(/\/+$/, '');
  if (!cleanBase) {
    throw new Error('عنوان المزود غير مضبوط.');
  }
  if (!model) {
    throw new Error('اسم النموذج غير مضبوط.');
  }

  if (provider === 'ollama') {
    const url = `${cleanBase}/api/chat`;
    const resp = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(resp.json?.error || `Ollama رد برمز ${resp.status}`);
    }
    const text = resp.json?.message?.content || '';
    if (!text.trim()) throw new Error('Ollama لم يُرجع نصًا.');
    return {
      text: text.trim(),
      inputTokens: Number(resp.json?.prompt_eval_count || 0),
      outputTokens: Number(resp.json?.eval_count || 0),
    };
  }

  if (provider === 'gemini') {
    if (!apiKey) throw new Error('مفتاح Gemini API غير محفوظ.');
    const url = `${cleanBase}/models/${encodeURIComponent(model)}:generateContent`;
    const resp = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      }),
    });
    if (!resp.ok) {
      throw new Error(resp.json?.error?.message || `Gemini رد برمز ${resp.status}`);
    }
    const text = (resp.json?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini لم يُرجع إجابة نصية.');
    const usage = resp.json?.usageMetadata || {};
    return {
      text,
      inputTokens: Number(usage.promptTokenCount || 0),
      outputTokens: Number(usage.candidatesTokenCount || 0),
    };
  }

  if (provider === 'openai') {
    if (!apiKey) throw new Error('مفتاح OpenAI API غير محفوظ.');
    const url = `${cleanBase}/responses`;
    const resp = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        instructions: systemPrompt,
        input: userPrompt,
      }),
    });
    if (!resp.ok) {
      throw new Error(resp.json?.error?.message || `OpenAI رد برمز ${resp.status}`);
    }
    let text = resp.json?.output_text || '';
    if (!text && Array.isArray(resp.json?.output)) {
      text = resp.json.output
        .flatMap((item) => item.content || [])
        .map((c) => c.text || '')
        .join('');
    }
    if (!text.trim()) throw new Error('OpenAI لم يُرجع نصًا.');
    const usage = resp.json?.usage || {};
    return {
      text: text.trim(),
      inputTokens: Number(usage.input_tokens || 0),
      outputTokens: Number(usage.output_tokens || 0),
    };
  }

  if (provider === 'compatible') {
    const url = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const resp = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(resp.json?.error?.message || `المزود المتوافق رد برمز ${resp.status}`);
    }
    const text = resp.json?.choices?.[0]?.message?.content || '';
    if (!text.trim()) throw new Error('المزود لم يُرجع نصًا.');
    const usage = resp.json?.usage || {};
    return {
      text: text.trim(),
      inputTokens: Number(usage.prompt_tokens || 0),
      outputTokens: Number(usage.completion_tokens || 0),
    };
  }

  throw new Error('مزود غير مدعوم.');
}

export async function testAiConnection(userId, override = {}) {
  const stored = getRawAiSettings();
  const provider = override.provider || stored.provider;
  const model = (override.model ?? stored.model ?? '').trim();
  const baseUrl = (override.base_url ?? stored.base_url ?? '').trim();
  const rawKey = (override.api_key || '').trim();
  const apiKey = rawKey || decryptSecret(stored.encrypted_api_key);

  const started = Date.now();
  try {
    const out = await invokeSingleProvider({
      provider,
      model,
      baseUrl,
      apiKey,
      systemPrompt: 'You are a connectivity test endpoint. Reply briefly with OK.',
      userPrompt: 'Ping',
    });
    const latencyMs = Date.now() - started;
    logUsage({
      userId,
      provider,
      feature: 'test',
      status: 'ok',
      latencyMs,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      inputPrice: stored.input_price_per_1k,
      outputPrice: stored.output_price_per_1k,
    });
    return { ok: true, message: `تم الاتصال بنجاح بمزود ${provider} (${model}).`, latency_ms: latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - started;
    logUsage({
      userId,
      provider,
      feature: 'test',
      status: 'error',
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      inputPrice: null,
      outputPrice: null,
    });
    return {
      ok: false,
      message: `تعذر الاتصال بالمزود (${provider}): ${err?.name === 'AbortError' ? 'انتهى وقت الانتظار' : (err?.message || 'خطأ غير معروف')}`,
      latency_ms: latencyMs,
    };
  }
}

export async function runAiTask({ userId, feature, systemPrompt, userPrompt }) {
  const stored = getRawAiSettings();
  if (!stored || !stored.enabled) {
    const err = new Error('طلبات الذكاء الاصطناعي غير مفعّلة حاليًا. يمكن للمسؤول ضبط وتفعيل مزود حقيقي من «إعدادات AI»، وباقي ميزات المنصة تعمل بالكامل بدونها.');
    err.status = 503;
    throw err;
  }

  const limit = Number(stored.monthly_request_limit || 0);
  if (limit > 0) {
    const usage = getMonthlyUsage();
    if (usage.requests >= limit) {
      const err = new Error('تم الوصول إلى الحد الشهري لطلبات الذكاء الاصطناعي المضبوط من المسؤول.');
      err.status = 429;
      throw err;
    }
  }

  const apiKey = decryptSecret(stored.encrypted_api_key);
  const started = Date.now();
  try {
    const out = await invokeSingleProvider({
      provider: stored.provider,
      model: stored.model,
      baseUrl: stored.base_url,
      apiKey,
      systemPrompt,
      userPrompt,
    });
    logUsage({
      userId,
      provider: stored.provider,
      feature,
      status: 'ok',
      latencyMs: Date.now() - started,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      inputPrice: stored.input_price_per_1k,
      outputPrice: stored.output_price_per_1k,
    });
    return out.text;
  } catch (primaryErr) {
    logUsage({
      userId,
      provider: stored.provider,
      feature,
      status: 'error',
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      inputPrice: null,
      outputPrice: null,
    });

    // Explicit opt-in local Ollama fallback only; never silently falls back to a paid provider
    if (stored.fallback_enabled && stored.provider !== 'ollama') {
      const fbStart = Date.now();
      try {
        const fbOut = await invokeSingleProvider({
          provider: 'ollama',
          model: stored.fallback_model || 'llama3.2',
          baseUrl: stored.fallback_url || 'http://127.0.0.1:11434',
          apiKey: '',
          systemPrompt,
          userPrompt,
        });
        logUsage({
          userId,
          provider: 'ollama (fallback)',
          feature,
          status: 'ok',
          latencyMs: Date.now() - fbStart,
          inputTokens: fbOut.inputTokens,
          outputTokens: fbOut.outputTokens,
          inputPrice: 0,
          outputPrice: 0,
        });
        return fbOut.text;
      } catch (fbErr) {
        logUsage({
          userId,
          provider: 'ollama (fallback)',
          feature,
          status: 'error',
          latencyMs: Date.now() - fbStart,
          inputTokens: 0,
          outputTokens: 0,
          inputPrice: null,
          outputPrice: null,
        });
      }
    }

    const err = new Error(`تعذر الحصول على رد من مزود الذكاء الاصطناعي (${stored.provider}): ${primaryErr?.message || 'غير متاح حاليًا'}`);
    err.status = 502;
    throw err;
  }
}
