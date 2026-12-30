/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// PortAI MCP server: lets Claude search your synced PortAI chats (see lib/portai-mcp.mjs).
import { handleMcp } from '../lib/portai-mcp.mjs';

export const onRequest = ({ request, env }) => handleMcp(request, env);
