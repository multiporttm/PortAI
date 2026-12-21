/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Multiport Consent — a tiny, portable cookie/analytics consent popup.
 *
 * Embed on any site with:
 *
 *   <script src="https://multiportllc.com/consent.js" defer
 *     data-analytics-src="https://analytics.multiportllc.com/script.js"
 *     data-analytics-website-id="THIS-SITE'S-OWN-WEBSITE-ID"></script>
 *
 * data-analytics-website-id is unique PER SITE — look it up in the Umami
 * dashboard for that specific domain and do not reuse another site's id,
 * even though every site shares the same data-analytics-src. Only
 * data-analytics-src and data-analytics-website-id are needed to gate an
 * analytics script. The privacy policy link always points at Multiport's
 * one shared privacy policy (every Multiport site uses this same policy);
 * pass data-privacy-url only in the rare case a site needs a different one.
 *
 * All styling is applied via direct element.style property assignment
 * rather than a <style> tag or style="" attribute, so the popup renders
 * correctly even on host pages with a strict CSP that omits
 * style-src 'unsafe-inline'.
 */
(function () {
  var thisScript = document.currentScript;
  if (!thisScript) return;

  var config = {
    analyticsSrc: thisScript.getAttribute('data-analytics-src'),
    websiteId: thisScript.getAttribute('data-analytics-website-id'),
    privacyUrl: thisScript.getAttribute('data-privacy-url') || 'https://multiportllc.com/privacy.html',
  };

  var STORAGE_KEY = 'mp-consent';
  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function style(el, props) {
    Object.keys(props).forEach(function (key) {
      el.style[key] = props[key];
    });
    return el;
  }

  function readConsent() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeConsent(analytics) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ analytics: analytics, ts: Date.now() }));
    } catch (e) {
      /* storage blocked (private browsing, etc.) — consent just won't persist */
    }
  }

  function loadAnalytics() {
    if (!config.analyticsSrc || !config.websiteId) return;
    if (document.querySelector('script[data-mp-analytics]')) return;
    var s = document.createElement('script');
    s.src = config.analyticsSrc;
    s.defer = true;
    s.setAttribute('data-website-id', config.websiteId);
    s.setAttribute('data-mp-analytics', 'true');
    document.head.appendChild(s);
  }

  function createSwitch(checked, disabled) {
    var wrap = document.createElement('label');
    style(wrap, {
      position: 'relative', display: 'inline-block', width: '40px', height: '22px',
      flexShrink: '0', marginTop: '2px', cursor: disabled ? 'not-allowed' : 'pointer',
    });

    var input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.disabled = !!disabled;
    style(input, {
      position: 'absolute', inset: '0', margin: '0', opacity: '0', width: '100%', height: '100%',
      cursor: disabled ? 'not-allowed' : 'pointer',
    });

    var track = document.createElement('span');
    style(track, {
      position: 'absolute', inset: '0', borderRadius: '999px',
      background: checked ? '#00c896' : 'rgba(255,255,255,0.2)',
      transition: reducedMotion ? 'none' : 'background 0.15s ease', pointerEvents: 'none',
    });

    var thumb = document.createElement('span');
    style(thumb, {
      position: 'absolute', top: '2px', left: checked ? '20px' : '2px',
      width: '18px', height: '18px', borderRadius: '50%', background: '#fff',
      transition: reducedMotion ? 'none' : 'left 0.15s ease', pointerEvents: 'none',
    });

    input.addEventListener('change', function () {
      track.style.background = input.checked ? '#00c896' : 'rgba(255,255,255,0.2)';
      thumb.style.left = input.checked ? '20px' : '2px';
    });

    wrap.appendChild(input);
    wrap.appendChild(track);
    wrap.appendChild(thumb);
    return { wrap: wrap, input: input };
  }

  function row(title, desc, checked, disabled, isFirst) {
    var el = document.createElement('div');
    style(el, {
      display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '14px',
      padding: '14px 0', borderTop: '1px solid rgba(255,255,255,0.1)',
    });

    var text = document.createElement('div');
    var strong = document.createElement('strong');
    strong.textContent = title;
    style(strong, { display: 'block', fontSize: '14px', fontWeight: '600', color: '#fff' });
    var span = document.createElement('span');
    span.textContent = desc;
    style(span, { display: 'block', fontSize: '12.5px', color: 'rgba(255,255,255,0.55)', marginTop: '2px' });
    text.appendChild(strong);
    text.appendChild(span);

    var sw = createSwitch(checked, disabled);

    el.appendChild(text);
    el.appendChild(sw.wrap);
    return { el: el, input: sw.input };
  }

  function button(label, primary) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    style(btn, {
      flex: '1', border: 'none', borderRadius: '10px', padding: '12px 16px',
      fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: 'inherit',
      color: '#fff',
      background: primary ? 'linear-gradient(135deg,#0071e3,#00c896)' : 'rgba(255,255,255,0.12)',
      transition: reducedMotion ? 'none' : 'opacity 0.15s ease',
    });
    btn.addEventListener('mouseenter', function () {
      btn.style.opacity = '0.85';
    });
    btn.addEventListener('mouseleave', function () {
      btn.style.opacity = '1';
    });
    return btn;
  }

  function brandFooter(compact) {
    var footer = document.createElement('div');
    style(footer, {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
      flexWrap: 'wrap',
    });
    if (!compact) {
      style(footer, { marginTop: '18px', paddingTop: '16px', borderTop: '1px solid rgba(255,255,255,0.1)' });
    }

    var brand = document.createElement('a');
    brand.href = 'https://multiportllc.com';
    brand.target = '_blank';
    brand.rel = 'noopener noreferrer';
    style(brand, {
      display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px',
      color: 'rgba(255,255,255,0.5)', textDecoration: 'none',
    });
    var brandLogo = document.createElement('img');
    brandLogo.src = '/multiport-icon.svg'; /* PortAI copy: served locally so visitors never contact multiportllc.com */
    brandLogo.alt = '';
    style(brandLogo, { width: '14px', height: '14px', display: 'block' });
    var brandText = document.createElement('span');
    brandText.textContent = 'Powered by Multiport';
    brand.appendChild(brandLogo);
    brand.appendChild(brandText);
    brand.addEventListener('mouseenter', function () { brand.style.color = 'rgba(255,255,255,0.85)'; });
    brand.addEventListener('mouseleave', function () { brand.style.color = 'rgba(255,255,255,0.5)'; });

    var privacyLink = document.createElement('a');
    privacyLink.href = config.privacyUrl;
    privacyLink.target = '_blank';
    privacyLink.rel = 'noopener noreferrer';
    privacyLink.textContent = 'Privacy policy';
    style(privacyLink, { fontSize: '11.5px', color: 'rgba(255,255,255,0.5)', textDecoration: 'underline' });
    privacyLink.addEventListener('mouseenter', function () { privacyLink.style.color = 'rgba(255,255,255,0.85)'; });
    privacyLink.addEventListener('mouseleave', function () { privacyLink.style.color = 'rgba(255,255,255,0.5)'; });

    footer.appendChild(brand);
    footer.appendChild(privacyLink);
    return footer;
  }

  function removeExisting() {
    var bar = document.getElementById('mp-consent-bar');
    if (bar) bar.remove();
    var modal = document.querySelector('[role="dialog"][aria-label="Manage cookie and analytics preferences"]');
    if (modal) modal.remove();
  }

  /* Step 2: the detailed manage panel, with the actual toggles. Opened from the
     bar's "Manage cookies" button, or directly via the footer's Cookie preferences
     link / window.MultiportConsent.open(). */
  function buildManageModal() {
    removeExisting();
    var saved = readConsent();
    var analyticsDefault = saved ? saved.analytics : true;

    var overlay = document.createElement('div');
    style(overlay, {
      position: 'fixed', inset: '0', background: 'rgba(15,23,42,0.6)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px',
      zIndex: '2147483000',
      fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif',
      opacity: reducedMotion ? '1' : '0',
      transition: reducedMotion ? 'none' : 'opacity 0.2s ease',
    });
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Manage cookie and analytics preferences');

    var modal = document.createElement('div');
    style(modal, {
      position: 'relative', background: '#0f172a', color: '#fff', borderRadius: '20px',
      padding: '30px 28px', maxWidth: '420px', width: '100%',
      boxShadow: '0 30px 80px rgba(0,0,0,0.45)', boxSizing: 'border-box',
      transform: reducedMotion ? 'none' : 'scale(0.96)',
      transition: reducedMotion ? 'none' : 'transform 0.2s ease',
    });

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '\u00D7';
    style(closeBtn, {
      position: 'absolute', top: '16px', right: '16px', border: 'none', background: 'none',
      color: 'rgba(255,255,255,0.5)', fontSize: '20px', lineHeight: '1', cursor: 'pointer', padding: '4px',
    });

    var heading = document.createElement('h2');
    heading.textContent = 'Manage cookies';
    style(heading, { margin: '0 24px 8px 0', fontSize: '17px', fontWeight: '700', letterSpacing: '-0.01em' });

    var desc = document.createElement('p');
    desc.textContent = 'We keep this simple: one cookie-free analytics toggle, nothing hidden.';
    style(desc, { margin: '0 0 4px', fontSize: '13px', lineHeight: '1.5', color: 'rgba(255,255,255,0.7)' });

    var necessaryRow = row('Necessary', 'Required for the site to work. This site sets none right now.', true, true);
    var analyticsRow = row('Analytics', 'Cookie-free, anonymous page-view counts. On by default — turn off below if you\u2019d rather opt out.', analyticsDefault, false);

    var actions = document.createElement('div');
    style(actions, { display: 'flex', gap: '10px', marginTop: '20px' });
    var necessaryBtn = button('Necessary only', false);
    var saveBtn = button('Save preferences', true);
    actions.appendChild(necessaryBtn);
    actions.appendChild(saveBtn);

    modal.appendChild(closeBtn);
    modal.appendChild(heading);
    modal.appendChild(desc);
    modal.appendChild(necessaryRow.el);
    modal.appendChild(analyticsRow.el);
    modal.appendChild(actions);
    modal.appendChild(brandFooter(false));
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    if (!reducedMotion) {
      requestAnimationFrame(function () {
        overlay.style.opacity = '1';
        modal.style.transform = 'scale(1)';
      });
    }

    function close(analytics) {
      writeConsent(analytics);
      if (analytics) loadAnalytics();
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
    }

    function onKeydown(event) {
      if (event.key === 'Escape') close(analyticsRow.input.checked);
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close(analyticsRow.input.checked);
    });
    closeBtn.addEventListener('click', function () { close(analyticsRow.input.checked); });
    document.addEventListener('keydown', onKeydown);
    necessaryBtn.addEventListener('click', function () { close(false); });
    saveBtn.addEventListener('click', function () { close(analyticsRow.input.checked); });

    saveBtn.focus();

    return overlay;
  }

  /* Step 1: the slim bar most visitors see first — "most websites" style, docked
     to the bottom of the page and not blocking the rest of it. */
  function buildBar() {
    removeExisting();

    var bar = document.createElement('div');
    bar.id = 'mp-consent-bar';
    style(bar, {
      position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483000',
      background: '#0f172a', color: '#fff', padding: '18px 24px',
      boxShadow: '0 -8px 30px rgba(0,0,0,0.25)', boxSizing: 'border-box',
      fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif',
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '16px',
      transform: reducedMotion ? 'none' : 'translateY(100%)',
      transition: reducedMotion ? 'none' : 'transform 0.25s ease',
    });
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Cookie notice');

    var textWrap = document.createElement('div');
    style(textWrap, { flex: '1 1 320px', minWidth: '0' });
    var text = document.createElement('p');
    text.textContent = 'We use cookie-free analytics to understand site usage, on by default.';
    style(text, { margin: '0 0 6px', fontSize: '13.5px', lineHeight: '1.5', color: 'rgba(255,255,255,0.85)' });
    textWrap.appendChild(text);
    textWrap.appendChild(brandFooter(true));

    var actions = document.createElement('div');
    style(actions, { display: 'flex', gap: '10px', flexShrink: '0' });
    var manageBtn = button('Manage cookies', false);
    manageBtn.style.flex = '0 0 auto';
    var acceptBtn = button('Accept all', true);
    acceptBtn.style.flex = '0 0 auto';
    actions.appendChild(manageBtn);
    actions.appendChild(acceptBtn);

    bar.appendChild(textWrap);
    bar.appendChild(actions);
    document.body.appendChild(bar);

    if (!reducedMotion) {
      requestAnimationFrame(function () {
        bar.style.transform = 'translateY(0)';
      });
    }

    function dismiss(analytics) {
      writeConsent(analytics);
      if (analytics) loadAnalytics();
      bar.remove();
    }

    manageBtn.addEventListener('click', function () {
      bar.remove();
      buildManageModal();
    });
    acceptBtn.addEventListener('click', function () { dismiss(true); });

    return bar;
  }

  function open() {
    return buildManageModal();
  }

  window.MultiportConsent = {
    open: open,
    getConsent: readConsent,
  };

  document.querySelectorAll('[data-mp-open-consent]').forEach(function (el) {
    el.addEventListener('click', function (event) {
      event.preventDefault();
      open();
    });
  });

  var consent = readConsent();
  if (consent) {
    if (consent.analytics) loadAnalytics();
  } else {
    loadAnalytics(); /* analytics is on by default until someone opts out */
    buildBar();
  }
})();
