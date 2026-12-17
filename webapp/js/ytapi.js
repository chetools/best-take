// Loading the YouTube IFrame API, COEP-safe credentialless iframe
// creation, ready watchdog, and error-message mapping (2.9.2 / 2.9.8).
// Helpers accept optional environment objects so their timing,
// capability detection, and failure behaviour can be exercised in
// Node tests; the page uses the browser environment by default.
//
// Why credentialless iframes (2.9.8): best-take.pages.dev serves
// Cross-Origin-Opener-Policy: same-origin and
// Cross-Origin-Embedder-Policy: credentialless so multi-threaded
// Parakeet WASM can use SharedArrayBuffer. Under COEP, cross-origin
// <iframe> documents still require an enforced COEP header from the
// framed server (YouTube /embed/* sends only report-only COEP)
// unless the <iframe> element itself carries the credentialless
// attribute before src is set. Pre-creating <iframe credentialless>
// with enablejsapi=1 and attaching YT.Player keeps SharedArrayBuffer
// intact on Chromium while falling back cleanly on browsers that
// enforce COEP without supporting <iframe credentialless> (Firefox).

export const YT_API_URL = 'https://www.youtube.com/iframe_api';
export const YT_API_TIMEOUT_MS = 10_000;
export const YT_PLAYER_READY_TIMEOUT_MS = 10_000;
export const YT_API_LOAD_ERROR = 'the YouTube player could not be loaded';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// The preview area's failure lines (2.9.2 / 2.9.8), in the page's
// plain style. Each points at the link in the table, which opens the
// same video on YouTube itself.
export const PREVIEW_LOAD_MESSAGE =
  'The video player could not be loaded. The link in the table opens the video on YouTube.';
export const PREVIEW_EMBED_MESSAGE =
  'This video cannot be played here. The link in the table opens it on YouTube.';
export const PREVIEW_UNAVAILABLE_MESSAGE =
  'This video is not available here. The link in the table opens it on YouTube.';
export const PREVIEW_BROWSER_UNSUPPORTED_MESSAGE =
  'Inline video preview is not supported in this browser. The link in the table opens the video on YouTube.';

// The IFrame API reports player errors by number: 101 and 150
// are the one refusal — the video may not be played in an
// embedded player; 100 is a video that cannot be found or is
// private. Anything else is treated as a load failure.
export function previewErrorMessage(code) {
  if (code === 101 || code === 150) return PREVIEW_EMBED_MESSAGE;
  if (code === 100) return PREVIEW_UNAVAILABLE_MESSAGE;
  return PREVIEW_LOAD_MESSAGE;
}

// Classify whether the current browser can embed a YouTube iframe
// under the page's cross-origin isolation policy:
//   - Non-isolated (e.g. Safari, which ignores COEP: credentialless):
//     supported without credentialless.
//   - Cross-origin isolated + <iframe credentialless> (Chromium 110+):
//     supported, and MUST set credentialless before src.
//   - Cross-origin isolated without <iframe credentialless> (Firefox):
//     not supported; caller should show PREVIEW_BROWSER_UNSUPPORTED_MESSAGE
//     instead of mounting a COEP-blocked sad-page iframe.
export function canEmbedYouTubeIframe(env) {
  const crossOriginIsolated = env && 'crossOriginIsolated' in env
    ? Boolean(env.crossOriginIsolated)
    : Boolean(typeof window !== 'undefined' && window.crossOriginIsolated);
  const iframeCredentiallessSupported = env && 'iframeCredentiallessSupported' in env
    ? Boolean(env.iframeCredentiallessSupported)
    : Boolean(typeof HTMLIFrameElement !== 'undefined'
        && 'credentialless' in HTMLIFrameElement.prototype);
  if (!crossOriginIsolated) {
    return { supported: true, credentialless: false };
  }
  if (iframeCredentiallessSupported) {
    return { supported: true, credentialless: true };
  }
  return { supported: false, credentialless: false };
}

export function isValidYouTubeVideoId(videoId) {
  return typeof videoId === 'string' && VIDEO_ID_RE.test(videoId);
}

// Build a strict YouTube embed URL suitable for attaching YT.Player
// to a pre-created <iframe> (enablejsapi=1). Rejects malformed IDs
// fail-closed so untrusted strings never reach iframe.src.
// Build a static YouTube thumbnail URL (Tier 2 fallback when
// an iframe cannot run, e.g. Firefox under COEP or embed refusal).
// Static <img> loads cleanly under COEP: credentialless.
export function buildYouTubeThumbnailUrl(videoId) {
  if (!isValidYouTubeVideoId(videoId)) {
    throw new Error('invalid YouTube video ID');
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function buildYouTubeEmbedUrl(videoId, { play = false, origin = '' } = {}) {
  if (!isValidYouTubeVideoId(videoId)) {
    throw new Error('invalid YouTube video ID');
  }
  const params = new URLSearchParams({
    enablejsapi: '1',
    autoplay: play ? '1' : '0',
    mute: '1',
    playsinline: '1',
  });
  if (typeof origin === 'string' && /^https?:\/\//.test(origin)) {
    params.set('origin', origin);
  }
  return `https://www.youtube.com/embed/${videoId}?${params.toString()}`;
}

// Pre-create the preview <iframe>. When credentialless is true, both
// the DOM property and HTML attribute are set strictly BEFORE src so
// Chromium initiates the very first navigation as credentialless.
export function createYouTubeEmbedIframe(videoId, {
  id = 'ytPreviewPlayer',
  width = '400',
  height = '225',
  play = false,
  origin = '',
  credentialless = false,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  const url = buildYouTubeEmbedUrl(videoId, { play, origin });
  const iframe = doc.createElement('iframe');
  iframe.id = id;
  iframe.width = String(width);
  iframe.height = String(height);
  iframe.title = 'YouTube video preview';
  iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  if (credentialless) {
    iframe.credentialless = true;
    iframe.setAttribute('credentialless', '');
  }
  iframe.src = url;
  return iframe;
}

// Watchdog for YT.Player onReady: if an iframe is silently blocked
// at the network/COEP layer (neither onReady nor onError ever fires),
// the watchdog triggers onTimeout after YT_PLAYER_READY_TIMEOUT_MS so
// the page never stalls on a blank or broken frame.
export function createReadyWatchdog(env, timeoutMs = YT_PLAYER_READY_TIMEOUT_MS) {
  const e = env || {
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  };
  let timer = null;
  function cancel() {
    if (timer !== null) {
      e.clearTimeout(timer);
      timer = null;
    }
  }
  function start(onTimeout) {
    cancel();
    timer = e.setTimeout(() => {
      timer = null;
      onTimeout();
    }, timeoutMs);
  }
  return { start, cancel };
}

function browserEnv() {
  return {
    yt: () => window.YT,
    onReady: (fn) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (prev) prev();
        fn();
      };
    },
    addScript: (src, onerror) => {
      const tag = document.createElement('script');
      tag.src = src;
      tag.onerror = onerror;
      document.head.append(tag);
    },
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id),
  };
}

// env: { yt(), onReady(fn), addScript(src, onerror),
//        setTimeout(fn, ms), clearTimeout(id) }.
// Concurrent loads share one in-flight promise; a failed load
// is forgotten, so the next call appends the script again.
export function createYouTubeApiLoader(env) {
  const e = env || browserEnv();
  let pending = null;
  return function loadYouTubeApi() {
    const yt = e.yt();
    if (yt && yt.Player) return Promise.resolve(yt);
    if (pending) return pending;
    pending = new Promise((resolve, reject) => {
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        e.clearTimeout(timer);
        pending = null;   // the next attempt loads from scratch
        reject(new Error(YT_API_LOAD_ERROR));
      };
      const timer = e.setTimeout(fail, YT_API_TIMEOUT_MS);
      e.onReady(() => {
        if (settled) return;
        settled = true;
        e.clearTimeout(timer);
        resolve(e.yt());
      });
      e.addScript(YT_API_URL, fail);
    });
    return pending;
  };
}
