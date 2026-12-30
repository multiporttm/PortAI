/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI API (OpenAI-compatible): POST /v1/chat/completions
import { handleCompletions, CORS } from '../../../lib/portai-api.mjs';

export const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

export async function onRequestPost({ request, env, waitUntil }) {
  const result = await handleCompletions(request, env);
  if (result instanceof Response) return result;
  waitUntil(result.done);
  return result.response;
}
