/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// GET /badge-alternativeto.svg: AlternativeTo's official badge, fetched by PortAI's server
// and cached, so visitors' browsers never contact alternativeto.net (no IP or referrer leak)
// and the strict CSP (img-src 'self' data:) stays as it is.

const SOURCE = 'https://alternativeto.net/static/badges/badge-wide-color.svg';

export async function onRequestGet({ request, waitUntil }) {
  const cache = caches.default;
  const key = new Request(new URL('/badge-alternativeto.svg', request.url).href);
  const hit = await cache.match(key);
  if (hit) return hit;
  let res;
  try {
    res = await fetch(SOURCE, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PortAI badge)', Accept: 'image/svg+xml' }, cf: { cacheTtl: 86400 } });
  } catch {
    return new Response('Badge unavailable', { status: 502 });
  }
  const type = res.headers.get('content-type') || '';
  const svg = res.ok && /svg/.test(type) ? await res.text() : '';
  // Only pass through a real SVG without scripts (it's shown as an <img>, but be safe).
  if (!svg.includes('<svg') || /<script|on\w+\s*=|javascript:/i.test(svg)) return new Response('Badge unavailable', { status: 502, headers: { 'Cache-Control': 'no-store' } });
  const out = new Response(svg, {
    headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' },
  });
  waitUntil(cache.put(key, out.clone()));
  return out;
}
