// Loading the YouTube IFrame API, with a timeout and a retry
// (2.9.2). The loader is created over an environment object so
// its timing and failure behaviour can be exercised in Node
// tests; the page uses the browser environment by default.
//
// Why the timeout and the retry: before 2.9.2 the load had
// neither. If the iframe_api script loaded but never announced
// itself — a filter or an extension can rewrite or swallow it —
// the promise hung forever, and the preview area kept its idle
// line indefinitely, indistinguishable from a player about to
// appear. If the script errored, the rejected promise was
// cached and every later attempt in the session failed with
// it. Now a load that has not announced itself within
// YT_API_TIMEOUT_MS fails, the cached promise is dropped, and
// the next attempt starts the load from scratch.

export const YT_API_URL = 'https://www.youtube.com/iframe_api';
export const YT_API_TIMEOUT_MS = 10_000;
export const YT_API_LOAD_ERROR = 'the YouTube player could not be loaded';

// The preview area's failure lines (2.9.2), in the page's plain
// style. Each points at the link in the table, which opens the
// same video on YouTube itself.
export const PREVIEW_LOAD_MESSAGE =
  'The video player could not be loaded. The link in the table opens the video on YouTube.';
export const PREVIEW_EMBED_MESSAGE =
  'This video cannot be played here. The link in the table opens it on YouTube.';
export const PREVIEW_UNAVAILABLE_MESSAGE =
  'This video is not available here. The link in the table opens it on YouTube.';

// The IFrame API reports player errors by number: 101 and 150
// are the one refusal — the video may not be played in an
// embedded player; 100 is a video that cannot be found or is
// private. Anything else is treated as a load failure.
export function previewErrorMessage(code) {
  if (code === 101 || code === 150) return PREVIEW_EMBED_MESSAGE;
  if (code === 100) return PREVIEW_UNAVAILABLE_MESSAGE;
  return PREVIEW_LOAD_MESSAGE;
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
