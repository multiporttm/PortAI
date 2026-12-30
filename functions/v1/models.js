/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI API: GET /v1/models
import { handleModels, CORS } from '../../lib/portai-api.mjs';

export const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });
export const onRequestGet = ({ env }) => handleModels(env);
