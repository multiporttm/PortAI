/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Privacy-friendly analytics (Umami Cloud), served through PortAI's own domain:
//   GET  /u/script.js -> Umami's tracker script (cached)
//   POST /u/api/send  -> page-view events, forwarded to Umami
// Visitors' browsers never contact umami.is, and their IP addresses are never sent: the edge
// middleware already removed them, and Umami gets a stand-in address made from the opaque client
// code, so it can count unique visitors without knowing anyone's IP or location. Page views only.

import { clientId } from '../../lib/portai-privacy.mjs';
import { standInAddress } from '../p/[[path]].js';

const SCRIPT = 'https://cloud.umami.is/script.js';
const EVENTS = 'https://gateway.umami.is/api/send';

export async function onRequest({ request, params, waitUntil }) {
  const path = [].concat(params.path || []).join('/');
  if (path === 'script.js' && request.method === 'GET') {
    const cache = caches.default;
    const key = new Request(new URL('/u/script.js', request.url).href);
    const hit = await cache.match(key);
    if (hit) return hit;
    const res = await fetch(SCRIPT);
    if (!res.ok) return new Response('', { status: 502 });
    const out = new Response(await res.text(), { headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=21600' } });
    waitUntil(cache.put(key, out.clone()));
    return out;
  }
  if (path === 'api/send' && request.method === 'POST') {
    const body = await request.text();
    if (body.length > 8192) return new Response('', { status: 413 });
    const standIn = standInAddress(clientId(request));
    const res = await fetch(EVENTS, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': request.headers.get('user-agent') || '',
        'Accept-Language': request.headers.get('accept-language') || '',
        'X-Forwarded-For': standIn,
        'X-Real-IP': standIn,
        'X-Client-IP': standIn,
        'CF-Connecting-IP': standIn,
      },
    });
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' } });
  }
  return new Response('Not found', { status: 404 });
}
