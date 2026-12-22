// Configuration link handling. Pure functions.
//
// The teacher's link carries the webapp configuration as query parameters:
//   w      grading Worker base address
//   pkg    prompt package identifier and version ("<name> v<version>")
//   ph     prompt package CONTENT SHA-256: the page passes it to the
//          Worker as pkg_content_sha256 on job creation, and the
//          Worker grades only when it matches the stored package
//   course course label shown to the student
//   asg    assignment label shown to the student
// setup=1 opens the teacher setup mode. Students type no addresses.
//
// v2 difference from v1: the prompt package is never published and
// the page never fetches it, so v1's pkgurl parameter is gone; ph
// takes its place as the link's binding to the exact package text.
// Since webapp 2.9.9 the page does fetch ONE part of the package
// from the Worker — the Homework description section only, through
// POST /package/homework (Worker 2.12.0) — so the student can check
// at the top of the page that this is the homework they recorded.
// The lecture portions and the grading basis are never returned.

// The one webapp version string (2.9.11). js/package.js derives
// its package version from this constant; model and glossary
// version strings live in package.js and are unchanged (they are
// cache keys).
export const VERSION = '2.9.11';

// Google Chrome only (2.9.10, wired into js/main.js in 2.9.11
// with a copy-link gate screen and the UC theme), the same gate
// as the ClickRec /
// ClickCut recording and editing app: a non-Chrome browser stops
// at a first screen stating that the app works only in Google
// Chrome, before any model load, fetch or transcription. The
// detection is the recording app's own rule, applied to the
// browser's user-agent string (the string the browser sends
// identifying itself): a Chrome token is required, and the
// Chromium-based browsers that also carry one — Edge, Opera,
// Samsung Internet and Yandex Browser — are excluded by their
// own tokens. Chrome on iOS carries a CriOS token, not a Chrome
// token, so it is excluded as well. *(Pure.)*
export function isGoogleChrome(userAgent) {
  const ua = String(userAgent || '');
  return /Chrome\//.test(ua) && !/Edg\/|OPR\/|SamsungBrowser|YaBrowser/.test(ua);
}

export function parseConfig(search) {
  const q = new URLSearchParams(search || '');
  const get = (k) => {
    const v = q.get(k);
    return v && v.trim() ? v.trim() : null;
  };
  return {
    worker: normaliseWorkerBase(get('w')),
    pkg: get('pkg'),
    ph: get('ph'),
    course: get('course'),
    asg: get('asg'),
    setup: q.get('setup') === '1',
  };
}

export function normaliseWorkerBase(w) {
  if (!w) return null;
  // 2.6.12: the Worker address comes from the teacher's link, and
  // the page sends retrieval codes and transcripts to it. Accept
  // only a plain https address: no http (codes would travel in
  // clear), no embedded credentials, and no query string or
  // fragment (which would be smuggled into every API path). An
  // address that fails is treated as no address.
  let u;
  try {
    u = new URL(String(w).trim());
  } catch {
    return null;
  }
  // http is accepted for a loopback address only (local testing of
  // a Worker on the same machine); codes never travel in clear
  // over a network.
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

export function buildConfigLink(baseUrl, cfg) {
  const u = new URL(baseUrl);
  u.search = '';
  u.hash = '';
  if (cfg.worker) u.searchParams.set('w', cfg.worker);
  if (cfg.pkg) u.searchParams.set('pkg', cfg.pkg);
  if (cfg.ph) u.searchParams.set('ph', cfg.ph);
  if (cfg.course) u.searchParams.set('course', cfg.course);
  if (cfg.asg) u.searchParams.set('asg', cfg.asg);
  return u.href;
}

// BT-3 capability detection, applied in addition to the Chrome
// gate since 2.9.11 (it replaced the gate in the BT-3 interval).
// The app needs these platform features, in any modern browser; a
// missing feature is reported by name so the student gets a reason,
// not a browser brand requirement. (Pure: the environment is passed in.)
export function detectCapabilities(env) {
  const e = env || {};
  const g = e.globalThis || globalThis;
  const caps = {
    webAssembly: typeof (g.WebAssembly) === 'object' || typeof e.WebAssembly === 'object',
    worker: typeof g.Worker === 'function',
    fetch: typeof g.fetch === 'function',
    abortController: typeof g.AbortController === 'function',
    localStorage: (() => { try { const s = g.localStorage; const k='__bt3_probe__'; s.setItem(k,'1'); s.removeItem(k); return true; } catch { return false; } })(),
    cryptoRandom: !!(g.crypto && typeof g.crypto.getRandomValues === 'function'),
  };
  const missing = Object.keys(caps).filter((k) => !caps[k]);
  return { ok: missing.length === 0, caps, missing };
}
export function hasRequiredCapabilities(env) { return detectCapabilities(env).ok; }
