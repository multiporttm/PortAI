/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// OpenEnd API for developers (OpenAI-compatible) and "bring your own key".
//
// OpenEnd API keys: a key is shown once to its creator and kept in their browser.
// The server stores only SHA-256(key), so a leaked database reveals no keys.
// Each key has the same free limits as one person using the PortAI website.
//
// Your own key: the browser sends the person's provider key with each message.
// The server passes it to that provider for this one request and never stores
// or logs it. Only providers in PROVIDERS can be reached (no arbitrary URLs).

import { handleChat, buildConfig } from './portai-core.mjs';
import { rateLimit } from './portai-ratelimit.mjs';
import { clientId, CLIENT_HEADER } from './portai-privacy.mjs';
export { PROVIDERS, parseOwnKey } from './portai-providers.mjs';

// ---------- OpenEnd API keys ----------

const KEY_RE = /^pai_[0-9a-f]{40}$/;
const memoryKeys = new Map(); // used only when no database is connected (local development)
let tableReady;

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function ensureTable(db) {
  tableReady ||= db.prepare('CREATE TABLE IF NOT EXISTS api_keys (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_used INTEGER)').run()
    .catch((e) => { tableReady = undefined; throw e; });
  return tableReady;
}

const json = (status, obj, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});

/** POST /api/keys: create a key. DELETE /api/keys (Authorization: Bearer key): revoke it. */
export async function handleKeys(request, env) {
  if (request.method === 'POST') {
    const limited = await rateLimit(env, 'keycreate', clientId(request), { perMinute: 3, perDay: 5 });
    if (!limited.ok) return json(429, { error: 'You can create up to 5 API keys a day. Try again tomorrow.' }, { 'Retry-After': String(limited.retryAfter || 60) });
    const key = `pai_${[...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    const hash = await sha256hex(key);
    if (env.DB) {
      await ensureTable(env.DB);
      await env.DB.prepare('INSERT INTO api_keys (hash, created_at) VALUES (?, ?)').bind(hash, Date.now()).run();
    } else memoryKeys.set(hash, Date.now());
    return json(201, { key });
  }
  if (request.method === 'DELETE') {
    const key = bearer(request);
    if (!KEY_RE.test(key)) return json(400, { error: 'Send the key to revoke as "Authorization: Bearer pai_..."' });
    const hash = await sha256hex(key);
    if (env.DB) { await ensureTable(env.DB); await env.DB.prepare('DELETE FROM api_keys WHERE hash = ?').bind(hash).run(); } else memoryKeys.delete(hash);
    return json(200, { revoked: true });
  }
  return json(405, { error: 'Method not allowed.' }, { Allow: 'POST, DELETE' });
}

const bearer = (request) => (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();

/** The key's hash if it is a valid OpenEnd API key, else null. */
export async function checkKey(env, key) {
  if (!KEY_RE.test(key)) return null;
  const hash = await sha256hex(key);
  if (!env.DB) return memoryKeys.has(hash) ? hash : null;
  await ensureTable(env.DB);
  const row = await env.DB.prepare('SELECT last_used FROM api_keys WHERE hash = ?').bind(hash).first();
  if (!row) return null;
  if (!row.last_used || Date.now() - row.last_used > 3_600_000) { // day-level "last used", not every request
    await env.DB.prepare('UPDATE api_keys SET last_used = ? WHERE hash = ?').bind(Date.now(), hash).run().catch(() => {});
  }
  return hash;
}

// ---------- OpenAI-compatible endpoints ----------

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
const apiError = (status, message, type = 'invalid_request_error') => json(status, { error: { message, type } }, CORS);

/** GET /v1/models */
export function handleModels(env) {
  const cfg = buildConfig(env);
  return json(200, {
    object: 'list',
    data: cfg.models.map((m) => ({ id: m.label.toLowerCase().replace(/\s+/g, '-'), object: 'model', owned_by: 'portai', name: `${m.label} (${m.base || m.id})`, upstream: m.id, per_day: m.perDay || null })),
  }, CORS);
}

/** "regular", "Pro", "@cf/openai/gpt-oss-120b" ... -> PortAI model id */
export function resolveModel(cfg, name) {
  if (!name) return cfg.models[0]?.id;
  const n = String(name).toLowerCase().replace(/[\s_]+/g, '-');
  return cfg.models.find((m) => m.id === name || m.label.toLowerCase().replace(/\s+/g, '-') === n || m.label.toLowerCase().replace(/\W/g, '') === n.replace(/\W/g, ''))?.id;
}

/** Turn OpenAI chat messages into PortAI's format (system messages become instructions on the first user message). */
export function fromOpenAIMessages(list) {
  if (!Array.isArray(list)) return null;
  const system = [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') return null;
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
    const text = parts.filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
    const images = parts.filter((p) => p?.type === 'image_url').map((p) => (typeof p.image_url === 'string' ? p.image_url : p.image_url?.url)).filter(Boolean);
    if (m.role === 'system' || m.role === 'developer') { system.push(text); continue; }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    out.push(images.length && m.role === 'user' ? { role: m.role, content: text, images } : { role: m.role, content: text });
  }
  const first = out.find((m) => m.role === 'user');
  if (system.length && first) first.content = `[Instructions from the app developer: ${system.join('\n')}]\n\n${first.content}`;
  return out;
}

/** POST /v1/chat/completions */
export async function handleCompletions(request, env) {
  const key = bearer(request);
  if (!key) return apiError(401, 'Missing API key. Create one at https://portai.multiportllc.com (👤 menu → 🔑 API) and send it as "Authorization: Bearer pai_...".', 'authentication_error');
  const hash = await checkKey(env, key);
  if (!hash) return apiError(401, 'Invalid or revoked OpenEnd API key.', 'authentication_error');
  let body;
  try { body = await request.json(); } catch { return apiError(400, 'Invalid JSON body.'); }
  const cfg = buildConfig(env);
  const model = resolveModel(cfg, body?.model);
  if (!model) return apiError(404, `Unknown model "${body?.model}". See GET /v1/models.`, 'not_found_error');
  const messages = fromOpenAIMessages(body?.messages);
  if (!messages?.length) return apiError(400, 'messages must be a non-empty array of {role, content}.');

  const search = body.portai_search === true ? true : body.portai_search === 'auto' ? 'auto' : false;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.set(CLIENT_HEADER, `key:${hash.slice(0, 28)}`); // limits are counted per API key
  const inner = new Request('https://portai.internal/api/chat', { method: 'POST', headers, body: JSON.stringify({ model, messages, temperature: body.temperature, search }) });
  const result = await handleChat(inner, env);
  if (result instanceof Response) {
    const err = await result.json().catch(() => ({}));
    return apiError(result.status, err.error || 'Request failed.', result.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
  }

  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const name = String(body.model || cfg.models[0].label.toLowerCase());
  const events = portaiEvents(result.response.body);

  if (body.stream) {
    const enc = new TextEncoder();
    const chunk = (delta, finish = null) => enc.encode(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: name, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const stream = new ReadableStream({
      async start(ctrl) {
        ctrl.enqueue(chunk({ role: 'assistant', content: '' }));
        for await (const ev of events) {
          if (ev.delta) ctrl.enqueue(chunk({ content: ev.delta }));
          if (ev.error) { ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: ev.error, type: 'api_error' } })}\n\n`)); break; }
        }
        ctrl.enqueue(chunk({}, 'stop'));
        ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
        ctrl.close();
      },
    });
    return { response: new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } }), done: result.done };
  }

  let text = '';
  const sources = [];
  for await (const ev of events) {
    if (ev.delta) text += ev.delta;
    if (ev.sources) sources.push(...ev.sources);
    if (ev.error) return { response: apiError(/limit|share of/i.test(ev.error) ? 429 : 502, ev.error, /limit|share of/i.test(ev.error) ? 'rate_limit_error' : 'api_error'), done: result.done };
  }
  return {
    response: json(200, {
      id, object: 'chat.completion', created, model: name,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      ...(sources.length ? { portai_sources: sources } : {}),
    }, CORS),
    done: result.done,
  };
}

/** Read PortAI's own event stream ("data: {...}" lines). */
async function* portaiEvents(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch { /* ignore */ }
    }
  }
}
