/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI MCP server (https://portai.multiportllc.com/mcp): lets Claude (or any MCP
// client) search the chats synced to a PortAI account, read-only.
//
// Chats are end-to-end encrypted, so connecting is an explicit opt-in:
// 1. Claude registers itself (OAuth dynamic client registration) and opens /connect.
// 2. On that page the person enters their passphrase. The browser derives the
//    account login and the chat key and sends them to PortAI once.
// 3. PortAI gives Claude an access token. The chat key is stored only encrypted
//    with that token (which PortAI does not keep, only its SHA-256), so a copy of
//    the database alone can't read any chat.
// 4. When Claude calls a tool, the token unlocks the key in memory for that one
//    request; matching chats are decrypted, searched and returned to Claude.
// Disconnecting (on /connect) or deleting the account removes every token.

import { clientId } from './portai-privacy.mjs';
import { rateLimit } from './portai-ratelimit.mjs';

const ACCESS_TTL = 3600; // seconds
const REFRESH_TTL = 90 * 86400;
const CODE_TTL = 300;
const MAX_CHATS = 300; // newest chats searched per request (keeps each request fast)
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- small helpers ----------

const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
async function sha256(text) { return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))); }
async function sha256hex(text) { return [...await sha256(text)].map((b) => b.toString(16).padStart(2, '0')).join(''); }

/** Encrypt the chat key with a secret (a token or code) that PortAI doesn't store. */
async function seal(raw, secret) {
  const k = await crypto.subtle.importKey('raw', await sha256(`portai/mcp/seal:${secret}`), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, raw));
  return `${b64u(iv)}.${b64u(ct)}`;
}
async function unseal(sealed, secret) {
  const [iv, ct] = String(sealed).split('.').map(fromB64u);
  const k = await crypto.subtle.importKey('raw', await sha256(`portai/mcp/seal:${secret}`), 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, ct));
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
};
const json = (status, obj, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...extra } });
const origin = (request) => new URL(request.url).origin;

const readyFor = new WeakMap(); // per database
function ensureTables(db) {
  if (readyFor.has(db)) return readyFor.get(db);
  const ready = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS mcp_clients (id TEXT PRIMARY KEY, name TEXT, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS mcp_codes (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, sealed TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS mcp_grants (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, client_id TEXT NOT NULL, access_hash TEXT NOT NULL, access_sealed TEXT NOT NULL, access_expires INTEGER NOT NULL, refresh_hash TEXT NOT NULL, refresh_sealed TEXT NOT NULL, refresh_expires INTEGER NOT NULL, created_at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS mcp_grants_access ON mcp_grants (access_hash)'),
    db.prepare('CREATE INDEX IF NOT EXISTS mcp_grants_refresh ON mcp_grants (refresh_hash)'),
    db.prepare('CREATE INDEX IF NOT EXISTS mcp_grants_account ON mcp_grants (account_id)'),
  ]).then(() => Promise.all([
    // Added later: whether the person also allowed saving chats ("Save to PortAI").
    db.prepare('ALTER TABLE mcp_codes ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0').run().catch(() => {}),
    db.prepare('ALTER TABLE mcp_grants ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0').run().catch(() => {}),
  ])).catch((e) => { readyFor.delete(db); throw e; });
  readyFor.set(db, ready);
  return ready;
}

// ---------- OAuth discovery ----------

export function protectedResourceMetadata(request) {
  const o = origin(request);
  return json(200, { resource: `${o}/mcp`, authorization_servers: [o], bearer_methods_supported: ['header'], resource_name: 'PortAI chats', resource_documentation: `${o}/claude-connector` });
}

export function authorizationServerMetadata(request) {
  const o = origin(request);
  return json(200, {
    issuer: o,
    authorization_endpoint: `${o}/connect`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['chats:read', 'chats:write'],
  });
}

const okRedirect = (u) => {
  try {
    const url = new URL(u);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) && !url.hash;
  } catch { return false; }
};

/** POST /oauth/register (RFC 7591 dynamic client registration, public clients only). */
export async function register(request, env) {
  if (!env.DB) return json(501, { error: 'temporarily_unavailable' });
  const limited = await rateLimit(env, 'mcpreg', clientId(request), { perMinute: 10, perDay: 100 });
  if (!limited.ok) return json(429, { error: 'too_many_requests' });
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'invalid_client_metadata', error_description: 'JSON body required.' }); }
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) return json(400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost).' });
  const name = String(body.client_name || 'An app').replace(/[\u0000-\u001f<>]/g, '').slice(0, 80);
  await ensureTables(env.DB);
  const id = `mcp_${random(18)}`;
  await env.DB.prepare('INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').bind(id, name, JSON.stringify(uris), Date.now()).run();
  return json(201, {
    client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  });
}

async function getClient(env, id, redirectUri) {
  if (!env.DB || !/^mcp_[\w-]{20,40}$/.test(String(id))) return null;
  await ensureTables(env.DB);
  const row = await env.DB.prepare('SELECT id, name, redirect_uris FROM mcp_clients WHERE id = ?').bind(id).first();
  if (!row) return null;
  if (redirectUri !== undefined && !JSON.parse(row.redirect_uris).includes(redirectUri)) return null;
  return row;
}

/** GET /oauth/client?client_id&redirect_uri: for the consent page. */
export async function clientInfo(request, env) {
  const u = new URL(request.url);
  const row = await getClient(env, u.searchParams.get('client_id'), u.searchParams.get('redirect_uri'));
  if (!row) return json(400, { error: 'This connection link is not valid. Start connecting again from Claude.' });
  return json(200, { name: row.name, redirectHost: new URL(u.searchParams.get('redirect_uri')).host });
}

async function checkAccount(env, id, auth) {
  if (!/^[a-f0-9]{64}$/.test(String(id)) || !/^[A-Za-z0-9_-]{43}$/.test(String(auth))) return false;
  const row = await env.DB.prepare('SELECT auth_hash FROM accounts WHERE id = ?').bind(id).first();
  if (!row) return false;
  const h = await sha256hex(auth);
  let diff = h.length ^ row.auth_hash.length;
  for (let i = 0; i < h.length; i++) diff |= h.charCodeAt(i) ^ row.auth_hash.charCodeAt(i);
  return diff === 0;
}

/** POST /oauth/approve: the consent page sends the account login + chat key; returns where to send the browser. */
export async function approve(request, env) {
  if (!env.DB) return json(501, { error: 'Accounts are not enabled on this server.' });
  const limited = await rateLimit(env, 'mcpapprove', clientId(request), { perMinute: 10, perDay: 50 });
  if (!limited.ok) return json(429, { error: 'Too many tries. Please wait a minute.' });
  let b;
  try { b = await request.json(); } catch { return json(400, { error: 'Invalid request.' }); }
  const client = await getClient(env, b?.client_id, b?.redirect_uri);
  if (!client) return json(400, { error: 'This connection link is not valid. Start connecting again from Claude.' });
  if (b.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(b.code_challenge))) return json(400, { error: 'This app did not send a valid PKCE challenge.' });
  if (!(await checkAccount(env, b.id, b.auth))) return json(401, { error: 'No PortAI account matches this passphrase.' });
  const raw = (() => { try { return fromB64u(b.key); } catch { return null; } })();
  if (!raw || raw.length !== 32) return json(400, { error: 'Invalid request.' });
  const code = random(32);
  await ensureTables(env.DB);
  await env.DB.prepare('INSERT INTO mcp_codes (hash, account_id, client_id, redirect_uri, challenge, sealed, expires, can_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256hex(code), b.id, client.id, b.redirect_uri, b.code_challenge, await seal(raw, code), Date.now() + CODE_TTL * 1000, b.write === true ? 1 : 0).run();
  const to = new URL(b.redirect_uri);
  to.searchParams.set('code', code);
  if (b.state) to.searchParams.set('state', String(b.state));
  to.searchParams.set('iss', origin(request));
  return json(200, { redirect: to.toString() });
}

async function issue(env, accountId, clientIdValue, raw, grantId, canWrite = 0) {
  const access = `pmcp_${random(32)}`;
  const refresh = `pmcr_${random(32)}`;
  const now = Date.now();
  const row = [await sha256hex(access), await seal(raw, access), now + ACCESS_TTL * 1000, await sha256hex(refresh), await seal(raw, refresh), now + REFRESH_TTL * 1000];
  if (grantId) await env.DB.prepare('UPDATE mcp_grants SET access_hash = ?, access_sealed = ?, access_expires = ?, refresh_hash = ?, refresh_sealed = ?, refresh_expires = ? WHERE id = ?').bind(...row, grantId).run();
  else await env.DB.prepare('INSERT INTO mcp_grants (id, account_id, client_id, access_hash, access_sealed, access_expires, refresh_hash, refresh_sealed, refresh_expires, created_at, can_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(random(12), accountId, clientIdValue, ...row, now, canWrite ? 1 : 0).run();
  return json(200, { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: canWrite ? 'chats:read chats:write' : 'chats:read' });
}

async function formOrJson(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('json')) return request.json().catch(() => ({}));
  return Object.fromEntries(new URLSearchParams(await request.text()));
}

/** POST /oauth/token */
export async function token(request, env) {
  if (!env.DB) return json(501, { error: 'temporarily_unavailable' });
  await ensureTables(env.DB);
  const p = await formOrJson(request);
  const bad = (d) => json(400, { error: 'invalid_grant', error_description: d });
  if (p.grant_type === 'authorization_code') {
    const hash = await sha256hex(String(p.code || ''));
    const row = await env.DB.prepare('SELECT * FROM mcp_codes WHERE hash = ?').bind(hash).first();
    if (!row) return bad('Unknown or used code.');
    await env.DB.prepare('DELETE FROM mcp_codes WHERE hash = ? OR expires < ?').bind(hash, Date.now()).run(); // single use
    if (row.expires < Date.now()) return bad('The code expired.');
    if (p.client_id && p.client_id !== row.client_id) return bad('Wrong client.');
    if (p.redirect_uri && p.redirect_uri !== row.redirect_uri) return bad('Wrong redirect_uri.');
    if (b64u(await sha256(String(p.code_verifier || ''))) !== row.challenge) return bad('PKCE check failed.');
    return issue(env, row.account_id, row.client_id, await unseal(row.sealed, String(p.code)), null, row.can_write);
  }
  if (p.grant_type === 'refresh_token') {
    const rt = String(p.refresh_token || '');
    const row = await env.DB.prepare('SELECT * FROM mcp_grants WHERE refresh_hash = ?').bind(await sha256hex(rt)).first();
    if (!row || row.refresh_expires < Date.now()) return bad('Unknown or expired refresh token.');
    if (p.client_id && p.client_id !== row.client_id) return bad('Wrong client.');
    return issue(env, row.account_id, row.client_id, await unseal(row.refresh_sealed, rt), row.id, row.can_write); // rotates both tokens
  }
  return json(400, { error: 'unsupported_grant_type' });
}

/** POST /oauth/revoke (RFC 7009): revoke one token's connection. */
export async function revoke(request, env) {
  if (!env.DB) return new Response(null, { status: 200, headers: CORS });
  await ensureTables(env.DB);
  const h = await sha256hex(String((await formOrJson(request)).token || ''));
  await env.DB.prepare('DELETE FROM mcp_grants WHERE access_hash = ? OR refresh_hash = ?').bind(h, h).run();
  return new Response(null, { status: 200, headers: CORS });
}

/** POST /oauth/disconnect {id, auth}: remove every connection of an account (from /connect). */
export async function disconnectAll(request, env) {
  if (!env.DB) return json(501, { error: 'Accounts are not enabled on this server.' });
  const limited = await rateLimit(env, 'mcpapprove', clientId(request), { perMinute: 10, perDay: 50 });
  if (!limited.ok) return json(429, { error: 'Too many tries. Please wait a minute.' });
  const b = await request.json().catch(() => ({}));
  if (!(await checkAccount(env, b.id, b.auth))) return json(401, { error: 'No PortAI account matches this passphrase.' });
  await ensureTables(env.DB);
  const r = await env.DB.prepare('DELETE FROM mcp_grants WHERE account_id = ?').bind(b.id).run();
  return json(200, { ok: true, removed: r.meta?.changes ?? 0 });
}

/** Called when an account is deleted. */
export async function forgetAccount(env, accountId) {
  try { await ensureTables(env.DB); await env.DB.prepare('DELETE FROM mcp_grants WHERE account_id = ?').bind(accountId).run(); } catch { /* ignore */ }
}

// ---------- chats ----------

async function loadChats(env, grant, rawKey) {
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const { results } = await env.DB.prepare('SELECT id, data, updated_at FROM chats WHERE account_id = ? AND deleted = 0 ORDER BY updated_at DESC LIMIT ?').bind(grant.account_id, MAX_CHATS).all();
  const out = [];
  for (const r of results || []) {
    try {
      const bytes = fromB64(r.data);
      const chat = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))));
      out.push({
        id: r.id,
        title: String(chat.title || 'Untitled chat'),
        updatedAt: chat.updatedAt || r.updated_at,
        messages: (chat.messages || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.error)
          .map((m) => ({ role: m.role, content: String(m.content || '') + (m.images?.length ? (m.role === 'user' ? ' [image attached]' : ' [image created]') : '') })),
      });
    } catch { /* skip chats that can't be decrypted */ }
  }
  return out;
}

const STOP = new Set('a an the and or of to in on for with is are was were be what how why when who which do does did i me my you your it this that about from at by as can could would should tell show find any some'.split(' '));
const words = (q) => [...new Set(String(q).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'+.#-]*/gu) || [])].filter((w) => w.length > 1 && !STOP.has(w));
const day = (t) => new Date(t).toISOString().slice(0, 10);

export function searchChats(chats, query, limit = 5) {
  const terms = words(query);
  if (!terms.length) return [];
  const phrase = String(query).toLowerCase().trim();
  const scored = [];
  for (const c of chats) {
    let score = 0;
    const hits = [];
    const title = c.title.toLowerCase();
    for (const t of terms) if (title.includes(t)) score += 5;
    c.messages.forEach((m, i) => {
      const text = m.content.toLowerCase();
      let s = 0;
      for (const t of terms) { let at = -1; let n = 0; while ((at = text.indexOf(t, at + 1)) >= 0 && n < 5) n++; s += n; }
      if (phrase.length > 3 && text.includes(phrase)) s += 4;
      if (s) { score += s; hits.push({ i, s }); }
    });
    if (!score) continue;
    const covered = terms.filter((t) => title.includes(t) || c.messages.some((m) => m.content.toLowerCase().includes(t))).length;
    score *= covered / terms.length; // prefer chats that mention every word
    const snippets = hits.sort((a, b) => b.s - a.s).slice(0, 3).sort((a, b) => a.i - b.i).map(({ i }) => {
      const m = c.messages[i];
      const lower = m.content.toLowerCase();
      const at = Math.max(0, Math.min(...terms.map((t) => lower.indexOf(t)).filter((x) => x >= 0)) - 120);
      const text = m.content.slice(at, at + 360).replace(/\s+/g, ' ').trim();
      return `${m.role === 'user' ? 'User' : 'PortAI'}: ${at ? '…' : ''}${text}${at + 360 < m.content.length ? '…' : ''}`;
    });
    scored.push({ id: c.id, title: c.title, date: day(c.updatedAt), score, snippets });
  }
  return scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date)).slice(0, limit);
}

// ---------- MCP (Streamable HTTP, JSON responses, stateless) ----------

const TOOLS = [
  {
    name: 'search_chats',
    title: 'Search PortAI chats',
    description: "Search the user's saved PortAI chat history by keywords and return the best-matching conversations with short excerpts.",
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Keywords to look for, e.g. "python prime function" or "trip to Japan".' }, limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 } }, required: ['query'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_chat',
    title: 'Read a PortAI chat',
    description: 'Read the full text of one PortAI conversation by its chat id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The chat id.' } }, required: ['id'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_recent_chats',
    title: 'List recent PortAI chats',
    description: "List the user's most recent PortAI conversations (titles, dates and ids).",
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// Only listed when the person ticked "Also let it save conversations" on the consent page.
const SAVE_TOOL = {
  name: 'save_chat',
  title: 'Save a chat to PortAI',
  description: "Save a conversation to the user's PortAI account as a new chat, end-to-end encrypted, so it appears in their PortAI chat list.",
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'A short title for the chat.', maxLength: 120 },
      messages: {
        type: 'array', minItems: 1, maxItems: 500, description: 'The conversation, in order.',
        items: { type: 'object', properties: { role: { type: 'string', enum: ['user', 'assistant'] }, content: { type: 'string' } }, required: ['role', 'content'] },
      },
    },
    required: ['title', 'messages'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};
const MAX_SAVE_CHARS = 600_000;

const toB64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };

/** save_chat: encrypt the conversation with the person's chat key (like their browser does) and store it. */
async function saveChat(args, env, grant, rawKey) {
  const title = String(args?.title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Saved from Claude';
  const list = Array.isArray(args?.messages) ? args.messages : [];
  const messages = list.slice(0, 500)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content }));
  if (!messages.length) return text('There was nothing to save: send at least one message with text.', true);
  if (messages.reduce((n, m) => n + m.content.length, 0) > MAX_SAVE_CHARS) return text('This conversation is too long to save. Save a shorter part or a summary.', true);
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM chats WHERE account_id = ?').bind(grant.account_id).first();
  if (n >= 5000) return text('This PortAI account has too many saved chats. Delete some old ones first.', true);
  const now = Date.now();
  const chat = { id: [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join(''), title, titled: true, model: 'claude', importedFrom: 'Claude', messages, createdAt: now, updatedAt: now };
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(chat))));
  const packed = new Uint8Array(12 + ct.length);
  packed.set(iv);
  packed.set(ct, 12);
  await env.DB.prepare('INSERT INTO chats (account_id, id, data, updated_at, deleted) VALUES (?, ?, ?, ?, 0)').bind(grant.account_id, chat.id, toB64(packed), now).run();
  return text(`Saved to PortAI as "${title}" (${messages.length} message${messages.length === 1 ? '' : 's'}, id: ${chat.id}). It's in the chat list at portai.multiportllc.com.`);
}

const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

async function callTool(name, args, env, grant, rawKey) {
  if (name === 'save_chat') return grant.can_write ? saveChat(args, env, grant, rawKey) : text('Saving chats was not allowed when PortAI was connected. To allow it, disconnect PortAI in Claude, connect again and tick "Also let it save conversations".', true);
  const chats = await loadChats(env, grant, rawKey);
  if (!chats.length) return text('No synced PortAI chats were found. Only chats saved while signed in to a PortAI account can be searched (not Ghost chats or chats kept only on one device).');
  if (name === 'search_chats') {
    const found = searchChats(chats, args?.query, Math.min(20, Math.max(1, Number(args?.limit) || 5)));
    if (!found.length) return text(`No PortAI chats matched "${String(args?.query || '').slice(0, 100)}". Try other words.`);
    return text(found.map((f, n) => `${n + 1}. "${f.title}" (${f.date}, id: ${f.id})\n${f.snippets.map((s) => `   ${s}`).join('\n')}`).join('\n\n'));
  }
  if (name === 'get_chat') {
    const c = chats.find((x) => x.id === String(args?.id || '').trim());
    if (!c) return text('No chat with that id. Use search_chats or list_recent_chats to find one.', true);
    let out = `"${c.title}" (${day(c.updatedAt)})\n\n${c.messages.map((m) => `${m.role === 'user' ? 'User' : c.importedFrom || 'PortAI'}: ${m.content}`).join('\n\n')}`;
    if (out.length > 40000) out = `${out.slice(0, 40000)}\n\n[…the rest of this long chat was cut off]`;
    return text(out);
  }
  if (name === 'list_recent_chats') {
    const n = Math.min(50, Math.max(1, Number(args?.limit) || 10));
    return text(chats.slice(0, n).map((c, i) => `${i + 1}. "${c.title}" (${day(c.updatedAt)}, ${c.messages.length} messages, id: ${c.id})`).join('\n'));
  }
  return null;
}

function unauthorized(request, description = 'Connect your PortAI account first.') {
  return json(401, { error: 'invalid_token', error_description: description }, {
    'WWW-Authenticate': `Bearer resource_metadata="${origin(request)}/.well-known/oauth-protected-resource", error="invalid_token"`,
  });
}

/** /mcp */
export async function handleMcp(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return json(405, { error: 'Use POST for MCP requests.' }, { Allow: 'POST' });
  if (!env.DB) return json(501, { error: 'Accounts are not enabled on this server.' });
  const tokenValue = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tokenValue) return unauthorized(request);
  await ensureTables(env.DB);
  const grant = await env.DB.prepare('SELECT * FROM mcp_grants WHERE access_hash = ?').bind(await sha256hex(tokenValue)).first();
  if (!grant || grant.access_expires < Date.now()) return unauthorized(request, 'The access token is invalid or expired.');
  const limited = await rateLimit(env, 'mcp', grant.account_id, { perMinute: 60, perDay: 2000 });
  if (!limited.ok) return json(429, rpcError(null, -32000, 'Too many requests. Please wait a moment.'));

  let msg;
  try { msg = await request.json(); } catch { return json(400, rpcError(null, -32700, 'Parse error')); }
  if (Array.isArray(msg)) return json(400, rpcError(null, -32600, 'Batches are not supported.'));
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return new Response(null, { status: 202, headers: CORS }); // notifications

  if (method === 'initialize') {
    return json(200, rpc(id, {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'portai', title: 'PortAI', version: '1.0.0', websiteUrl: 'https://portai.multiportllc.com' },
      instructions: grant.can_write ? "Access to the user's own PortAI chat history: search and read chats, and save conversations to it." : "Read-only access to the user's own saved PortAI chat history.",
    }));
  }
  if (method === 'ping') return json(200, rpc(id, {}));
  if (method === 'tools/list') return json(200, rpc(id, { tools: grant.can_write ? [...TOOLS, SAVE_TOOL] : TOOLS }));
  if (method === 'tools/call') {
    try {
      const rawKey = await unseal(grant.access_sealed, tokenValue);
      const result = await callTool(params?.name, params?.arguments || {}, env, grant, rawKey);
      return json(200, result ? rpc(id, result) : rpcError(id, -32602, `Unknown tool: ${params?.name}`));
    } catch {
      return json(200, rpc(id, text(params?.name === 'save_chat' ? 'PortAI could not save the chat right now. Please try again.' : 'PortAI could not read the chats right now. Please try again.', true)));
    }
  }
  if (method === 'resources/list') return json(200, rpc(id, { resources: [] }));
  if (method === 'prompts/list') return json(200, rpc(id, { prompts: [] }));
  return json(200, rpcError(id, -32601, `Method not found: ${method}`));
}
