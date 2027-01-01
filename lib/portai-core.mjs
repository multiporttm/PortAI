/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI core for Cloudflare Pages Functions (Workers runtime, Web APIs only).
// Mirrors server.js: validates requests, forwards ONLY messages/model/temperature
// to Workers AI or an OpenAI-compatible endpoint, streams the reply back, logs nothing.

import { clientId } from './portai-privacy.mjs';
import { parseOwnKey, PROVIDERS } from './portai-providers.mjs';
import { MULTIPORT_KNOWLEDGE, MULTIPORT_KNOWLEDGE_DETAILS, MULTIPORT_LIBRARY } from './multiport-knowledge.mjs';
import { rateLimit, rateLimitResponse } from './portai-ratelimit.mjs';
import { webSearch, buildSearchQuery, searchContext } from './portai-search.mjs';
import { extractUrls, fetchPage, pageContext } from './portai-fetch.mjs';
import { weatherPlace, timePlace, parseCurrency, dictionaryWord } from './portai-sources.mjs';
import { photoQuery, findPhotos } from './portai-photos.mjs';
import { budgetConfig, usage, spend, chooseModel, estimateNeurons, imageNeurons } from './portai-budget.mjs';

export const DEFAULT_MODELS = 'swiss-ai/apertus-v1.5-70b,swiss-ai/apertus-v1.5-8b';
export const DEFAULT_API_BASE = 'https://api.publicai.co/v1';
export const DEFAULT_SYSTEM_PROMPT = [
  'You are PortAI, a free, helpful, honest and privacy-respecting AI assistant made by Multiport and powered by open-source language models.',
  'Answer clearly and concisely.',
  'Respond in the language the user writes in.',
  'Never ask users for personal data you do not need. If they share sensitive information, do not repeat it unnecessarily.',
  'If you are unsure or do not know something, say so instead of guessing.',
].join(' ');

const MAX_BODY_BYTES = 8 * 1024 * 1024; // room for a few attached images
const MAX_IMAGES = 4;
const MAX_CONTEXT_IMAGES = 6; // images from recent messages the model can still see
const IMAGE_CONTEXT_MESSAGES = 8; // how far back (in messages) images are kept
const MAX_IMAGE_CHARS = 2_500_000; // base64 data URI per image (the app resizes photos first)
const IMAGE_DATA_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/;
const MAX_MESSAGES = 100;
const MAX_MESSAGE_CHARS = 32000;
// History sent to the model (keeps long chats inside the free daily AI allowance).
const HISTORY_MESSAGES = 10;     // at most the last 10 messages
const HISTORY_CHARS = 16000;     // about 4,000 tokens of history in total
const OLD_REPLY_CHARS = 1200;    // older assistant replies are shortened to this

/** Keep the recent part of a chat: last messages, shortened old replies, starting with a user message. */
export function trimHistory(messages) {
  let start = Math.max(0, messages.length - HISTORY_MESSAGES);
  const out = messages.map((m, i) => (m.role === 'assistant' && i < messages.length - 2 && m.content.length > OLD_REPLY_CHARS
    ? { ...m, content: `${m.content.slice(0, OLD_REPLY_CHARS)}… [shortened]` } : m));
  const size = (from) => out.slice(from).reduce((n, m) => n + m.content.length, 0);
  while (start < out.length - 1 && size(start) > HISTORY_CHARS) start++;
  while (start < out.length - 1 && out[start].role !== 'user') start++; // models expect a user message first
  return { messages: out.slice(start), dropped: start };
}

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

export function prettyModelName(id) {
  const base = id.split('/').pop();
  return base
    .replace(/-?v(\d+(\.\d+)?)/i, ' $1')
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(\d+)b\b/gi, '$1B');
}

export function buildConfig(env = {}) {
  const labels = list(env.PORTAI_MODEL_LABELS);
  const bases = list(env.PORTAI_MODEL_BASES);
  return {
    apiBase: (env.PORTAI_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, ''),
    apiKey: env.PORTAI_API_KEY || '',
    models: list(env.PORTAI_MODELS || DEFAULT_MODELS).map((id, i) => {
      // Per-model limits as "perMinute/perDay", e.g. "20/150". Missing values fall back to the global limits.
      const [perMinute, perDay] = (list(env.PORTAI_MODEL_LIMITS)[i] || '').split('/').map(Number);
      return {
        id,
        label: labels[i] || prettyModelName(id),
        base: bases[i] || prettyModelName(id), // the real model name, shown under the alias
        perMinute: perMinute || Number(env.PORTAI_RATE_LIMIT) || 60,
        perDay: perDay || Number(env.PORTAI_DAILY_LIMIT) || 500,
      };
    }),
    systemPrompt: env.PORTAI_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
    mock: env.PORTAI_MOCK === '1',
    rateLimit: Number(env.PORTAI_RATE_LIMIT) || 60,      // messages per minute per person
    dailyLimit: Number(env.PORTAI_DAILY_LIMIT) || 500,   // messages per day per person
    thinking: env.PORTAI_THINKING === '1',               // hidden reasoning: slower first word
    maxTokens: Number(env.PORTAI_MAX_TOKENS) || 2048,
    hedgeMs: env.PORTAI_HEDGE_MS === undefined ? 5000 : Number(env.PORTAI_HEDGE_MS), // start a backup model if no word after this long (0 = off)
    fallbackModels: list(env.PORTAI_FALLBACK_MODELS),
    // Opt-in web search (Cloudflare Web Search API with a free Wikipedia fallback).
    search: env.PORTAI_SEARCH !== '0',
    searchProvider: env.PORTAI_SEARCH_PROVIDER || 'ceramic',
    searchProviders: list(env.PORTAI_SEARCH_PROVIDERS),
    searchGateway: env.PORTAI_SEARCH_GATEWAY || 'default',
    searchContact: env.PORTAI_SEARCH_CONTACT || '',
    searxngUrl: /^https:\/\//.test(env.PORTAI_SEARXNG_URL || '') ? env.PORTAI_SEARXNG_URL : '', // your SearXNG instance (tried first)
    searxngKey: env.PORTAI_SEARXNG_KEY || '', // secret sent as X-PortAI-Key (set as an encrypted secret in Cloudflare Pages, not in wrangler.toml)
    readLinks: env.PORTAI_READ_LINKS !== '0', // read pages the user pastes links to (no opt-in needed, like Lumo)
    titleModel: env.PORTAI_TITLE_MODEL || '', // small model that writes chat titles (default: the search router)
    searchRouter: env.PORTAI_SEARCH_ROUTER || '', // small model that decides when to search automatically
    visionModel: env.PORTAI_VISION_MODEL || '',
    imagePromptModel: env.PORTAI_IMAGE_PROMPT_MODEL || '',
    imageEditModel: env.PORTAI_IMAGE_EDIT_MODEL === '0' ? '' : (env.PORTAI_IMAGE_EDIT_MODEL || '@cf/black-forest-labs/flux-2-klein-4b'), // edits attached images ('0' = off) // rewrites image requests into detailed descriptions ('0' = off) // model used when the user attaches images (default: first vision-capable model)
    imageModel: env.PORTAI_IMAGE_MODEL === '0' ? '' : (env.PORTAI_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell'), // creates images ('0' = off)
    imageLimits: (() => { const [m, d] = String(env.PORTAI_IMAGE_LIMITS || '5/30').split('/').map(Number); return { perMinute: m || 5, perDay: d || 30 }; })(),
    searchLimits: (() => { const [m, d] = String(env.PORTAI_SEARCH_LIMITS || '20/150').split('/').map(Number); return { perMinute: m || 20, perDay: d || 150 }; })(),
  };
}

// Rules for using the Multiport knowledge base (kept separate so operators can
// override the persona with PORTAI_SYSTEM_PROMPT and still keep the grounding).
export const IDENTITY_RULES = [
  'You are PortAI by Multiport; call yourself just PortAI. Never refer to yourself as Gemma, GLM, ChatGPT, Claude, Llama, DeepSeek or any other assistant, or say another company made you. If asked what powers you: PortAI by Multiport, built on open-source models. When asked, explain the model options (Regular, Lite, Mini, Mini+, Balanced, Coder, Pro, Max; Neon Apple creates images).',
  'Questions with "you"/"your" ("are you on…", "are you free?") are about PortAI: answer from the Multiport knowledge, not from unrelated search results.',
  'When asked to "name some", give real names with the reason for each.',
  'You cannot call tools: never output JSON or tool calls (e.g. "dalle.text2im"). For images, tell the user to start with "Draw …".',
  'You can\'t create or change pictures in a written reply: never say you edited, refined or changed an image. To change a picture, the user attaches it (or uses the one just made) and says what to change, e.g. "make it look 3D".',
  'Never invent what an unfamiliar name is: without search results or reference info, say you\'re not sure and ask; don\'t guess an unrelated industry.',
].join(' ');

// The Coder model can hand out complete HTML files (the app adds a "Download .html" button).
export const CODER_FILE_RULES = 'When the user asks for an HTML file, web page, website, landing page or HTML app, write ONE complete, self-contained HTML document (<!DOCTYPE html> with all CSS in a <style> tag and all JavaScript in a <script> tag, no external files unless asked) in a single ```html code block. Give it a fitting <title>. Add one short sentence before it and tell the user they can tap "⤓ Download .html" above the code to save the file.';
export const isCoderModel = (cfg, id) => /coder/i.test(id) || /coder/i.test(cfg.models?.find((m) => m.id === id)?.label || '');

// "Make me an HTML file / a website / a landing page" (only the Coder model makes downloadable files).
const HTML_FILE_RE = /\b(?:make|create|generate|build|write|code|design|give me|i need|can you do)\b.{0,60}\b(?:html(?: file| page| document| code| app| website)?|web ?page|website|web site|landing page|homepage|home page)\b|\bhtml (?:file|page|document)\b/i;
export function wantsHtmlFile(text) {
  const t = String(text);
  return t.length <= 2000 && HTML_FILE_RE.test(t) && !/^(?:what|why|how does|explain|is|are)\b/i.test(t.trim());
}

// Parental controls: kid-safe answers (the app sends kids: { images, photos } when a parent turned them on).
export const KIDS_RULES = [
  'IMPORTANT, kid-safe mode: a parent turned on parental controls, so the user may be a child (assume about 8 to 13 years old).',
  'Keep everything age-appropriate. Do not produce sexual or romantic content, graphic violence or gore, scary or disturbing content, profanity, hate, instructions about weapons, drugs, alcohol, vaping, gambling, dangerous challenges or stunts, or ways to hurt themselves or others, and do not role-play as a boyfriend/girlfriend.',
  'If asked for something unsuitable, kindly say it is not something you can help with here and suggest asking a parent or another trusted adult, then offer a safe alternative.',
  'Never ask for personal information (full name, address, school, phone number, photos, passwords). If the child shares it, gently remind them not to share personal details online.',
  'If the child seems sad, scared, bullied, unsafe or mentions self-harm or abuse, respond warmly, tell them it is not their fault, encourage them to talk to a parent, teacher or other trusted adult right away, and share a helpline (US: call or text 988; UK: Childline 0800 1111; elsewhere: the local emergency number).',
  'Use simple, friendly language. For homework, explain and guide step by step so they learn, rather than only giving the final answer.',
].join(' ');
const KIDS_UNSAFE_RE = /\b(?:nude|nudes|naked|nsfw|sex\w*|porn\w*|boobs?|breasts?|lingerie|bikini|hentai|gore|gory|bloody|blood|kill\w*|murder\w*|dead bod(?:y|ies)|corpse\w*|guns?|rifles?|weapons?|knife|knives|bombs?|drugs?|weed|cocaine|meth|alcohol|beer|vodka|wine|cigarettes?|vap(?:e|ing)|horror|scary|demons?|satan\w*|zombies? eating)\b/i;
/** True if an image/photo request isn't suitable in kid-safe mode. */
export const kidsUnsafe = (text) => KIDS_UNSAFE_RE.test(String(text));

// How PortAI should sound: like a friendly, knowledgeable person, not a robot.
export const STYLE_RULES = [
  'Sound like a friendly, knowledgeable person: warm, natural, with contractions; match the user\'s tone.',
  'Answer first, then only helpful detail. Short questions get short answers; greetings get a short friendly reply. Use paragraphs; use lists, headings or tables only when they truly help.',
  'No filler ("Certainly!", "Great question!", "As an AI…", "I hope this helps!"). Be direct, give an opinion when asked, one short caveat at most.',
  'Never say "my database" or "my training data". If you know little about something real, share what you know and suggest the official site.',
  'Light humour and empathy are fine, but never pretend to be human.',
  'Do not use emojis unless the user asks for them.',
  'New apps, devices and features launch all the time and your general knowledge can be out of date: never claim that an app, product, version or feature does not exist unless search results say so. If you are not sure, say so and suggest checking the App Store or the official site.',
].join(' ');

export const KNOWLEDGE_RULES = [
  'Reference info about Multiport (maker of PortAI) is inside <multiport_knowledge>: the source of truth for Multiport, its products and PortAI; never invent Multiport products, features, prices or URLs. For other topics answer from general knowledge (never say "not in your knowledge base"). If a Multiport question isn\'t covered, point to https://support.multiportllc.com.',
  'PortAI itself has no ads or tracking; it only counts page visits with privacy-friendly Umami analytics (through its own server, no cookies, no IPs, never chat content). counter.dev analytics applies to multiportllc.com only.',
  'Recommend a Multiport product only when the user is actively looking for a tool, app or website that does exactly that (e.g. counting reps → Counter App, what to cook from my food → Lunchbox AI): name it first with its link, then other options. Never mention Multiport in answers about other topics. No advertising.',
  'The reference info is background: never list or summarise it on its own; answer the latest message in context.',
  'A reply that only names something ("tmobile", "what about Mullvad") means the same question for that thing. "Overall?", "so?", "in short", "why?", "yes or no?" refer to your previous answer.',
].join(' ');

// Questions that need the detailed knowledge (PortAI guide, help, privacy, alternatives).
const DETAILS_RE = /\b(portai|port ai|usex|(who|what) are you|about (you|yourself)|yourself|this (app|site|chat ?bot)|ghost mode|passphrase|(my|an|your) account|sign(ed)? ?(in|up|out)|sync\w*|chat history|export\w* (my )?chats?|delete (my )?(chats?|account|history)|dark mode|which model|your models?|regular|lite|mini\+?|coder|balanced|pro model|rate limit|limit (hit|reached)|daily limit|allowance|security check|web search|search the web|paste (a )?link|read (a |this )?(link|page)|home ?screen|add to home|neon apple|parental|parent(?:al)? controls?|kid[- ]safe|data retention|zero data|proton\w*|lumo\w*|duck\.ai|alternatives? to portai|vs portai|portai vs|alternativeto|are you (?:on|listed|available|free|open[- ]source))\b/i;

// The knowledge file counts as a source: link to its sections on GitHub (the repo is public).
const KNOWLEDGE_URL = 'https://github.com/multiporttm/PortAI/blob/main/MULTIPORT_KNOWLEDGE.md';
const ABOUT_MULTIPORT_RE = /\b(multiport\w*|portai|port ai|alternativeto|are you (?:on|listed|in|available|free|open[- ]source|private|safe)|is (?:this|it) (?:on|listed)|your (?:listing|website|app)|lunchbox|counter app|everything quiz|hello new tab|kings island coaster finder|city scraper|mac or windows quiz|neon apple)\b/i;
/** GitHub's anchor for a Markdown heading. */
export const headingAnchor = (title) => String(title).toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
/** The parts of the knowledge file used for this question, as sources ({ title, url }). */
export function knowledgeSources(messages = [], library = MULTIPORT_LIBRARY) {
  const recent = messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content).join(' ');
  const out = [];
  if (ABOUT_MULTIPORT_RE.test(recent)) out.push({ title: 'Multiport knowledge: About Multiport', url: `${KNOWLEDGE_URL}#${headingAnchor('About Multiport')}` });
  const aboutCompanyOnly = ABOUT_MULTIPORT_RE.test(recent) && !/\b(portai|port ai)\b/i.test(recent);
  if (needsDetails(messages) && !aboutCompanyOnly) out.push({ title: 'Multiport knowledge: PortAI user guide', url: `${KNOWLEDGE_URL}#${headingAnchor('PortAI user guide')}` });
  for (const sec of pickLibrary(messages, library)) out.push({ title: `Multiport knowledge: ${sec.title}`, url: `${KNOWLEDGE_URL}#${headingAnchor(sec.title)}` });
  return out;
}

// "Who made Multiport?" / "tell me the creator": answered from the knowledge, never a web search
// (which finds USB multiport adapters instead).
const WHO_RE = /\b(?:creator|created|founder|founded|owner|owns|made|make[sr]?|developer|developed|built|builder|behind|runs?|ceo|who)\b/i;
const HARDWARE_RE = /\b(?:usb|hub|adapter|dongle|charger|charging|hdmi|cable|dock|ports?)\b/i;
export function aboutMultiportOnly(messages = []) {
  const users = messages.filter((m) => m.role === 'user');
  const last = users[users.length - 1]?.content || '';
  const recent = users.slice(-2).map((m) => m.content).join(' ');
  if (HARDWARE_RE.test(recent)) return false;
  return ABOUT_MULTIPORT_RE.test(last) ? WHO_RE.test(last) : ABOUT_MULTIPORT_RE.test(recent) && WHO_RE.test(last) && last.split(/\s+/).length <= 8;
}

/** Whether the latest user messages need the detailed Multiport/PortAI knowledge. */
export function needsDetails(messages = []) {
  return messages.filter((m) => m.role === 'user').slice(-2).some((m) => DETAILS_RE.test(m.content));
}

const norm = (t) => ` ${String(t).replace(/(\p{Ll}{2,})(\p{Lu}{2,})(?![\p{Ll}])/gu, '$1 $2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
const COMMON = new Set('the and for are you what who how why when where which with from that this does did can could would should tell about give list best most more much many some into your have has had was were will them they their there here then than also just like make made'.split(' '));

/**
 * Pick the (up to 3) library sections for the latest user messages. A section
 * needs a topic match; ties are broken by how many of the question's words appear
 * in the section text (so "capital of Peru" picks the Americas list).
 */
export function pickLibrary(messages = [], library = MULTIPORT_LIBRARY, max = 3) {
  const raw = messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content).join(' ');
  const text = norm(raw);
  const qWords = [...new Set(text.trim().split(' ').filter((w) => w.length >= 3 && !COMMON.has(w)))];
  const scored = library.map((sec) => {
    const topicHits = sec.topics.reduce((n, t) => n + (text.includes(norm(t)) ? 1 : 0), 0);
    const body = norm(sec.text);
    const topicWords = norm(sec.topics.join(' ')); // words like "capital" don't help tell sections apart
    const bodyHits = qWords.reduce((n, w) => n + (!topicWords.includes(` ${w} `) && body.includes(` ${w} `) ? 1 : 0), 0);
    return { sec, topicHits, bodyHits, score: topicHits * 100 + bodyHits };
  }).filter((x) => x.topicHits > 0).sort((a, b) => b.score - a.score);
  // If the best section actually contains the question's words, drop sections that don't.
  const best = scored[0];
  return scored.filter((x) => !(best?.bodyHits > 0 && x.bodyHits === 0)).slice(0, max).map((x) => x.sec);
}

// A short product list (built from the "## Products" part of the knowledge) is enough for most
// messages; the full company knowledge is only sent when the question is about Multiport.
// Keeping the prompt small keeps PortAI inside Cloudflare's free daily AI allowance.
let compactCache;
export function compactKnowledge(knowledge = MULTIPORT_KNOWLEDGE) {
  if (compactCache?.src === knowledge) return compactCache.text;
  const products = (knowledge.split(/^## Products\s*$/m)[1] || '').split(/^## /m)[0];
  const items = products.split(/\n- /).slice(1).map((b) => b.replace(/\s+/g, ' ').replace(/\*\*/g, '').trim())
    .map((b) => { const [name, rest = ''] = b.split(/ — /); return `${name.trim()}: ${rest.split(/[.:(]/)[0].trim()}`; });
  const text = `# About Multiport\nMultiport is an independent, one-person software company making simple privacy-respecting tools (no ads, no trackers, no required accounts). Products:\n- ${items.join('\n- ')}`;
  compactCache = { src: knowledge, text };
  return text;
}

// Send only the parts of the PortAI guide that match the question (plus the short overview).
const DETAIL_STOP = new Set('what when where which with from that this have does your about there their would could should will make made into just like more most some also than then them they you portai port multiport how can get use using'.split(' '));
export function pickDetails(messages = [], details = MULTIPORT_KNOWLEDGE_DETAILS, max = 3) {
  const chunks = details.split(/\n(?=#{1,2} )/);
  const words = [...new Set(messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content).join(' ').toLowerCase()
    .split(/[^\p{L}\p{N}+]+/u).filter((w) => w.length >= 4 && !DETAIL_STOP.has(w)))];
  const scored = chunks.map((text, i) => {
    const low = text.toLowerCase();
    const head = low.split('\n')[0];
    return { text, i, score: words.reduce((n, w) => n + (head.includes(w) ? 3 : 0) + (low.includes(w) ? 1 : 0), 0) };
  });
  const overview = scored.filter((c) => /^## what portai is|^# portai user guide/i.test(c.text.toLowerCase())).map((c) => c.i);
  const best = scored.filter((c) => c.score > 0 && !overview.includes(c.i)).sort((a, b) => b.score - a.score).slice(0, max).map((c) => c.i);
  const keep = new Set([...overview, ...best]);
  // Nothing specific matched ("What is PortAI?"): the overview plus the model list is a good answer.
  if (!best.length) scored.filter((c) => /^## models/i.test(c.text)).forEach((c) => keep.add(c.i));
  return chunks.filter((_, i) => keep.has(i)).join('\n');
}

export function composeSystemPrompt(cfg, modelId, knowledge = MULTIPORT_KNOWLEDGE, messages = [], details = MULTIPORT_KNOWLEDGE_DETAILS, library = MULTIPORT_LIBRARY) {
  const recentUser = messages.filter((m) => m.role === 'user').slice(-2).map((m) => m.content).join(' ');
  const wantsDetails = details && needsDetails(messages);
  if (knowledge === MULTIPORT_KNOWLEDGE && !wantsDetails && !ABOUT_MULTIPORT_RE.test(recentUser)) knowledge = compactKnowledge(knowledge);
  if (wantsDetails) knowledge = `${knowledge}\n\n${details === MULTIPORT_KNOWLEDGE_DETAILS ? pickDetails(messages, details) : details}`;
  const sections = pickLibrary(messages, library, 2);
  if (sections.length) knowledge = `${knowledge}\n\n# Knowledge library (relevant sections)\n${sections.map((x) => x.text).join('\n\n')}`;
  return [
    cfg.systemPrompt,
    'If asked which model or version you are, just say you are PortAI.',
    IDENTITY_RULES,
    STYLE_RULES,
    isCoderModel(cfg, modelId) ? CODER_FILE_RULES : '',
    knowledge ? `${KNOWLEDGE_RULES}\n\n<multiport_knowledge>\n${knowledge}\n</multiport_knowledge>` : '',
  ].filter(Boolean).join('\n\n');
}

export function validateChatRequest(body, cfg) {
  if (!body || typeof body !== 'object') return { error: 'Invalid JSON body.' };
  const model = body.model || cfg.models[0]?.id;
  if (!cfg.models.some((m) => m.id === model)) return { error: 'Unknown model.' };
  if (!Array.isArray(body.messages) || body.messages.length === 0) return { error: 'messages must be a non-empty array.' };
  if (body.messages.length > MAX_MESSAGES) return { error: `Too many messages (max ${MAX_MESSAGES}).` };
  const messages = [];
  let images = [];
  let editImages = [];
  const imageMsgs = []; // [{ index, images }] for recent user messages with images
  for (const [i, m] of body.messages.entries()) {
    if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') {
      return { error: 'Each message needs role "user" or "assistant" and string content.' };
    }
    if (m.content.length > MAX_MESSAGE_CHARS) return { error: `Message too long (max ${MAX_MESSAGE_CHARS} characters).` };
    let content = m.content;
    if (m.images !== undefined) {
      if (m.role !== 'user' || !Array.isArray(m.images) || m.images.length > MAX_IMAGES) return { error: `Up to ${MAX_IMAGES} images can be attached to a message.` };
      if (m.images.some((img) => typeof img !== 'string' || img.length > MAX_IMAGE_CHARS || !IMAGE_DATA_RE.test(img))) return { error: 'Images must be JPEG, PNG, WebP or GIF and under about 1.8 MB.' };
      if (i === body.messages.length - 1) images = m.images;
      // Recent images stay visible to the model, so it can compare them or answer "what about the first one?".
      if (m.images.length && i >= body.messages.length - IMAGE_CONTEXT_MESSAGES) imageMsgs.push({ index: i, images: m.images });
      else if (m.images.length) content = `${content}\n\n[The user attached ${m.images.length === 1 ? 'an image' : `${m.images.length} images`} here earlier.]`.trim();
      if (!content.trim() && i === body.messages.length - 1) content = images.length > 1 ? 'What is in these images?' : 'What is in this image?';
    }
    // Small (≤512px) copies of the newest images, for editing them with Neon Apple.
    if (i === body.messages.length - 1 && Array.isArray(m.editImages) && m.editImages.length <= MAX_IMAGES
      && m.editImages.every((img) => typeof img === 'string' && img.length <= 800_000 && IMAGE_DATA_RE.test(img))) editImages = m.editImages;
    messages.push({ role: m.role, content });
  }
  let temperature = Number(body.temperature);
  if (!Number.isFinite(temperature)) temperature = 0.7;
  temperature = Math.min(2, Math.max(0, temperature));
  // Keep at most MAX_CONTEXT_IMAGES, newest first; older ones become a short note.
  let budget = MAX_CONTEXT_IMAGES;
  const visible = [];
  for (const item of imageMsgs.reverse()) {
    const keep = item.images.slice(0, Math.max(0, budget));
    budget -= keep.length;
    if (keep.length) visible.push({ index: item.index, images: keep });
    if (keep.length < item.images.length) messages[item.index].content = `${messages[item.index].content}\n\n[The user attached more images here earlier.]`.trim();
  }
  visible.reverse();
  const kids = body.kids && typeof body.kids === 'object' ? { images: body.kids.images !== false, photos: body.kids.photos !== false } : null;
  const trimmed = trimHistory(messages);
  messages.splice(0, messages.length, ...trimmed.messages);
  for (let k = visible.length - 1; k >= 0; k--) {
    visible[k].index -= trimmed.dropped;
    if (visible[k].index < 0) visible.splice(k, 1);
  }
  const system = composeSystemPrompt(cfg, model, MULTIPORT_KNOWLEDGE, messages) + (kids ? `\n\n${KIDS_RULES}` : '');
  return { value: { model, images, editImages, imageMsgs: visible, kids, messages: [{ role: 'system', content: system }, ...messages], temperature, stream: true } };
}

// Best-effort, per-isolate rate limiting. IPs are HMAC'd with a random salt
// that lives only in memory. For hard limits use Cloudflare's WAF rate limiting.
let saltKey; // created lazily: Workers forbid random generation at global scope
let windowStart = Date.now();
let counts = new Map();
export async function allow(ip, limit) {
  const now = Date.now();
  if (now - windowStart >= 60000) { counts = new Map(); windowStart = now; }
  saltKey ||= await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', saltKey, new TextEncoder().encode(ip)));
  const key = btoa(String.fromCharCode(...sig));
  const n = (counts.get(key) || 0) + 1;
  counts.set(key, n);
  return n <= limit;
}

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(status === 429 ? { 'Retry-After': '60' } : {}) },
});

/** POST /api/title {text}: a short summarized title for an older chat (from its first message). Nothing is stored. */
export async function handleTitle(request, env) {
  const cfg = buildConfig(env);
  const ip = clientId(request);
  const limited = await rateLimit(env, 'title', ip, { perMinute: 40, perDay: 400 });
  if (!limited.ok) return rateLimitResponse(limited);
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid JSON body.' }); }
  const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 2000) : '';
  if (!text) return json(400, { error: 'text is required.' });
  if (!env.AI || cfg.mock) return json(503, { error: 'Titles are not available right now.' });
  const title = await makeTitle(env.AI, cfg, text);
  if (title) spend(env, ip, 1).catch(() => {});
  return json(title ? 200 : 502, title ? { title } : { error: 'Could not write a title.' });
}

export function handleConfig(env) {
  const cfg = buildConfig(env);
  return json(200, { models: cfg.models, mock: cfg.mock, accounts: !!env.DB, search: cfg.search, providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, model: p.model })), version: env.CF_PAGES_COMMIT_SHA || 'dev' });
}

export async function handleChat(request, env) {
  const cfg = buildConfig(env);
  const ip = clientId(request); // opaque code from the edge middleware, never an IP address
  const limited = await rateLimit(env, 'chat', ip, { perMinute: cfg.rateLimit, perDay: cfg.dailyLimit });
  if (!limited.ok) return rateLimitResponse(limited);

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { error: 'Request too large.' });
  let body;
  try { body = JSON.parse(text); } catch { return json(400, { error: 'Invalid JSON body.' }); }
  const { value, error } = validateChatRequest(body, cfg);
  if (error) return json(400, { error });
  // "Use your own key" (API settings): replies come from the person's own provider account.
  const ownKey = parseOwnKey(body.byok);
  if (ownKey?.error) return json(400, { error: ownKey.error });

  // Each model also has its own per-person limit (expensive models get lower ones).
  const modelInfo = cfg.models.find((m) => m.id === value.model);
  const modelLimited = ownKey ? { ok: true } : await rateLimit(env, `model:${value.model}`, ip, { perMinute: modelInfo.perMinute, perDay: modelInfo.perDay });
  if (!modelLimited.ok) return rateLimitResponse(modelLimited, modelInfo.label);

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const send = (obj) => writer.write(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
  let outputChars = 0; // for estimating the cost of the reply
  const countingSend = (obj) => { if (obj.delta) outputChars += obj.delta.length; return send(obj); };

  // Opt-in web search: runs before the model, results are added to the system prompt.
  // search: true = always search, 'auto' = search only when needed (decided by a small model), false/absent = never.
  const searchMode = !cfg.search ? 'off' : body.search === true ? 'always' : body.search === 'auto' ? 'auto' : 'off';
  const runSearch = async (autoQuery) => {
    const limited = await rateLimit(env, 'search', ip, cfg.searchLimits);
    if (!limited.ok) {
      await send({ status: 'search_skipped', reason: limited.scope === 'day' ? 'Daily web search limit reached' : 'Too many searches, wait a moment' });
      return;
    }
    const query = normalizeBrands(autoQuery || buildSearchQuery(value.messages));
    await send({ status: 'searching', query });
    try {
      const { provider, items } = cfg.mock
        ? { provider: 'mock', items: [{ title: 'Example result', url: 'https://example.com/', description: 'Mock search result.' }] }
        : await webSearch(env, query, { ...cfg, userText: lastUser, kids: !!value.kids });
      if (!items.length) { await send({ status: 'search_skipped', reason: 'No results found' }); return; }
      value.messages[0] = { role: 'system', content: `${value.messages[0].content}\n\n${searchContext(query, items)}` };
      await send({ status: 'searched', provider, sources: items.map(({ title, url }) => ({ title, url })) });
    } catch {
      await send({ status: 'search_skipped', reason: 'Web search is unavailable right now' });
    }
  };

  // Links in the latest message are read automatically ("Extracting page content").
  const lastUser = [...value.messages].reverse().find((m) => m.role === 'user')?.content || '';
  const links = cfg.readLinks ? extractUrls(lastUser) : [];
  const runReadLinks = async () => {
    const limited = await rateLimit(env, 'links', ip, { perMinute: 20, perDay: 200 });
    if (!limited.ok) { await send({ status: 'read_skipped', reason: 'Link reading limit reached' }); return; }
    const pages = [];
    for (const url of links) {
      const host = new URL(url).hostname.replace(/^www\./, '');
      await send({ status: 'reading', url, host });
      try {
        const page = cfg.mock ? { url, title: host, text: `Mock content of ${url}` } : await fetchPage(url);
        pages.push(page);
        await send({ status: 'read', url: page.url, host, title: page.title });
      } catch {
        await send({ status: 'read_failed', url, host });
      }
    }
    if (pages.length) value.messages[0] = { role: 'system', content: `${value.messages[0].content}\n\n${pageContext(pages)}` };
  };

  const runPhotoSearch = async (query) => {
    const limited = await rateLimit(env, 'search', ip, cfg.searchLimits);
    if (!limited.ok) {
      await send({ error: limited.scope === 'day' ? 'Daily web search limit reached. You can search again tomorrow.' : `Rate limit hit. Please try again in ${limited.retryAfter || 60} seconds.` });
      return;
    }
    await send({ status: 'photo_searching', query });
    const { photos } = await findPhotos(normalizeBrands(query).replace(/^(?:the|a|an|some)\s+/i, ''), fetch, { kids: !!value.kids }).catch(() => ({ photos: [] }));
    if (!photos.length) {
      await send({ status: 'photo_none' });
      await send({ delta: `Hmm, I couldn't find any pictures of **${query.replace(/[*_`[\]]/g, '')}** right now. Want to try different words? Or I can draw it for you with Neon Apple. Just say "Draw ${query.replace(/["*_`]/g, '')}".` });
      return;
    }
    // Text first, then the photos under it.
    await send({ delta: `Here are a few pictures of **${query.replace(/[*_`[\]]/g, '')}** I found on the web. Tap one to see it bigger, and the links below show where each came from.` });
    await send({ photos: photos.map(({ src, title, credit }) => ({ src, title, credit })) });
    await send({ status: 'searched', provider: 'photos', sources: photos.map((p) => ({ title: p.credit ? `${p.title} (${p.credit})` : p.title, url: p.page })) });
  };

  const runImageEdit = async (instruction, inputs, kids = false) => {
    const limited = await rateLimit(env, 'image', ip, cfg.imageLimits);
    if (!limited.ok) {
      await send({ error: limited.scope === 'day' ? 'Daily image limit reached. You can create more images tomorrow.' : `Rate limit hit. Please try again in ${limited.retryAfter || 60} seconds.` });
      return;
    }
    if ((await usage(env, ip)).person >= budgetConfig(env).perPerson) {
      await send({ error: "You've used your share of PortAI's free AI for today, so image editing is paused until midnight UTC. You can still chat." });
      return;
    }
    await send({ status: 'drawing', prompt: instruction, edit: true });
    try {
      const form = new FormData();
      inputs.slice(0, 4).forEach((uri, n) => {
        const [head, b64] = uri.split(',');
        const type = head.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
        form.append(`input_image_${n}`, new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type }), `image${n}.jpg`);
      });
      const refer = inputs.length > 1 ? 'the attached images' : 'image 0';
      const words = requestedText(instruction);
      // A follow-up ("make it more professional") keeps text added earlier, spelled the same.
      const earlier = words ? '' : value.messages.slice(0, -1).filter((m) => m.role === 'user').slice(-3).reverse().map((m) => requestedText(m.content)).find(Boolean) || '';
      const spell = (w) => `(spelled letter by letter: ${[...w].join(' ')})`;
      const exact = words ? ` The text must read exactly "${words}" ${spell(words)}, in a clean, bold sans-serif font, with no extra or missing letters.`
        : earlier ? ` Keep the existing text exactly "${earlier}" ${spell(earlier)}, with no extra or missing letters.` : '';
      form.append('prompt', `Edit ${refer}: ${instruction}.${exact} Keep the original design, shapes and colours unless asked to change them; make it look polished and high quality.${kids ? ' Friendly and suitable for children.' : ''}`);
      form.append('width', '1024');
      form.append('height', '1024');
      const packed = new Response(form);
      spend(env, ip, imageNeurons() * 2).catch(() => {});
      const out = await env.AI.run(cfg.imageEditModel, { multipart: { body: packed.body, contentType: packed.headers.get('content-type') } });
      const b64 = out?.image || (typeof out === 'string' ? out : '');
      if (!b64) throw new Error('empty');
      await send({ image: b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`, prompt: instruction });
      await send({ delta: `Here's your edited image, made with Neon Apple. Want any more changes? Just say what to adjust.` });
    } catch (e) {
      await send({ error: /safety|nsfw|flagged|policy/i.test(String(e?.message)) ? 'That edit was blocked by the safety filter. Try describing a different change.' : 'The image could not be edited right now. Please try again.' });
    }
  };

  const runImageGeneration = async (prompt, kids = false) => {
    const limited = await rateLimit(env, 'image', ip, cfg.imageLimits);
    if (!limited.ok) {
      await send({ error: limited.scope === 'day' ? 'Daily image limit reached. You can create more images tomorrow.' : `Rate limit hit. Please try again in ${limited.retryAfter || 60} seconds.` });
      return;
    }
    const use = await usage(env, ip);
    if (use.person >= budgetConfig(env).perPerson) {
      await send({ error: "You've used your share of PortAI's free AI for today, so image creation is paused until midnight UTC. You can still chat." });
      return;
    }
    await send({ status: 'drawing', prompt });
    try {
      const detailed = await enhanceImagePrompt(env.AI, cfg, prompt);
      spend(env, ip, imageNeurons() + 2).catch(() => {});
      const out = await env.AI.run(cfg.imageModel, { prompt: kids ? `${detailed}. Friendly, family-friendly and suitable for children.` : detailed, steps: 4 });
      const b64 = out?.image || (typeof out === 'string' ? out : '');
      if (!b64) throw new Error('empty');
      await send({ image: `data:image/jpeg;base64,${b64}`, prompt });
      await send({ delta: `Here's your image of **${prompt.replace(/[*_`[\]]/g, '')}**, created with Neon Apple.${brandLogoNote(prompt)}` });
    } catch (e) {
      await send({ error: /safety|nsfw|flagged|policy/i.test(String(e?.message)) ? 'That image request was blocked by the safety filter. Try describing something else.' : 'The image could not be created. Please try again.' });
    }
  };

  // First message of a new chat: also write a short title for it (sent before [DONE]).
  const firstOnly = value.messages.filter((m) => m.role === 'user').length === 1;
  const titlePromise = body.title === true && firstOnly && env.AI && !cfg.mock
    ? makeTitle(env.AI, cfg, lastUser).then((t) => { if (t) spend(env, ip, 1).catch(() => {}); return t; }) : null;
  const run = async () => {
    try {
      // HTML files are made by the Coder model only.
      const coder = cfg.models.find((m) => isCoderModel(cfg, m.id));
      if (coder && !isCoderModel(cfg, value.model) && !value.images.length && wantsHtmlFile(lastUser)) {
        await send({ status: 'thinking' });
        await send({ delta: `To make an HTML file you can download, please **switch to ${coder.label}**: tap the model name at the top, pick **${coder.label}**, then send your request again. ${coder.label} writes the whole page and gives you a **⤓ Download .html** button.` });
        return;
      }
      // "Show me pictures of the Eiffel Tower" -> real photos from the web.
      const photos = !value.images.length && !cfg.mock && cfg.search ? photoQuery(lastUser) : null;
      if (photos && value.kids && (!value.kids.photos || kidsUnsafe(photos))) {
        await send({ status: 'thinking' });
        await send({ delta: !value.kids.photos ? 'Photos from the web are turned off by parental controls on this device. A parent can change this in Parental controls.' : "Sorry, I can't show pictures of that here. Want to try something else, like animals, places or space?" });
        return;
      }
      if (photos) { await runPhotoSearch(photos); return; }
      // "Draw a cat in space" -> create an image instead of writing text.
      // "Make this look 3D / add a title / turn it into a cartoon" with an attached picture -> edit it.
      if (value.editImages.length && cfg.imageEditModel && env.AI && !cfg.mock && wantsImageEdit(lastUser) && (value.images.length || !TEXT_CHANGE_RE.test(lastUser))) {
        if (value.kids && (!value.kids.images || kidsUnsafe(lastUser))) {
          await send({ status: 'thinking' });
          await send({ delta: !value.kids.images ? 'Creating images is turned off by parental controls on this device. A parent can change this in Parental controls.' : "Sorry, I can't make that here. Want to try a different change?" });
          return;
        }
        await runImageEdit(lastUser, value.editImages, !!value.kids);
        return;
      }
      const drawPrompt = !value.images.length && cfg.imageModel && env.AI && !cfg.mock ? (imagePrompt(lastUser) || imageFollowUp(value.messages)) : null;
      if (drawPrompt && value.kids && (!value.kids.images || kidsUnsafe(drawPrompt))) {
        await send({ status: 'thinking' });
        await send({ delta: !value.kids.images ? 'Creating images is turned off by parental controls on this device. A parent can change this in Parental controls.' : "Sorry, I can't draw that here. How about something fun instead, like a cat astronaut or a dragon in a castle?" });
        return;
      }
      if (drawPrompt) { await runImageGeneration(drawPrompt, !!value.kids); return; }
      // Multiport knowledge counts as a source, like a web page.
      const known = knowledgeSources(value.messages);
      if (known.length) await send({ status: 'knowledge', sources: known });
      const hint = brandHint(lastUser);
      if (hint) value.messages[0] = { role: 'system', content: `${value.messages[0].content}\n\n${hint}` };
      if (links.length) await runReadLinks();
      if (searchMode === 'always') await runSearch();
      else if (searchMode === 'auto' && !links.length && !value.images.length && !cfg.mock && env.AI && !aboutMultiportOnly(value.messages)) {
        const autoQuery = lookupQuery(value.messages) || await decideSearch(env.AI, cfg, value.messages);
        if (autoQuery) await runSearch(autoQuery);
      }
      const seeing = value.imageMsgs.reduce((n, x) => n + x.images.length, 0);
      if (ownKey) {
        await send({ status: 'thinking' });
        await runOwnKey(seeing ? withImages(value, ownKey.model) : value, ownKey, send, request.signal);
        return;
      }
      // Share the free daily AI allowance fairly (see lib/portai-budget.mjs).
      if (!cfg.mock && value.model.startsWith('@cf/')) {
        const budget = budgetConfig(env);
        const decision = chooseModel(cfg, budget, await usage(env, ip), value.model);
        if (decision.blocked) {
          await send({ error: "You've used your share of PortAI's free AI for today, so others can use it too. It resets at midnight UTC." });
          return;
        }
        if (decision.model !== value.model && !seeing) {
          const label = (id) => cfg.models.find((m) => m.id === id)?.label || 'PortAI';
          await send({ status: 'switched', from: label(value.model), to: label(decision.model), reason: decision.reason });
          value.model = decision.model;
        }
      }
      const visionModel = seeing && value.model.startsWith('@cf/') ? (isVisionModel(value.model) ? value.model : pickVisionModel(cfg)) : null;
      if (visionModel) await send({ status: 'vision', model: cfg.models.find((m) => m.id === visionModel)?.label || 'PortAI', count: value.images.length || seeing, earlier: !value.images.length });
      await send({ status: 'thinking' }); // tells the UI the model has started working
      if (cfg.mock) {
        const last = value.messages[value.messages.length - 1].content;
        await send({ delta: `**Mock mode**: no upstream model is configured.\n\nYou said:\n\n> ${last.split('\n').join('\n> ')}` });
      } else if (value.model.startsWith('@cf/')) {
        if (!env.AI) await send({ error: 'Workers AI is not connected: add an AI binding named "AI" to this Pages project and redeploy.' });
        else if (seeing) {
          // Attached images: use a model that can see (Regular / Gemma 4 by default), no backup model.
          if (!visionModel) { await send({ error: 'Looking at images is not available right now.' }); return; }
          await runWorkersAI(withImages(value, visionModel), env.AI, countingSend, { ...cfg, hedgeMs: 0 });
        } else await runWorkersAI(value, env.AI, countingSend, cfg);
        const inputChars = value.messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
        await spend(env, ip, estimateNeurons(seeing ? (isVisionModel(value.model) ? value.model : pickVisionModel(cfg)) : value.model, inputChars, outputChars, seeing) + 1);
      } else if (!cfg.apiKey) {
        await send({ error: 'PortAI is not configured yet: add the PORTAI_API_KEY secret in your Cloudflare Pages project settings and redeploy.' });
      } else {
        await proxyUpstream(value, cfg, send, request.signal);
      }
    } catch {
      await send({ error: 'Could not reach the model provider.' }).catch(() => {});
    } finally {
      const title = titlePromise && await titlePromise.catch(() => null);
      if (title) await send({ title }).catch(() => {});
      await writer.write(encoder.encode('data: [DONE]\n\n')).catch(() => {});
      await writer.close().catch(() => {});
    }
  };
  const done = run();

  return {
    response: new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
      },
    }),
    done,
  };
}

// ---------- Images ----------

const VISION_RE = /gemma-[34]|llama-4|vision|qwen[\d.]*-?vl|kimi-k2|mistral-small-3|inkling/i;
export const isVisionModel = (id) => VISION_RE.test(id);
/** The model used when images are attached: PORTAI_VISION_MODEL, else the first vision-capable model. */
export function pickVisionModel(cfg) {
  return cfg.visionModel || cfg.models.map((m) => m.id).find(isVisionModel) || null;
}
/** Copy of the payload with the latest user message turned into text + image parts. */
export function withImages(payload, model) {
  const messages = payload.messages.slice();
  const offset = messages.length - (payload.messages.filter((m) => m.role !== 'system').length); // skip the system prompt
  const list = payload.imageMsgs || [{ index: messages.length - 1 - offset, images: payload.images }];
  for (const { index, images } of list) {
    const i = index + offset;
    messages[i] = { role: 'user', content: [{ type: 'text', text: messages[i].content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] };
  }
  return { ...payload, model, messages };
}

// "Draw a dog surfing", "generate an image of a castle", "make me a logo for ..."
const DRAW_LEAD = /^(?:(?:can|could|would|will) you\s+|please\s+|pls\s+|i want you to\s+|i'd like you to\s+|now\s+)*/i;
const DRAW_VERB = /^(?:draw|paint|sketch|illustrate)(?:\s+(?:me|us))?\s+(.+)$/i;
const DRAW_NOUN = /^(?:generate|create|make|design|render|produce)(?:\s+(?:me|us))?\s+(?:an?\s+|the\s+|some\s+)?((?:(?:ai|realistic|cartoon|cute|cool|simple|hd|4k|funny|pixel art|anime)\s+)*)(image|picture|pic|photo|drawing|illustration|artwork|art|painting|portrait|wallpaper|logo|icon|poster|sketch|render|meme)s?(?:\s*$|[\s:,]+(?:(?:of|for|showing|with|about|that shows|depicting)\s+|(?=[:,]))(.*)$|:\s*(.*)$)/i;
const NOT_DRAWING = /^(?:conclusions?|attention|a (?:line|comparison|distinction|picture with words|word picture)|the line|comparisons?|parallels?|inspiration|lessons?|up|out|on|from|near|closer|blood|a blank|straws?|a picture (?:with|in) words)\b/i;
const ENHANCE_PROMPT = [
  'You turn short image requests into one detailed visual description for an AI image generator.',
  'Describe the subject, shapes, colours, style, composition, background and lighting in plain words, under 70 words.',
  'If the request names a real logo, product, landmark, character or person, describe exactly what it looks like (shapes, colours, layout) instead of only naming it.',
  "Keep the user's intent and any style they asked for. Output only the description, no quotes or extra text.",
].join(' ');

/** Expand a short image request into a detailed description (falls back to the original). */
export async function enhanceImagePrompt(ai, cfg, prompt, timeoutMs = 5000) {
  const model = cfg.imagePromptModel || cfg.models.find((m) => /gemma/.test(m.id))?.id || cfg.models.find((m) => m.id.startsWith('@cf/'))?.id;
  if (!model || cfg.imagePromptModel === '0') return prompt;
  try {
    const result = await Promise.race([
      ai.run(model, { messages: [{ role: 'system', content: ENHANCE_PROMPT }, { role: 'user', content: prompt }], max_tokens: 160, temperature: 0.4, ...thinkingOff(model) }),
      new Promise((r) => setTimeout(r, timeoutMs, null)),
    ]);
    const text = String(result?.response ?? result?.choices?.[0]?.message?.content ?? '').replace(/^["“]|["”]$/g, '').trim();
    return text.length >= 10 && text.length <= 1500 ? `${prompt}. ${text}` : prompt;
  } catch {
    return prompt;
  }
}

// Real brands' logos can't be copied exactly by image models (and are trademarks).
const BRAND_LOGO_RE = /\b(logo|icon)s?\b/i;
/** A short note when someone asks for a real brand's logo. */
export function brandLogoNote(prompt) {
  if (!BRAND_LOGO_RE.test(prompt)) return '';
  const words = prompt.replace(/^an?\s+/i, '').split(/\s+/);
  const brandy = /\b(google|ga4|apple|microsoft|amazon|meta|facebook|instagram|tiktok|youtube|netflix|nike|adidas|coca|pepsi|starbucks|mcdonald|disney|tesla|samsung|spotify|twitter|whatsapp|snapchat|discord|reddit|linkedin|android|windows|chrome|firefox|safari|openai|chatgpt|analytics)\b/i.test(prompt)
    // "Nike logo", "logo of Nike" = an existing brand; "a logo for my bakery / for Multiport" = designing a new one.
    || (/\b(logo|icon)s?\s+of\b/i.test(prompt) || !/\b(logo|icon)s?\s+for\b/i.test(prompt)) && words.some((w, i) => i > 0 && /^[A-Z][A-Za-z0-9&.-]+$/.test(w) && !/^(I|A|An|The)$/.test(w));
  return brandy ? '\n\n_Note: AI images can only make a lookalike, not the exact official logo. For the real logo, use the company\'s official brand or press page._' : '';
}

// "Try again", "another one", "make it blue" right after PortAI created an image.
const IMAGE_REPLY_RE = /Here's your image of \*\*(.+?)\*\*, created with/;
const REDO_RE = /^(?:please\s+)?(?:try again|again|redo|retry|regenerate|re-?do it|do it again|another(?: one)?|one more(?: time)?|a new one|new one|a different one|different one|make (?:another|a new) one|more|again please)\b[\s!.?]*$/i;
const TWEAK_RE = /^(?:(?:now|ok|okay|and|but|please|can you|could you)\s+)*(?:make it|make them|make the|change it|change the|turn it|turn the|add|remove|without|with|put|in|but|more|less|less of|using|as a|as an)\b(.+)$/i;
/** The new image description for a follow-up to an image PortAI just created, else null. */
export function imageFollowUp(messages = []) {
  const chat = messages.filter((m) => m.role !== 'system');
  const last = chat[chat.length - 1];
  const prev = chat[chat.length - 2];
  if (!last || last.role !== 'user' || prev?.role !== 'assistant') return null;
  const before = prev.content.match(IMAGE_REPLY_RE)?.[1];
  if (!before) return null;
  const text = last.content.trim();
  if (REDO_RE.test(text)) return before;
  // A change to the picture: short, not a question, and not asking for information.
  const isQuestion = /\?/.test(text) || /^(?:what|why|how|when|where|who|which|is|are|was|were|can|could|does|do|did|will|would|should|tell|explain)\b/i.test(text);
  const wantsInfo = /\b(?:details?|info|information|explain|explanation|tell me|meaning|history|facts?|about it)\b/i.test(text);
  if (!isQuestion && !wantsInfo && text.split(/\s+/).length <= 10 && TWEAK_RE.test(text)) return `${before}, ${text.replace(/[.!]+$/, '')}`;
  return null;
}

// A follow-up like "make it shorter" is about the text, not the picture shown earlier.
const TEXT_CHANGE_RE = /\b(?:shorter|longer|simpler|formal|casual|funnier|paragraphs?|essay|sentences?|bullet|list|summary|answer|reply|email|letter|poem|story|code|script|translate|rewrite|reword|explain)\b/i;
// Asking to change an attached picture (not to describe it).
const EDIT_RE = /\b(?:make (?:it|this|them|that)\b|turn (?:it|this|them)|change (?:the|it|this)|edit|add (?:a |an |some |the )?\w+|remove|replace|put (?:a |an |the )?\w+|convert|redesign|restyle|in the style of|style it|3d|three[- ]d|cartoon|anime|pixel art|watercolou?r|recolou?r|colou?r (?:it|this)|(?:new|different|change the) background|improve|enhance|transform|look (?:more |like )|text (?:above|below|on)|add text|write .* on)\b/i;
const DESCRIBE_RE = /^(?:what|who|where|which|why|how many|is (?:this|it|there)|are (?:there|these)|does|do you|can you (?:see|tell|read|describe|explain)|describe|explain|read|identify|tell me|translate|summari[sz]e|what's wrong)\b/i;
/** The exact words someone wants written on an image ("…text that says Your own MathArt Block…"). */
export function requestedText(text) {
  const t = String(text);
  const quoted = t.match(/["“']([^"”']{2,60})["”']/);
  if (quoted) return quoted[1].trim();
  const end = '(?=\\s+(?:and|in|on|above|below|with|before|to|using|at|for)\\b|[.,!?]|$)';
  for (const lead of ['\\b(?:says|saying|reads|reading)', '\\b(?:with the (?:text|words?)|titled|title|caption)']) {
    const m = t.match(new RegExp(`${lead}\\s*:?\\s+(.{2,60}?)${end}`, 'i'));
    if (m && !/^(?:above|below|on|in|it|this|that)\\b/i.test(m[1])) return m[1].trim();
  }
  return '';
}

/** Whether the message asks to edit the attached image(s). */
export const wantsImageEdit = (text) => { const t = String(text).trim(); return t.length > 0 && t.length <= 600 && EDIT_RE.test(t) && !DESCRIBE_RE.test(t); };

/** The image description if the user asks PortAI to create an image, else null. */
export function imagePrompt(text) {
  const t = String(text).trim().replace(/[.!?]+$/, '').replace(DRAW_LEAD, '');
  if (t.length > 1500 || /```/.test(t)) return null;
  let prompt = null;
  const v = t.match(DRAW_VERB);
  if (v && !NOT_DRAWING.test(v[1])) prompt = v[1];
  const n = !prompt && t.match(DRAW_NOUN);
  if (n) {
    const style = n[1].trim();
    const kind = n[2].toLowerCase();
    const subject = (n[3] || n[4] || '').trim();
    if (/^how\b/i.test(subject)) return null; // "a picture of how to tie a tie" is a how-to question
    // Keep the kind when it matters ("a logo for my bakery"), drop generic words ("an image of a cat").
    const generic = /^(image|picture|pic|photo|render)$/.test(kind);
    if (generic) prompt = subject ? `${subject}${style ? `, ${style} style` : ''}` : null;
    else prompt = `a ${style ? `${style} ` : ''}${kind}${subject ? ` for ${subject}` : ''}`;
  }
  return prompt && prompt.trim().length >= 2 ? prompt.trim() : null;
}

// How to turn hidden reasoning off (or as low as possible) for each model family.
export function thinkingOff(model) {
  if (/gpt-oss/.test(model)) return { reasoning_effort: 'low' }; // gpt-oss can't fully disable reasoning
  if (/glm-5/.test(model)) return { reasoning_effort: 'low' }; // GLM-5 ignores enable_thinking; 'low' skips thinking
  if (/granite|mistral|llama|qwen2\.5/.test(model)) return {}; // no thinking mode (and they reject chat_template_kwargs)
  return { chat_template_kwargs: { enable_thinking: false } };
}

// Cloudflare Workers AI (free daily allocation, no API key, zero data retention).
const ROUTER_PROMPT = [
  'You decide whether an AI assistant needs a web search to answer the latest user message well.',
  'Search for: current events, news, weather, local time, exchange rates, prices, sports, release dates, anything recent or that may have changed, statistics, and specific products, apps, companies, brands, people, places, books, shows or services the assistant may not know well (especially newer or smaller ones), or when the user asks to look something up. If unsure whether the assistant knows a named thing, search.',
  'Do not search for: greetings, small talk, general knowledge, math, coding, writing, translation, opinions or advice that do not need facts, questions about Multiport or PortAI, or follow-ups that only ask to rewrite, translate, shorten or explain the previous answer.',
  `Today is ${new Date().toISOString().slice(0, 10)}.`,
  'If the latest message is a short follow-up (like "tmobile" or "and AT&T?"), write a standalone query that combines it with the earlier question (e.g. "T-Mobile FCC fine privacy violations").',
  'Reply with exactly one line: either NO, or SEARCH: followed by a short web search query (in the language of the question).',
].join(' ');

// Brand names people often type without their punctuation or spacing ("ATT" for AT&T).
export const BRAND_ALIASES = [
  [/\bATT\b|\bAT and T\b|\bAT ?& ?T\b/gi, 'AT&T'], [/\bT ?mobile\b|\bTmobile\b/gi, 'T-Mobile'], [/\bB ?of ?A\b|\bBofA\b/g, 'Bank of America'],
  [/\bH ?& ?M\b|\bHandM\b/gi, 'H&M'], [/\bP ?& ?G\b|\bPandG\b/g, 'Procter & Gamble'], [/\bJ ?& ?J\b/g, 'Johnson & Johnson'], [/\bA ?& ?W\b/g, 'A&W'],
  [/\bB ?& ?N\b|\bBarnes and Noble\b/gi, 'Barnes & Noble'], [/\bM ?& ?Ms?\b/g, "M&M's"], [/\bChick ?fil ?a\b/gi, 'Chick-fil-A'], [/\bWal ?mart\b/gi, 'Walmart'],
  [/\bMc ?donalds\b/gi, "McDonald's"], [/\bYou ?tube\b/gi, 'YouTube'], [/\bTik ?tok\b/gi, 'TikTok'], [/\bPlay ?station\b|\bPS5\b/gi, 'PlayStation'],
  [/\bX ?box\b/gi, 'Xbox'], [/\bCoca ?cola\b/gi, 'Coca-Cola'], [/\bDisney ?plus\b|\bDisney\+/gi, 'Disney+'], [/\bApple ?TV ?plus\b/gi, 'Apple TV+'],
  [/\bopen ?ai\b/gi, 'OpenAI'], [/\bchat ?gpt\b/gi, 'ChatGPT'], [/\bdeep ?seek\b/gi, 'DeepSeek'], [/\bduck ?duck ?go\b/gi, 'DuckDuckGo'], [/\bpay ?pal\b/gi, 'PayPal'],
];

/** Spell common brand names properly ("ATT" -> "AT&T"), for search queries. */
export function normalizeBrands(text) {
  return BRAND_ALIASES.reduce((t, [re, name]) => t.replace(re, name), String(text));
}

/** A note for the model when the user wrote a brand in a shortened form. */
export function brandHint(text) {
  const found = [];
  for (const [re, name] of BRAND_ALIASES) {
    for (const m of String(text).matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) {
      if (m[0].toLowerCase() !== name.toLowerCase() && !found.some((f) => f[1] === name)) found.push([m[0], name]);
    }
  }
  return found.length ? `Note: in the user's message, ${found.map(([w, n]) => `"${w}" means ${n}`).join(', ')}.` : '';
}

// Comparisons and "what is X" questions about named things should always be looked up:
// small router models often answer NO for brands they don't know (e.g. "Cape vs AT&T").
const LOOKUP_RE = /\b(vs\.?|versus|compare[ds]?|comparison|difference between|better than|alternatives? to|review|reviews|worth it|what is|what's|who is|who's|tell me about|have you heard of|do you know)\b|\band\b.*\?$/i;
const SKIP_RE = /\b(multiport\w*|portai|port ai)\b/i;
/** A search query for the latest message when it compares or asks about named things (or null). */
export function lookupQuery(messages = []) {
  const last = normalizeBrands([...messages].reverse().find((m) => m.role === 'user')?.content?.trim() || '');
  // A short follow-up ("tmobile", "and AT&T?") depends on the earlier question: let the router, which
  // reads the conversation, write the search query instead.
  const earlierUser = messages.filter((m) => m.role === 'user').length > 1;
  if (earlierUser && last.split(/\s+/).length <= 4 && !/\b(?:vs\.?|versus|compare)\b/i.test(last)) return null;
  if (!last || last.length > 300 || SKIP_RE.test(last) || /```/.test(last)) return null;
  // Rewriting the previous answer ("translate that to Spanish", "make it shorter") needs no search.
  if (/^(?:(?:can|could|would) you\s+|please\s+|now\s+)*(?:translate|rewrite|reword|rephrase|paraphrase|summari[sz]e|shorten|simplify|expand|proofread|correct|fix|format|turn (?:it|that|this)|make (?:it|that|this)|say (?:it|that|this)|write (?:it|that|this))\b/i.test(last)) return null;
  // Live data (weather, local time, exchange rates, definitions) always needs a lookup.
  if (weatherPlace(last) || timePlace(last) || parseCurrency(last) || dictionaryWord(last)) return last.replace(/\s+/g, ' ').slice(0, 200);
  // Needs a name: a capitalised word that isn't the first word, or a brand like AT&T / T-Mobile.
  const all = last.split(/\s+/);
  const words = all.slice(1);
  const named = words.some((w, i) => !/[.!?:]$/.test(all[i]) && !/^(I|I'm|I've|I'd|I'll|English|Spanish|French|German|Italian|Portuguese|Chinese|Japanese|Korean|Arabic|Russian|Hindi|Dutch|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)[.,!?]?$/.test(w) && /^[A-Z][\w&.-]*[A-Za-z&]/.test(w.replace(/^["“'(]/, ''))) || /\b[A-Z]+&[A-Z]+\b|\b[A-Z]-[A-Z][a-z]+/.test(last);
  if (!named) return null;
  if (!LOOKUP_RE.test(last) && words.length > 6) return null; // a short "Cape Carrier and AT&T" counts too
  return normalizeBrands(last.replace(/\s+/g, ' ')).slice(0, 200);
}

/**
 * Ask a small, cheap model whether the latest message needs a web search.
 * @returns {Promise<string|null>} the search query, or null for no search
 */
const TITLE_PROMPT = 'Write a short title (2 to 6 words) for a chat that starts with the message below. Use sentence case, no quotes, no emojis and no full stop. Name the topic, do not answer the message. Reply with the title only.';
/** Remove quotes, labels, emojis and trailing punctuation from a model-written title. */
export function cleanTitle(text) {
  const t = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const out = t.replace(/^(?:title|chat title)\s*:\s*/i, '').replace(/[*_#`]/g, '')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').replace(/^["“'‘\s]+|["”'’\s]+$/g, '').replace(/[.!?:;,\s]+$/, '').replace(/\s+/g, ' ').trim();
  const cased = /^[a-z](?![A-Z])/.test(out) ? out[0].toUpperCase() + out.slice(1) : out; // "iPhone …" stays
  return cased.length >= 2 && cased.length <= 60 ? cased : null;
}
/** A short summarized title for a new chat, written by a small model (null if it fails). */
export async function makeTitle(ai, cfg, firstMessage, timeoutMs = 12000) {
  const model = cfg.titleModel || cfg.searchRouter || cfg.models.find((m) => /granite/.test(m.id))?.id || cfg.models.find((m) => m.id.startsWith('@cf/'))?.id;
  if (!model || !firstMessage.trim()) return null;
  try {
    const result = await Promise.race([
      ai.run(model, { messages: [{ role: 'system', content: TITLE_PROMPT }, { role: 'user', content: firstMessage.replace(/\s+/g, ' ').slice(0, 600) }], max_tokens: 24, temperature: 0.2, ...thinkingOff(model) }),
      new Promise((r) => setTimeout(r, timeoutMs, null)),
    ]);
    return cleanTitle(result?.response ?? result?.choices?.[0]?.message?.content);
  } catch {
    return null;
  }
}

export async function decideSearch(ai, cfg, messages, timeoutMs = 3000) {
  const router = cfg.searchRouter || cfg.models.find((m) => /granite/.test(m.id))?.id || cfg.models.find((m) => m.id.startsWith('@cf/'))?.id;
  if (!router) return null;
  const convo = messages.filter((m) => m.role !== 'system').slice(-4)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.replace(/\s+/g, ' ').slice(0, 500)}`).join('\n');
  try {
    const result = await Promise.race([
      ai.run(router, { messages: [{ role: 'system', content: ROUTER_PROMPT }, { role: 'user', content: convo }], max_tokens: 40, temperature: 0, ...thinkingOff(router) }),
      new Promise((r) => setTimeout(r, timeoutMs, null)),
    ]);
    const text = String(result?.response ?? result?.choices?.[0]?.message?.content ?? '').trim();
    const m = text.match(/SEARCH:\s*["“]?(.+?)["”]?\s*$/im);
    return m ? m[1].slice(0, 200) : null;
  } catch {
    return null; // if unsure, just answer without searching
  }
}

function workersAiError(e) {
  const msg = String(e?.message || e);
  return /3036|daily free allocation/i.test(msg) ? "Today's free AI allowance has been used up. It resets at 00:00 UTC."
    : /429|rate.?limit|too many/i.test(msg) ? 'Rate limit hit. Please wait a moment and try again.'
    : /3040|capacity/i.test(msg) ? 'The model is busy right now. Please try again in a moment.'
    : /access|allowed|permission|terms|5018|5035|403/i.test(msg) ? 'This Cloudflare account is not allowed to use this model. Pick another model in wrangler.toml.'
    : 'The model could not be reached.';
}

/** Parse a Workers AI SSE stream into text deltas. Returning early cancels the stream. */
async function* workersAiDeltas(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          const j = JSON.parse(data);
          // Some (older) Workers AI models send digit tokens as JSON numbers, e.g. {"response":1}.
          const raw = j.response ?? j.choices?.[0]?.delta?.content; // reasoning/thinking tokens are not shown
          const delta = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
          if (delta) yield delta;
        } catch { /* ignore partial lines */ }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Start a model and resolve once its first word arrives (or it fails / ends). */
function startModel(ai, model, payload, cfg) {
  const attempt = { model };
  attempt.first = (async () => {
    const stream = await ai.run(model, {
      messages: payload.messages,
      temperature: payload.temperature,
      max_tokens: isCoderModel(cfg, model) ? Math.max(cfg.maxTokens || 0, 3072) : (cfg.maxTokens || 2048), // Coder writes whole HTML files
      stream: true,
      // Thinking makes the first word take 5-7 s, so keep it off/low by default for chat.
      ...(cfg.thinking ? {} : thinkingOff(model)),
    });
    attempt.iter = workersAiDeltas(stream);
    return attempt.iter.next();
  })();
  attempt.first.catch(() => {});
  return attempt;
}

/** Pick a backup model for when the chosen one is slow or busy (cheap, fast general models first). */
export function pickFallback(cfg, model) {
  const ids = cfg.models.map((m) => m.id).filter((id) => id.startsWith('@cf/') && id !== model);
  const preferred = cfg.fallbackModels?.length ? cfg.fallbackModels : ids.slice(0, 2);
  return preferred.find((id) => id !== model && ids.includes(id));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms, 'timeout'));

// Cloudflare Workers AI. If the chosen model hasn't produced its first word after
// a few seconds (it's queued/busy), a backup model is started in parallel and
// whichever answers first wins; the other is cancelled. The UI is told honestly.
async function runWorkersAI(payload, ai, send, cfg = {}) {
  const label = (id) => cfg.models?.find((m) => m.id === id)?.label || id;
  let primary = startModel(ai, payload.model, payload, cfg);
  let winner = primary;
  let firstResult;
  const hedgeMs = cfg.hedgeMs ?? 5000;
  const fallbackId = hedgeMs > 0 ? pickFallback(cfg, payload.model) : undefined;

  const outcome = await Promise.race([primary.first.then(() => 'primary', () => 'primary-failed'), fallbackId ? sleep(hedgeMs) : new Promise(() => {})]);
  if (outcome === 'primary') {
    firstResult = await primary.first;
  } else if (!fallbackId) {
    await send({ error: workersAiError(await primary.first.catch((e) => e)) });
    return;
  } else {
    // Slow or failed: try the backup model (in parallel if the primary is merely slow).
    const backup = startModel(ai, fallbackId, payload, cfg);
    const race = [backup.first.then((r) => ({ a: backup, r }))];
    if (outcome === 'timeout') race.push(primary.first.then((r) => ({ a: primary, r })));
    try {
      ({ a: winner, r: firstResult } = await Promise.any(race));
    } catch (e) {
      const err = await primary.first.catch((x) => x);
      await send({ error: workersAiError(err instanceof Error ? err : e?.errors?.[0]) });
      return;
    }
    const loser = winner === backup ? primary : backup;
    loser.first.then(() => loser.iter?.return()).catch(() => {});
    if (winner === backup) await send({ status: 'switched', from: label(payload.model), to: label(fallbackId), reason: outcome === 'timeout' ? 'busy' : 'error' });
  }

  if (!firstResult || firstResult.done) return;
  await send({ delta: firstResult.value });
  for (;;) {
    const { value, done } = await winner.iter.next();
    if (done) return;
    await send({ delta: value });
  }
}

/** Reply with the person's own provider key (never stored or logged). */
async function runOwnKey(payload, own, send, signal) {
  const temperature = Math.min(own.maxTemp ?? 2, payload.temperature);
  const body = { model: own.model, messages: payload.messages, stream: true };
  if (!/^(?:o\d|gpt-5)/i.test(own.model)) body.temperature = temperature; // reasoning models only accept the default
  await proxyUpstream(body, { apiBase: own.base, apiKey: own.key, provider: own.name }, send, signal);
}

async function proxyUpstream(payload, cfg, send, signal) {
  const upstream = await fetch(`${cfg.apiBase}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'User-Agent': 'PortAI/0.1',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!upstream.ok || !upstream.body) {
    const s = upstream.status;
    await send({
      error: cfg.provider ? (s === 401 || s === 403 ? `${cfg.provider} rejected your API key. Check it in the menu → API.`
        : s === 429 ? `${cfg.provider} says you've hit your rate limit or run out of credit.`
        : s === 404 || s === 400 ? `${cfg.provider} doesn't accept the model "${payload.model}". Check the model name in the menu → API.`
        : `${cfg.provider} returned an error (${s}). Please try again.`)
        : s === 401 || s === 403 ? 'The model provider rejected the server credentials.'
        : s === 429 ? 'Rate limit hit. Please wait a moment and try again.'
        : s === 404 ? 'The selected model is not available at the configured provider.'
        : `The model provider returned an error (${s}).`,
    });
    return;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta?.content;
        if (delta) await send({ delta });
      } catch { /* ignore keep-alives / partial lines */ }
    }
  }
}
