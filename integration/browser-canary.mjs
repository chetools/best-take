#!/usr/bin/env node
// Real-browser seam canary for Best Take (2.9.9).
// Verifies in Chromium (Playwright) what Node unit tests cannot observe:
//   1. Cross-origin isolation (window.crossOriginIsolated + SharedArrayBuffer)
//   2. Combined bundle parity (/record/ returns 200 OK + COOP/COEP headers)
//   3. Zero CSP violations (securitypolicyviolation) and zero COEP/CORP blocks
//   4. Live YouTube preview <iframe credentialless> mounts without COEP block
//   5. Optional live Worker CORS OPTIONS + POST /youtube-check from page origin
//
// Usage:
//   node integration/browser-canary.mjs \
//     --url https://best-take.pages.dev \
//     --video iHba1F4S7dQ \
//     [--worker https://hw-grading.<account>.workers.dev]

import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://best-take.pages.dev' },
    video: { type: 'string', default: 'iHba1F4S7dQ' },
    worker: { type: 'string', default: '' },
    timeoutMs: { type: 'string', default: '15000' },
  },
});

const baseUrl = values.url.replace(/\/+$/, '');
const videoId = values.video;
const workerUrl = values.worker.replace(/\/+$/, '');
const timeoutMs = Number(values.timeoutMs) || 15000;

async function main() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: 'playwright not installed: ' + err.message }));
    process.exit(2);
  }

  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-sandbox'],
  });

  const checks = [];
  const cspViolations = [];
  const consoleErrors = [];
  const failedRequests = [];

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(() => {
      window.__btCspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__btCspViolations.push({
          violatedDirective: e.violatedDirective,
          blockedURI: e.blockedURI,
          sourceFile: e.sourceFile,
        });
      });
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('requestfailed', (req) => {
      const failure = req.failure()?.errorText || 'unknown';
      if (/BLOCKED_BY_RESPONSE|COEP|CORP/i.test(failure)) {
        failedRequests.push({ url: req.url(), failure });
      }
    });

    const resp = await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    const headers = resp ? resp.headers() : {};
    const coop = headers['cross-origin-opener-policy'] || '';
    const coep = headers['cross-origin-embedder-policy'] || '';
    checks.push({
      name: 'http_coop_coep',
      ok: resp?.status() === 200 && coop === 'same-origin' && coep === 'credentialless',
      detail: { status: resp?.status(), coop, coep },
    });

    const iso = await page.evaluate(() => ({
      crossOriginIsolated: window.crossOriginIsolated,
      hasSAB: typeof SharedArrayBuffer === 'function',
      iframeCredentialless: 'credentialless' in HTMLIFrameElement.prototype,
    }));
    checks.push({
      name: 'runtime_isolation',
      ok: iso.crossOriginIsolated === true && iso.hasSAB === true,
      detail: iso,
    });

    // Check /record/ combined bundle parity
    const recResp = await context.request.get(baseUrl + '/record/');
    const recHeaders = recResp.headers();
    checks.push({
      name: 'record_bundle_parity',
      ok: recResp.status() === 200 && recHeaders['cross-origin-embedder-policy'] === 'credentialless',
      detail: { status: recResp.status(), coep: recHeaders['cross-origin-embedder-policy'] || '' },
    });

    // Exercise YouTube credentialless iframe embed directly inside the COEP-isolated page
    const ytCheck = await page.evaluate(async (vid) => {
      const { createYouTubeEmbedIframe } = await import('./js/ytapi.js');
      const slot = document.getElementById('ytPreviewSlot');
      const iframe = createYouTubeEmbedIframe(vid, {
        play: false,
        origin: window.location.origin,
        credentialless: true,
      });
      const existing = slot.querySelector('#ytPreviewPlayer');
      if (existing) existing.replaceWith(iframe);
      else slot.prepend(iframe);

      const loaded = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, reason: 'iframe_load_timeout' }), 10000);
        iframe.addEventListener('load', () => { clearTimeout(timer); resolve({ ok: true }); }, { once: true });
        iframe.addEventListener('error', () => { clearTimeout(timer); resolve({ ok: false, reason: 'iframe_error' }); }, { once: true });
      });
      return {
        loaded,
        credentiallessProp: iframe.credentialless,
        credentiallessAttr: iframe.hasAttribute('credentialless'),
        src: iframe.src,
      };
    }, videoId);
    checks.push({
      name: 'youtube_credentialless_iframe',
      ok: ytCheck.loaded.ok === true && ytCheck.credentiallessProp === true && ytCheck.credentiallessAttr === true,
      detail: ytCheck,
    });

    // Optional live Worker CORS + /youtube-check check
    if (workerUrl) {
      const workerRes = await page.evaluate(async ({ wUrl, vid }) => {
        const r = await fetch(wUrl + '/youtube-check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=' + vid }),
        });
        const data = await r.json().catch(() => null);
        return { status: r.status, ok: r.ok, data };
      }, { wUrl: workerUrl, vid: videoId });
      checks.push({
        name: 'worker_cors_youtube_check',
        ok: workerRes.ok === true && workerRes.data?.status === 'ok',
        detail: workerRes,
      });
    }

    const pageCsp = await page.evaluate(() => window.__btCspViolations || []);
    cspViolations.push(...pageCsp);
    checks.push({
      name: 'zero_policy_violations',
      ok: cspViolations.length === 0 && failedRequests.length === 0,
      detail: { cspViolations, failedRequests, consoleErrors: consoleErrors.slice(0, 5) },
    });
  } finally {
    await browser.close();
  }

  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ ok, baseUrl, videoId, checks }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
