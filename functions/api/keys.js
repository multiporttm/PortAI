/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI API keys: POST /api/keys creates one, DELETE /api/keys revokes it.
import { handleKeys } from '../../lib/portai-api.mjs';

export const onRequest = ({ request, env }) => handleKeys(request, env);
