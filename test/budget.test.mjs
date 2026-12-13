/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { test } from 'node:test';
import assert from 'node:assert';
import { chooseModel, estimateNeurons, budgetConfig, usage, spend } from '../lib/portai-budget.mjs';
import { buildConfig } from '../lib/portai-core.mjs';
import { createD1 } from './d1-shim.mjs';

const cfg = buildConfig({
  PORTAI_MODELS: '@cf/google/gemma-4-26b-a4b-it,@cf/ibm-granite/granite-4.0-h-micro,@cf/qwen/qwen2.5-coder-32b-instruct',
  PORTAI_MODEL_LABELS: 'Regular,Mini,Coder',
});
const budget = budgetConfig({});
const gemma = '@cf/google/gemma-4-26b-a4b-it';
const granite = '@cf/ibm-granite/granite-4.0-h-micro';
const coder = '@cf/qwen/qwen2.5-coder-32b-instruct';

test('estimates neurons from size and model price', () => {
  assert.equal(estimateNeurons(gemma, 4000, 1200), Math.ceil((1000 * 9091 + 300 * 27273) / 1e6));
  assert.ok(estimateNeurons(coder, 4000, 1200) > estimateNeurons(granite, 4000, 1200) * 10);
});

test('shares the free allowance fairly', () => {
  assert.deepEqual(chooseModel(cfg, budget, { global: 100, person: 10 }, gemma), { model: gemma });
  assert.deepEqual(chooseModel(cfg, budget, { global: 100, person: budget.perPerson }, gemma), { model: granite, reason: 'fair-share' });
  assert.equal(chooseModel(cfg, budget, { global: 100, person: budget.perPerson * 3 }, gemma).blocked, true);
  assert.deepEqual(chooseModel(cfg, budget, { global: budget.daily * 0.75, person: 0 }, coder), { model: gemma, reason: 'economy' });
  assert.deepEqual(chooseModel(cfg, budget, { global: budget.daily * 0.75, person: 0 }, gemma), { model: gemma }, 'everyday model keeps working');
  assert.deepEqual(chooseModel(cfg, budget, { global: budget.daily * 0.95, person: 0 }, gemma), { model: granite, reason: 'saver' });
});

test('counts usage per person and for everyone, per day', async () => {
  const env = { DB: await createD1() };
  await spend(env, 'alice', 40);
  await spend(env, 'alice', 2);
  await spend(env, 'bob', 10);
  assert.deepEqual(await usage(env, 'alice'), { global: 52, person: 42 });
  assert.deepEqual(await usage(env, 'carol'), { global: 52, person: 0 });
  assert.deepEqual(await usage(env, 'alice', Date.now() + 86_400_000), { global: 0, person: 0 }, 'resets the next day');
});
