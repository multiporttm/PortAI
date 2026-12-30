/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleKeys, handleCompletions, handleModels, resolveModel, fromOpenAIMessages, parseOwnKey } from '../lib/portai-api.mjs';
import { buildConfig, handleChat } from '../lib/portai-core.mjs';

const env = { PORTAI_MOCK: '1' };
const post = (url, body, headers = {}) => new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('API keys: create, use (OpenAI format), revoke', async () => {
  const created = await handleKeys(new Request('https://x/api/keys', { method: 'POST' }), env);
  assert.equal(created.status, 201);
  const { key } = await created.json();
  assert.match(key, /^pai_[0-9a-f]{40}$/);

  const noKey = await handleCompletions(post('https://x/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }), env);
  assert.equal(noKey.status, 401);

  const r = await handleCompletions(post('https://x/v1/chat/completions', { messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hello there' }] }, { authorization: `Bearer ${key}` }), env);
  const data = await r.response.json();
  assert.equal(data.object, 'chat.completion');
  assert.match(data.choices[0].message.content, /hello there/);
  assert.match(data.choices[0].message.content, /Instructions from the app developer: Be brief/);

  const s = await handleCompletions(post('https://x/v1/chat/completions', { stream: true, messages: [{ role: 'user', content: 'yo' }] }, { authorization: `Bearer ${key}` }), env);
  const text = await new Response(s.response.body).text();
  assert.match(text, /chat\.completion\.chunk/);
  assert.match(text, /data: \[DONE\]/);

  await handleKeys(new Request('https://x/api/keys', { method: 'DELETE', headers: { authorization: `Bearer ${key}` } }), env);
  const after = await handleCompletions(post('https://x/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key}` }), env);
  assert.equal(after.status, 401);
});

test('API models and name matching', async () => {
  const cfg = buildConfig({ PORTAI_MODELS: '@cf/a/one,@cf/b/two', PORTAI_MODEL_LABELS: 'Regular,Mini+' });
  assert.equal(resolveModel(cfg, 'regular'), '@cf/a/one');
  assert.equal(resolveModel(cfg, 'mini+'), '@cf/b/two');
  assert.equal(resolveModel(cfg, '@cf/b/two'), '@cf/b/two');
  assert.equal(resolveModel(cfg, 'nope'), undefined);
  const list = await handleModels({ PORTAI_MODELS: '@cf/a/one', PORTAI_MODEL_LABELS: 'Regular' }).json();
  assert.equal(list.data[0].id, 'regular');
  const msgs = fromOpenAIMessages([{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]);
  assert.deepEqual(msgs[0].images, ['data:image/png;base64,AAAA']);
});

test('your own key: only known providers, checked keys', async () => {
  assert.equal(parseOwnKey(undefined), null);
  assert.ok(parseOwnKey({ provider: 'evil', key: 'sk-12345678' }).error);
  assert.ok(parseOwnKey({ provider: 'openai', key: 'short' }).error);
  assert.ok(parseOwnKey({ provider: 'openai', key: 'sk-1234567890', model: 'bad model!' }).error);
  const ok = parseOwnKey({ provider: 'openai', key: 'sk-1234567890' });
  assert.equal(ok.base, 'https://api.openai.com/v1');
  assert.equal(ok.model, 'gpt-4o-mini');
  const bad = await handleChat(post('https://x/api/chat', { messages: [{ role: 'user', content: 'hi' }], byok: { provider: 'nope', key: 'xxxxxxxxxx' } }), env);
  assert.equal(bad.status, 400);
});
