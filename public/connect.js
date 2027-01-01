/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// /connect: lets an app (like Claude, through PortAI's MCP server) search your chats,
// or disconnects every app. See lib/portai-mcp.mjs for how keys are protected.
import { deriveForConnector } from './account.js';

const $ = (s) => document.querySelector(s);
const q = new URLSearchParams(location.search);
const req = Object.fromEntries(['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope'].map((k) => [k, q.get(k) || '']));

const post = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
};
const busy = (btn, on, text) => { btn.disabled = on; if (text) btn.textContent = text; };

async function start() {
  if (!req.client_id) { $('#manage').hidden = false; return; }
  const fail = (msg) => { $('#fatal').textContent = msg; $('#fatal').hidden = false; };
  if (req.response_type !== 'code') return fail('This connection link is not valid. Start connecting again from the app.');
  try {
    const res = await fetch(`/oauth/client?client_id=${encodeURIComponent(req.client_id)}&redirect_uri=${encodeURIComponent(req.redirect_uri)}`, { cache: 'no-store' });
    const info = await res.json();
    if (!res.ok) return fail(info.error);
    $('#app-name').textContent = info.name;
    $('#app-name-2').textContent = info.name;
    $('#app-name-3').textContent = info.name;
    $('#redirect-host').textContent = info.redirectHost;
    document.title = `Connect ${info.name} to PortAI`;
    $('#consent').hidden = false;
    $('#pass').focus();
  } catch { fail('PortAI could not be reached. Check your connection and try again.'); }
}

$('#approve-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#allow');
  $('#approve-error').textContent = '';
  busy(btn, true, 'Unlocking…');
  try {
    const keys = await deriveForConnector($('#pass').value);
    const { redirect } = await post('/oauth/approve', { ...keys, ...req, write: $('#allow-write').checked });
    btn.textContent = 'Connected';
    location.href = redirect;
  } catch (err) {
    $('#approve-error').textContent = err.message;
    busy(btn, false, 'Allow');
  }
});

$('#deny').addEventListener('click', () => {
  try {
    const to = new URL(req.redirect_uri);
    to.searchParams.set('error', 'access_denied');
    if (req.state) to.searchParams.set('state', req.state);
    location.href = to.toString();
  } catch { location.href = '/'; }
});

$('#disconnect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter || $('#disconnect-form button');
  $('#disconnect-error').textContent = '';
  busy(btn, true, 'Disconnecting…');
  try {
    const { id, auth } = await deriveForConnector($('#pass2').value);
    const { removed } = await post('/oauth/disconnect', { id, auth });
    btn.textContent = removed ? `Disconnected ${removed} app${removed === 1 ? '' : 's'} ✓` : 'No apps were connected ✓';
  } catch (err) {
    $('#disconnect-error').textContent = err.message;
    busy(btn, false, 'Disconnect all apps');
  }
});

start();
