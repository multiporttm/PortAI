-- This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
-- If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

-- PortAI API keys. Only SHA-256(key) is stored, never the key itself.
CREATE TABLE IF NOT EXISTS api_keys (
  hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_used INTEGER
);
