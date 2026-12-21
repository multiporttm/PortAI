/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Privacy-friendly analytics (Multiport's own Umami), served through PortAI's own domain:
//   GET  /u/script.js -> Umami's tracker script (cached)
//   POST /u/api/send  -> page-view events, forwarded to Umami
// Visitors' browsers never contact the Umami server, and their IP addresses are never sent: the
// edge middleware already removed them, and Umami gets a stand-in address made from the opaque
// client code (X-PortAI-Visitor, read via Umami's CLIENT_IP_HEADER), so it can count unique
// visitors without knowing anyone's IP or location. Page views only.

import { clientId, standInAddress } from '../../lib/portai-privacy.mjs';

const DEFAULT_HOST = 'https://analytics.multiportllc.com';

export async function onRequest({ request, params, env = {}, waitUntil }) {
  const host = String(env.PORTAI_UMAMI_URL || DEFAULT_HOST).replace(/\/+$/, '');
  const path = [].concat(params.path || []).join('/');
  if (path === 'script.js' && request.method === 'GET') {
    const cache = caches.default;
    const key = new Request(new URL('/u/script.js', request.url).href);
    const hit = await cache.match(key);
    if (hit) return hit;
    const res = await fetch(`${host}/script.js`);
    if (!res.ok) return new Response('', { status: 502 });
    const out = new Response(await res.text(), { headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=21600' } });
    waitUntil(cache.put(key, out.clone()));
    return out;
  }
  if (path === 'api/send' && request.method === 'POST') {
    const body = await request.text();
    if (body.length > 8192) return new Response('', { status: 413 });
    const standIn = standInAddress(clientId(request));
    const res = await fetch(`${host}/api/send`, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': request.headers.get('user-agent') || '',
        'Accept-Language': request.headers.get('accept-language') || '',
        'X-PortAI-Visitor': standIn,
      },
    });
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' } });
  }
  return new Response('Not found', { status: 404 });
}
