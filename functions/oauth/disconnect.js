/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// OAuth for the PortAI MCP server (see lib/portai-mcp.mjs).
import { disconnectAll } from '../../lib/portai-mcp.mjs';

export const onRequestOptions = () => new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
export const onRequestPost = ({ request, env }) => disconnectAll(request, env);
