/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { test } from 'node:test';
import assert from 'node:assert';
import { onRequest } from '../functions/_middleware.js';
import { IP_HEADERS, clientId } from '../lib/portai-privacy.mjs';

const IP = '203.0.113.77';

test('the edge middleware strips every IP header before PortAI code runs', async () => {
  let seen;
  const request = new Request('https://portai.example/api/chat', {
    method: 'POST',
    body: JSON.stringify({ hello: 'world' }),
    headers: { 'CF-Connecting-IP': IP, 'X-Forwarded-For': `${IP}, 10.0.0.1`, 'X-Real-IP': IP, 'True-Client-IP': IP, Forwarded: `for=${IP}`, 'X-PortAI-Client': 'spoofed', 'Content-Type': 'application/json' },
  });
  await onRequest({ request, env: {}, next: async (req) => { seen = req; return new Response('ok'); } });
  for (const h of IP_HEADERS) assert.equal(seen.headers.get(h), null, `${h} removed`);
  for (const [, v] of seen.headers) assert.ok(!v.includes(IP), 'no header contains the IP');
  const id = clientId(seen);
  assert.match(id, /^[0-9a-f]{32}$/, 'only an opaque code is left');
  assert.notEqual(id, 'spoofed', 'a client-sent code is never trusted');
  assert.deepEqual(await seen.json(), { hello: 'world' }, 'the body is untouched');

  // Same visitor -> same code (so rate limits work); different visitor -> different code.
  const again = async (ip) => { let r; await onRequest({ request: new Request('https://portai.example/api/chat', { headers: { 'CF-Connecting-IP': ip } }), env: {}, next: async (req) => { r = req; return new Response('ok'); } }); return clientId(r); };
  assert.equal(await again(IP), id);
  assert.notEqual(await again('198.51.100.9'), id);
});

test('analytics never send a real IP address to Plausible', async () => {
  const { standInAddress } = await import('../functions/p/[[path]].js');
  const a = standInAddress('0123456789abcdef0123456789abcdef');
  assert.match(a, /^2001:db8:(?:[0-9a-f]{4}:){5}[0-9a-f]{4}$/, 'a stand-in in the documentation range');
  assert.equal(a, standInAddress('0123456789abcdef0123456789abcdef'), 'same visitor, same stand-in (unique counts work)');
  assert.notEqual(a, standInAddress('ffffffffffffffffffffffffffffffff'));
});
