/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanTitle, makeTitle } from '../lib/portai-core.mjs';

test('cleanTitle strips quotes, labels, emojis and full stops', () => {
  assert.equal(cleanTitle('Title: "Kyoto trip plan." 🗾'), 'Kyoto trip plan');
  assert.equal(cleanTitle('**Python prime checker**\nextra'), 'Python prime checker');
  assert.equal(cleanTitle('checking prime number'), 'Checking prime number');
  assert.equal(cleanTitle('iPhone charging issue'), 'iPhone charging issue');
  assert.equal(cleanTitle(''), null);
  assert.equal(cleanTitle('x'.repeat(80)), null);
});

test('makeTitle uses a small model and falls back to null', async () => {
  const cfg = { models: [{ id: '@cf/ibm-granite/granite-4.0-h-micro' }] };
  const ai = { run: async () => ({ response: 'Planning a Kyoto trip' }) };
  assert.equal(await makeTitle(ai, cfg, 'plan me 3 days in kyoto'), 'Planning a Kyoto trip');
  assert.equal(await makeTitle({ run: async () => { throw new Error('x'); } }, cfg, 'hi there'), null);
  assert.equal(await makeTitle(ai, cfg, '   '), null);
});

test('POST /api/title returns a summarized title', async () => {
  const { handleTitle } = await import('../lib/portai-core.mjs');
  const env = { AI: { run: async () => ({ response: 'Kyoto trip plan' }) }, PORTAI_MODELS: '@cf/ibm-granite/granite-4.0-h-micro' };
  const req = (body) => new Request('https://x/api/title', { method: 'POST', body: JSON.stringify(body) });
  const ok = await handleTitle(req({ text: 'plan 3 days in kyoto' }), env);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { title: 'Kyoto trip plan' });
  assert.equal((await handleTitle(req({}), env)).status, 400);
});
