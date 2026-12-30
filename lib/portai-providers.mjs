/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// "Use your own key": the AI providers PortAI can pass a person's own API key to.
// Only these fixed addresses can be reached, never a URL sent by the browser.

export const PROVIDERS = {
  openai: { name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { name: 'Anthropic (Claude)', base: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-6', maxTemp: 1 },
  gemini: { name: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  groq: { name: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  mistral: { name: 'Mistral', base: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' },
  openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openrouter/auto' },
  deepseek: { name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  xai: { name: 'xAI (Grok)', base: 'https://api.x.ai/v1', model: 'grok-3-mini' },
};

/** Check the "your own key" part of a chat request. @returns {{provider, key, model, name, base, maxTemp}|null|{error}} */
export function parseOwnKey(byok) {
  if (byok === undefined || byok === null || byok === false) return null;
  const p = PROVIDERS[byok?.provider];
  if (!p) return { error: 'Unknown API provider.' };
  const key = String(byok.key || '').trim();
  if (key.length < 8 || key.length > 400 || /[\s\x00-\x1f]/.test(key)) return { error: 'That API key does not look right. Check it in 🔑 API settings.' };
  const model = String(byok.model || p.model).trim();
  if (!/^[\w.:/@+-]{1,120}$/.test(model)) return { error: 'That model name does not look right. Check it in 🔑 API settings.' };
  return { provider: byok.provider, key, model, name: p.name, base: p.base, maxTemp: p.maxTemp };
}
