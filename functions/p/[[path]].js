/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Privacy-friendly analytics (Plausible), served through PortAI's own domain:
//   GET  /p/s.js -> Plausible's script for this site (cached)
//   POST /p/e    -> page-view events, forwarded to Plausible
// Visitors' browsers never contact plausible.io. Visitors' IP addresses are never sent either:
// the edge middleware already removed them, and Plausible gets a stand-in address made from the
// opaque client code (in the 2001:db8::/32 documentation range), so it can count unique visitors
// without knowing anyone's IP or location. Only page views are counted: never chat content.

import { clientId } from '../../lib/portai-privacy.mjs';

const SCRIPT = 'https://plausible.io/js/pa-ygHP7KCEd9kcsSChC84jC.js';
const EVENTS = 'https://plausible.io/api/event';

/** A stand-in IPv6 address from the opaque client code (never a real IP). */
export function standInAddress(code) {
  const hex = String(code).replace(/[^0-9a-f]/gi, '').padEnd(24, '0').slice(0, 24);
  return `2001:db8:${hex.match(/.{4}/g).join(':')}`;
}

export async function onRequest({ request, params, waitUntil }) {
  const path = [].concat(params.path || []).join('/');
  if (path === 's.js' && request.method === 'GET') {
    const cache = caches.default;
    const key = new Request(new URL('/p/s.js', request.url).href);
    const hit = await cache.match(key);
    if (hit) return hit;
    const res = await fetch(SCRIPT);
    if (!res.ok) return new Response('', { status: 502 });
    const out = new Response(await res.text(), { headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=21600' } });
    waitUntil(cache.put(key, out.clone()));
    return out;
  }
  if (path === 'e' && request.method === 'POST') {
    const body = await request.text();
    if (body.length > 4096) return new Response('', { status: 413 });
    const res = await fetch(EVENTS, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': request.headers.get('user-agent') || '',
        'X-Forwarded-For': standInAddress(clientId(request)),
        // Plausible reads CF-Connecting-IP first; without it, Cloudflare's own outgoing address can be
        // used and Plausible's bot filter drops the visit as data-center traffic.
        'CF-Connecting-IP': standInAddress(clientId(request)),
        // Plausible's debug flag (answers with the IP it would use; never recorded).
        ...(request.headers.get('x-debug-request') === 'true' ? { 'X-Debug-Request': 'true' } : {}),
      },
    });
    const headers = { 'Content-Type': res.headers.get('content-type') || 'text/plain', 'Cache-Control': 'no-store' };
    if (res.headers.get('x-plausible-dropped')) headers['X-Plausible-Dropped'] = res.headers.get('x-plausible-dropped');
    return new Response(res.body, { status: res.status, headers });
  }
  return new Response('Not found', { status: 404 });
}
