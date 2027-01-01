/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Sharing Cloudflare's free daily AI allowance (10,000 "neurons" a day for the whole account)
// fairly between everyone who uses PortAI.
//
// - Each message's cost is estimated from its size and the model's price, and counted per person
//   (by the opaque client code from the edge middleware, never an IP) and for everyone together.
// - Past their fair share, a person is moved to the cheapest model instead of using up everyone
//   else's share; far past it, they're asked to come back tomorrow.
// - When the shared allowance runs low, expensive models answer with cheaper ones ("economy mode")
//   so PortAI keeps working for everyone.
// Counts live in the rate_limits table (one row per person per day) and expire after the day.

const DAY = 86_400_000;

// Neurons per million tokens [input, output] (Cloudflare's price list).
const PRICES = [
  [/granite-4\.0-h-micro/, 1542, 10158],
  [/phonellm/, 5455, 21818],
  [/glm-4\.7-flash/, 5500, 36400],
  [/gemma-4/, 9091, 27273],
  [/gpt-oss-120b/, 31818, 68182],
  [/mistral-small-3\.1/, 31909, 50455],
  [/deepseek-v4\.1-flash/, 27273, 109091],
  [/qwen3\.8/, 40909, 290909],
  [/glm-5/, 127273, 400000],
  [/qwen2\.5-coder/, 60000, 90909],
];
const DEFAULT_PRICE = [10000, 30000];
const IMAGE_NEURONS = 60;          // one 1024x1024 FLUX.1 schnell image, 4 steps
const IMAGE_INPUT_TOKENS = 1000;   // an attached image, roughly, as input tokens

export const price = (model) => {
  const p = PRICES.find(([re]) => re.test(model));
  return p ? [p[1], p[2]] : DEFAULT_PRICE;
};

/** Estimated neurons for one model call. */
export function estimateNeurons(model, inputChars, outputChars, images = 0) {
  const [inP, outP] = price(model);
  const inTokens = inputChars / 4 + images * IMAGE_INPUT_TOKENS;
  return Math.ceil((inTokens * inP + (outputChars / 4) * outP) / 1e6);
}
export const imageNeurons = () => IMAGE_NEURONS;

export function budgetConfig(env = {}) {
  const daily = Number(env.PORTAI_DAILY_NEURONS) || 10_000;
  return {
    daily,
    perPerson: Number(env.PORTAI_PERSON_NEURONS) || Math.round(daily * 0.08), // fair share
    economyAt: Number(env.PORTAI_ECONOMY_AT) || 0.7,  // share of the daily allowance
    saverAt: Number(env.PORTAI_SAVER_AT) || 0.9,
  };
}

const dayWindow = (now = Date.now()) => Math.floor(now / DAY);

async function read(db, key, now) {
  const row = await db.prepare('SELECT count FROM rate_limits WHERE key = ? AND window = ?').bind(key, dayWindow(now)).first();
  return row?.count || 0;
}

/** Today's usage for everyone and for this person (0 when there's no database). */
export async function usage(env, client, now = Date.now()) {
  if (!env.DB) return { global: 0, person: 0 };
  try {
    const [global, person] = await Promise.all([read(env.DB, 'n:global', now), read(env.DB, `n:${client}`, now)]);
    return { global, person };
  } catch {
    return { global: 0, person: 0 };
  }
}

/** Add spent neurons for this person and for everyone. */
export async function spend(env, client, neurons, now = Date.now()) {
  if (!env.DB || !(neurons > 0)) return;
  const window = dayWindow(now);
  const expires = (window + 1) * DAY;
  const upsert = 'INSERT INTO rate_limits (key, window, count, expires) VALUES (?, ?, ?, ?) ON CONFLICT (key, window) DO UPDATE SET count = count + excluded.count';
  try {
    await env.DB.batch([
      env.DB.prepare(upsert).bind('n:global', window, neurons, expires),
      env.DB.prepare(upsert).bind(`n:${client}`, window, neurons, expires),
    ]);
  } catch { /* counting is best effort */ }
}

/**
 * Decide which model answers, given today's usage.
 * @returns {{ model: string, reason?: 'fair-share'|'economy'|'saver', blocked?: boolean }}
 */
export function chooseModel(cfg, budget, use, requested) {
  const ids = cfg.models.map((m) => m.id);
  const cheapest = ids.find((id) => /granite/.test(id)) || ids.find((id) => /phonellm/.test(id)) || requested;
  const everyday = ids.find((id) => /gemma-4/.test(id)) || requested;
  const [inP] = price(requested);
  const expensive = inP >= 30_000;
  if (use.person >= budget.perPerson * 2) return { model: requested, blocked: true };
  if (use.person >= budget.perPerson && requested !== cheapest) return { model: cheapest, reason: 'fair-share' };
  if (use.global >= budget.daily * budget.saverAt && requested !== cheapest) return { model: cheapest, reason: 'saver' };
  if (use.global >= budget.daily * budget.economyAt && expensive) return { model: everyday, reason: 'economy' };
  return { model: requested };
}
