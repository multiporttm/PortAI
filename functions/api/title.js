/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Cloudflare Pages Function: POST /api/title (summarized titles for older chats)
import { handleTitle } from '../../lib/portai-core.mjs';

export const onRequestPost = ({ request, env }) => handleTitle(request, env);
