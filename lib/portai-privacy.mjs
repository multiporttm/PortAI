/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// IP addresses are stripped at the edge, before any PortAI code sees the request.
//
// The middleware calls anonymize() first: it turns the visitor's IP into a one-way,
// salted SHA-256 code (only used to count messages for rate limits), then removes every
// header that carries an IP address. Everything after that (chat, search, link reading,
// accounts, sync) only ever sees the opaque code in the X-PortAI-Client header.

/** Headers that can carry the visitor's IP address (lower-case). */
export const IP_HEADERS = [
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-pseudo-ipv4', 'true-client-ip',
  'x-forwarded-for', 'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'forwarded', 'x-forwarded',
  'forwarded-for', 'x-original-forwarded-for', 'fastly-client-ip', 'x-appengine-user-ip',
];
export const CLIENT_HEADER = 'x-portai-client';

let isolateSalt; // used when there's no database (local dev): random per server instance
let saltPromise;

/** The secret salt shared by all Cloudflare servers (stored in D1; never leaves the server). */
async function getSalt(env) {
  if (!env?.DB) {
    isolateSalt ||= [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    return isolateSalt;
  }
  saltPromise ||= (async () => {
    const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT OR IGNORE INTO settings (name, value) VALUES (?, ?)').bind('client_salt', fresh).run();
    const row = await env.DB.prepare('SELECT value FROM settings WHERE name = ?').bind('client_salt').first();
    return row.value;
  })().catch((e) => { saltPromise = undefined; throw e; });
  return saltPromise;
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Replace the visitor's IP with an opaque code and strip all IP headers.
 * @returns {Promise<Request>} a copy of the request with no IP address in it
 */
export async function anonymize(request, env) {
  const headers = new Headers(request.headers);
  const ip = headers.get('cf-connecting-ip') || headers.get('cf-connecting-ipv6') || headers.get('x-real-ip') || headers.get('x-forwarded-for')?.split(',')[0].trim() || '';
  for (const h of IP_HEADERS) headers.delete(h);
  headers.delete(CLIENT_HEADER); // never trust a code sent by the client
  if (ip) {
    let salt;
    try { salt = await getSalt(env); } catch { salt = await getSalt({}); }
    headers.set(CLIENT_HEADER, (await sha256hex(`${salt}:${ip}`)).slice(0, 32));
  }
  return new Request(request, { headers });
}

/** The opaque client code set by the middleware (never an IP address). */
export const clientId = (request) => request.headers.get(CLIENT_HEADER) || 'anonymous';

/** A stand-in IPv6 address made from the opaque client code (never a real IP), for analytics. */
export function standInAddress(code) {
  const hex = String(code).replace(/[^0-9a-f]/gi, '').padEnd(24, '0').slice(0, 24);
  return `2001:db8:${hex.match(/.{4}/g).join(':')}`;
}
