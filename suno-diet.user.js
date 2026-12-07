// ==UserScript==
// @name         Suno Diet
// @namespace    suno-diet
// @version      0.1.0
// @description  Make suno.com lighter: no artwork, no video, no blur/animations, no third-party trackers or session recorders. Add ?diet=0 to a URL to load the normal site once.
// @match        https://suno.com/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// @sandbox      raw
// ==/UserScript==

(function () {
  'use strict';
  if (new URLSearchParams(location.search).get('diet') === '0') return;

  // ---------------------------------------------------------------------------
  // 1. Third-party trackers / session recorders. These ship ~25 scripts and
  //    some (Clarity, Datadog replay) buffer DOM mutations for the whole
  //    session, which is a big part of why a long-lived tab balloons.
  //    Left alone on purpose: auth.suno.com, Cloudflare Turnstile, Google
  //    sign-in, Statsig (feature flags the app depends on), Prelude (phone login).
  // ---------------------------------------------------------------------------
  const BLOCK_HOSTS = [
    'clarity.ms', 'datadoghq.com', 'analytics.tiktok.com', 'bat.bing.com',
    'connect.facebook.net', 'facebook.com', 'static.ads-twitter.com',
    'analytics.twitter.com', 't.co', 'bzrcdn.openai.com', 'bzr.openai.com',
    'cmp.mineos.ai', 'analytics.ahrefs.com', 'doubleclick.net',
    'googleadservices.com', 'google-analytics.com', 'googletagmanager.com',
    'singular.net', 'cloudflareinsights.com', 'vaultdcr.com',
    'd2hrivdxn8ekm8.cloudfront.net', 'goto.suno.com', 'cdn.jsdelivr.net',
  ];
  // Stripe fingerprinting iframes are only needed on billing pages.
  const onBillingPage = () => /\/(account|billing|subscribe|pricing|checkout)/.test(location.pathname);

  function hostOf(url) {
    try { return new URL(url, location.href); } catch { return null; }
  }
  function isBlockedUrl(url) {
    const u = hostOf(url);
    if (!u) return false;
    const h = u.hostname;
    if (h === 'suno.com' && u.pathname.startsWith('/q7tg/')) return true; // proxied Google Tag Manager / GA
    if (h.endsWith('stripe.com') && !onBillingPage()) return true;
    return BLOCK_HOSTS.some((b) => h === b || h.endsWith('.' + b));
  }

  // Artwork / avatars / animated covers.
  function isBlockedImage(url) {
    const u = hostOf(url);
    if (!u || u.protocol === 'data:' || u.protocol === 'blob:') return false;
    return /(^|\.)suno\.(ai|com)$/.test(u.hostname) || /cloudfront\.net$/.test(u.hostname) || isBlockedUrl(url);
  }

  // ---- network: fetch / XHR / beacon ----------------------------------------
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input && input.url;
    if (url && isBlockedUrl(url)) return Promise.resolve(new Response(null, { status: 204 }));
    return origFetch.apply(this, arguments);
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (isBlockedUrl(url)) arguments[1] = 'data:text/plain,';
    return origOpen.apply(this, arguments);
  };
  if (navigator.sendBeacon) {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => (isBlockedUrl(url) ? true : origBeacon(url, data));
  }

  // ---- element src setters ---------------------------------------------------
  function guardProp(proto, prop, test) {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.set || !d.configurable) return;
    try {
      Object.defineProperty(proto, prop, {
        ...d,
        set(v) { if (test(this, String(v))) return; d.set.call(this, v); },
      });
    } catch {}
  }
  const scriptOrFrame = (_el, v) => isBlockedUrl(v);
  const image = (_el, v) => v.split(',').some((part) => isBlockedImage(part.trim().split(/\s+/)[0]));
  const video = (el, v) => el instanceof HTMLVideoElement || (el.parentElement instanceof HTMLVideoElement && !!v);

  guardProp(HTMLScriptElement.prototype, 'src', scriptOrFrame);
  guardProp(HTMLIFrameElement.prototype, 'src', scriptOrFrame);
  guardProp(HTMLImageElement.prototype, 'src', image);
  guardProp(HTMLImageElement.prototype, 'srcset', image);
  guardProp(HTMLSourceElement.prototype, 'srcset', image);
  guardProp(HTMLSourceElement.prototype, 'src', video);
  guardProp(HTMLMediaElement.prototype, 'src', video); // only <video>; <audio> untouched
  guardProp(HTMLVideoElement.prototype, 'poster', () => true);

  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const n = String(name).toLowerCase();
    const v = String(value);
    if (n === 'src' || n === 'srcset' || n === 'poster') {
      if ((this instanceof HTMLScriptElement || this instanceof HTMLIFrameElement) && n === 'src' && isBlockedUrl(v)) return;
      if ((this instanceof HTMLImageElement || (this instanceof HTMLSourceElement && n === 'srcset')) && image(this, v)) return;
      if (this instanceof HTMLVideoElement || (this instanceof HTMLSourceElement && this.parentElement instanceof HTMLVideoElement)) return;
    }
    return origSetAttr.call(this, name, value);
  };

  // Videos that slip through never play.
  HTMLVideoElement.prototype.play = function () { return Promise.resolve(); };

  // Image() constructor goes through the src setter above, so pixels are covered.

  // ---- parser-inserted nodes (initial HTML) ---------------------------------
  function neuter(node) {
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === 'SCRIPT' && node.src && isBlockedUrl(node.src)) {
      node.type = 'javascript/blocked';
      node.addEventListener('beforescriptexecute', (e) => e.preventDefault(), { once: true });
      node.remove();
    } else if (tag === 'IFRAME' && node.src && isBlockedUrl(node.src)) {
      node.remove();
    } else if (tag === 'IMG') {
      if (node.getAttribute('src') && isBlockedImage(node.src)) node.removeAttribute('src');
      if (node.getAttribute('srcset')) node.removeAttribute('srcset');
    } else if (tag === 'VIDEO') {
      node.removeAttribute('src');
      node.removeAttribute('poster');
      node.removeAttribute('autoplay');
      node.querySelectorAll('source').forEach((s) => s.remove());
      try { node.load(); } catch {}
    } else if (tag === 'LINK' && /preload|prefetch/i.test(node.rel) && (node.as === 'image' || node.as === 'video')) {
      node.remove();
    }
  }
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      neuter(n);
      if (n.nodeType === 1 && n.firstElementChild) n.querySelectorAll('script,iframe,img,video,link').forEach(neuter);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------------------------------------------------------------------------
  // 2. CSS: hide media, drop GPU-heavy effects, let the browser skip
  //    rendering off-screen rows.
  // ---------------------------------------------------------------------------
  const css = `
    img, picture, video, canvas[data-waveform] { visibility: hidden !important; }
    video { display: none !important; }
    [style*="background-image"] { background-image: none !important; }
    *, *::before, *::after {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      filter: none !important;
      animation: none !important;
      transition: none !important;
      scroll-behavior: auto !important;
    }
    .clip-row { content-visibility: auto; contain-intrinsic-size: auto 72px; }
  `;
  const style = document.createElement('style');
  style.id = 'suno-diet';
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);
})();
