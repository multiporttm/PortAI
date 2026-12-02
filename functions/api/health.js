/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Cloudflare Pages Function: GET /api/health
// GET /api/health?check=search also reports whether the SearXNG search server is reachable
// (only yes/no and an HTTP status: never the secret key or any search data).

import { buildConfig } from '../../lib/portai-core.mjs';
import { searxngKey } from '../../lib/portai-search.mjs';

export async function onRequestGet({ request, env }) {
  const headers = { 'Cache-Control': 'no-store' };
  if (new URL(request.url).searchParams.get('check') !== 'search') return Response.json({ ok: true }, { headers });
  const cfg = buildConfig(env);
  const key = await searxngKey(env, cfg);
  const searxng = { configured: !!cfg.searxngUrl, keySet: !!key, status: null, json: false };
  if (cfg.searxngUrl) {
    try {
      const url = new URL('/search', cfg.searxngUrl);
      url.search = new URLSearchParams({ q: 'test', format: 'json' }).toString();
      const res = await fetch(url, { headers: { 'User-Agent': 'PortAI/0.1', Accept: 'application/json', ...(key ? { 'X-PortAI-Key': key } : {}) } });
      searxng.status = res.status;
      searxng.json = /json/.test(res.headers.get('content-type') || '');
    } catch (e) {
      searxng.status = `error: ${String(e?.message || e).slice(0, 80)}`;
    }
  }
  return Response.json({ ok: true, searxng }, { headers });
}
