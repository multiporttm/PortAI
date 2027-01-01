/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './d1-shim.mjs';
import { deriveForConnector } from '../public/account.js';
import { register, approve, token, handleMcp, disconnectAll, searchChats, authorizationServerMetadata } from '../lib/portai-mcp.mjs';

const O = 'https://portai.test';
const post = (path, body, headers = {}) => new Request(O + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const b64u = (b) => Buffer.from(b).toString('base64url');

async function encryptChat(rawKeyB64u, chat) {
  const key = await crypto.subtle.importKey('raw', Buffer.from(rawKeyB64u, 'base64url'), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(chat))));
  return Buffer.concat([iv, ct]).toString('base64');
}

test('MCP: connect Claude with a passphrase, then search encrypted chats', async () => {
  const env = { DB: createD1() };
  const keys = await deriveForConnector('K7QM-2XHD-9PRA-V4TS-6WNE');
  const authHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(keys.auth))).toString('hex');
  await env.DB.prepare('INSERT INTO accounts (id, auth_hash, created_at) VALUES (?, ?, ?)').bind(keys.id, authHash, 1).run();
  const chat = { id: 'a'.repeat(24), title: 'Trip planning', updatedAt: 1798600000000, messages: [
    { role: 'user', content: 'Help me plan a trip to Kyoto in April' },
    { role: 'assistant', content: 'Kyoto in April is cherry blossom season. Visit Maruyama Park and the Philosopher’s Path.' }] };
  await env.DB.prepare('INSERT INTO chats (account_id, id, data, updated_at, deleted) VALUES (?, ?, ?, ?, 0)').bind(keys.id, chat.id, await encryptChat(keys.key, chat), chat.updatedAt).run();

  const meta = await authorizationServerMetadata(new Request(O + '/.well-known/oauth-authorization-server')).json();
  assert.equal(meta.authorization_endpoint, `${O}/connect`);

  const reg = await (await register(post('/oauth/register', { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }), env)).json();
  assert.match(reg.client_id, /^mcp_/);
  assert.equal((await register(post('/oauth/register', { redirect_uris: ['http://evil.example/cb'] }), env)).status, 400);

  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const base = { client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256' };
  assert.equal((await approve(post('/oauth/approve', { ...base, ...keys, auth: 'x'.repeat(43) }), env)).status, 401);
  const { redirect } = await (await approve(post('/oauth/approve', { ...base, ...keys }), env)).json();
  const url = new URL(redirect);
  assert.equal(url.searchParams.get('state'), 'xyz');
  const code = url.searchParams.get('code');

  const form = (o) => new Request(O + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
  assert.equal((await token(form({ grant_type: 'authorization_code', code, code_verifier: 'wrong'.repeat(9), client_id: reg.client_id }), env)).status, 400); // wrong PKCE burns the code
  const { redirect: r2 } = await (await approve(post('/oauth/approve', { ...base, ...keys }), env)).json();
  const tok = await (await token(form({ grant_type: 'authorization_code', code: new URL(r2).searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id, redirect_uri: base.redirect_uri }), env)).json();
  assert.match(tok.access_token, /^pmcp_/);

  const mcp = (body, t = tok.access_token) => handleMcp(post('/mcp', { jsonrpc: '2.0', ...body }, { authorization: `Bearer ${t}` }), env);
  assert.equal((await handleMcp(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }), env)).headers.get('www-authenticate')?.includes('resource_metadata'), true);
  const init = await (await mcp({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.equal(init.result.serverInfo.name, 'portai');
  const tools = await (await mcp({ id: 2, method: 'tools/list' })).json();
  assert.deepEqual(tools.result.tools.map((t) => t.name), ['search_chats', 'get_chat', 'list_recent_chats']);
  const found = await (await mcp({ id: 3, method: 'tools/call', params: { name: 'search_chats', arguments: { query: 'kyoto cherry blossom' } } })).json();
  assert.match(found.result.content[0].text, /Trip planning/);
  assert.match(found.result.content[0].text, /Maruyama Park/);
  const full = await (await mcp({ id: 4, method: 'tools/call', params: { name: 'get_chat', arguments: { id: chat.id } } })).json();
  assert.match(full.result.content[0].text, /Philosopher/);

  // Refresh rotates tokens; the old access token stops working.
  const tok2 = await (await token(form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token }), env)).json();
  assert.equal((await mcp({ id: 5, method: 'tools/list' })).status, 401);
  assert.equal((await mcp({ id: 6, method: 'tools/list' }, tok2.access_token)).status, 200);

  await disconnectAll(post('/oauth/disconnect', { id: keys.id, auth: keys.auth }), env);
  assert.equal((await mcp({ id: 7, method: 'tools/list' }, tok2.access_token)).status, 401);
});

test('MCP search ranks chats that mention every word', () => {
  const chats = [
    { id: '1', title: 'Cooking', updatedAt: 1, messages: [{ role: 'user', content: 'pasta recipe please' }] },
    { id: '2', title: 'Italian pasta carbonara', updatedAt: 2, messages: [{ role: 'user', content: 'how do I make carbonara pasta' }] },
  ];
  const r = searchChats(chats, 'pasta carbonara');
  assert.equal(r[0].id, '2');
  assert.equal(searchChats(chats, 'the of').length, 0);
});

test('MCP: save_chat only when the person allowed saving; saved chats decrypt in PortAI', async () => {
  const env = { DB: createD1() };
  const keys = await deriveForConnector('B3WN-7KQD-2XPA-H9TS-5VME');
  const authHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(keys.auth))).toString('hex');
  await env.DB.prepare('INSERT INTO accounts (id, auth_hash, created_at) VALUES (?, ?, ?)').bind(keys.id, authHash, 1).run();
  const reg = await (await register(post('/oauth/register', { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }), env)).json();
  const connect = async (write) => {
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const base = { client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256' };
    const { redirect } = await (await approve(post('/oauth/approve', { ...base, ...keys, write }), env)).json();
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: new URL(redirect).searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id });
    return (await token(new Request(O + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }), env)).json();
  };
  const call = async (tok, body) => (await handleMcp(post('/mcp', { jsonrpc: '2.0', ...body }, { authorization: `Bearer ${tok.access_token}` }), env)).json();
  const convo = { title: 'Sourdough tips', messages: [{ role: 'user', content: 'How do I feed a sourdough starter?' }, { role: 'assistant', content: 'Feed it equal parts flour and water daily.' }] };

  const readOnly = await connect(false);
  assert.equal(readOnly.scope, 'chats:read');
  assert.ok(!(await call(readOnly, { id: 1, method: 'tools/list' })).result.tools.some((t) => t.name === 'save_chat'));
  assert.equal((await call(readOnly, { id: 2, method: 'tools/call', params: { name: 'save_chat', arguments: convo } })).result.isError, true);

  const writer = await connect(true);
  assert.equal(writer.scope, 'chats:read chats:write');
  const saveTool = (await call(writer, { id: 3, method: 'tools/list' })).result.tools.find((t) => t.name === 'save_chat');
  assert.equal(saveTool.annotations.readOnlyHint, false);
  const saved = await call(writer, { id: 4, method: 'tools/call', params: { name: 'save_chat', arguments: convo } });
  assert.match(saved.result.content[0].text, /Saved to PortAI as "Sourdough tips"/);
  const found = await call(writer, { id: 5, method: 'tools/call', params: { name: 'search_chats', arguments: { query: 'sourdough starter' } } });
  assert.match(found.result.content[0].text, /Sourdough tips/);

  // The browser can decrypt it with the same chat key.
  const row = await env.DB.prepare('SELECT id, data FROM chats WHERE account_id = ?').bind(keys.id).first();
  assert.match(row.id, /^[a-f0-9]{24}$/);
  const bytes = Buffer.from(row.data, 'base64');
  const key = await crypto.subtle.importKey('raw', Buffer.from(keys.key, 'base64url'), 'AES-GCM', false, ['decrypt']);
  const chat = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))));
  assert.equal(chat.importedFrom, 'Claude');
  assert.equal(chat.messages.length, 2);
  assert.equal((await call(writer, { id: 6, method: 'tools/call', params: { name: 'save_chat', arguments: { title: 'x', messages: [] } } })).result.isError, true);
});
