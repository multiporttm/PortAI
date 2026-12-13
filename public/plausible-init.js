/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Privacy-friendly analytics by Plausible (no cookies, no personal data), sent through
// PortAI's own server (/p/e), so visitors never contact plausible.io. Page views only.
window.plausible = window.plausible || function () { (window.plausible.q = window.plausible.q || []).push(arguments); };
window.plausible.init = window.plausible.init || function (i) { window.plausible.o = i || {}; };
window.plausible.init({ endpoint: '/p/e' });
