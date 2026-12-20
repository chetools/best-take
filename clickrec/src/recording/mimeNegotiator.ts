import type { NegotiatedMime, RecordingExtension } from '../types/clickrec';

/**
 * Ordered list of preferred MediaRecorder MIME types.
 * Prefers H.264 MP4 for native QuickTime/ClickCut compatibility, then falls
 * back through VP9/VP8 WebM (the most reliable Chromium MediaRecorder WebM
 * codecs), H.264 WebM, and generic WebM.
 */
export const MIME_CANDIDATES: readonly NegotiatedMime[] = [
  {
    mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'H.264 Baseline / AAC (MP4)',
  },
  {
    mimeType: 'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
    extension: 'mp4',
    codecLabel: 'H.264 Main / AAC (MP4)',
  },
  {
    mimeType: 'video/mp4;codecs=avc1',
    extension: 'mp4',
    codecLabel: 'H.264 (MP4)',
  },
  {
    mimeType: 'video/mp4',
    extension: 'mp4',
    codecLabel: 'MP4',
  },
  {
    mimeType: 'video/webm;codecs=vp9,opus',
    extension: 'webm',
    codecLabel: 'VP9 / Opus (WebM)',
  },
  {
    mimeType: 'video/webm;codecs=vp8,opus',
    extension: 'webm',
    codecLabel: 'VP8 / Opus (WebM)',
  },
  {
    mimeType: 'video/webm;codecs=h264,opus',
    extension: 'webm',
    codecLabel: 'H.264 / Opus (WebM)',
  },
  {
    mimeType: 'video/webm;codecs=h264',
    extension: 'webm',
    codecLabel: 'H.264 (WebM)',
  },
  {
    mimeType: 'video/webm',
    extension: 'webm',
    codecLabel: 'WebM',
  },
] as const;

const FALLBACK_MIME: NegotiatedMime = {
  mimeType: '',
  extension: 'webm',
  codecLabel: 'Browser Default (WebM)',
};

/**
 * Probes `MediaRecorder.isTypeSupported` (or a supplied predicate) in
 * preference order and returns the first supported MIME type paired with its
 * honest container extension and human-readable label.
 *
 * Returns `{ mimeType: '', extension: 'webm', codecLabel: 'Browser Default (WebM)' }`
 * if `MediaRecorder` is unavailable or no candidate is supported.
 */
/**
 * WebM-only negotiation for the combined Best Take app: its takes are
 * recorded to a crash-safe WebM intermediate (Matroska family, playable
 * up to the last complete cluster after a crash) and closed to MP4 on
 * stop — never recorded directly to MP4, whose index is written only
 * at a clean stop. Falls back to the generic WebM default when no
 * WebM candidate is supported.
 */
export function negotiateWebmRecorderMime(
  isTypeSupported?: (mimeType: string) => boolean,
): NegotiatedMime {
  let probe: ((mimeType: string) => boolean) | null = null;
  if (typeof isTypeSupported === 'function') {
    probe = isTypeSupported;
  } else if (
    typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function'
  ) {
    probe = MediaRecorder.isTypeSupported.bind(MediaRecorder);
  }
  if (!probe) return { ...FALLBACK_MIME };
  for (const candidate of MIME_CANDIDATES) {
    if (candidate.extension !== 'webm') continue;
    try {
      if (probe(candidate.mimeType)) return { ...candidate };
    } catch {
      // Continue probing, as in negotiateRecorderMime.
    }
  }
  return { ...FALLBACK_MIME };
}

/**
 * Lightweight video-only WebM candidates for the parallel clean-main stream
 * (prefers VP8 to minimize live dual-encoder CPU load; audio comes from the
 * primary PiP take during export).
 */
export const CLEAN_MAIN_MIME_CANDIDATES: readonly NegotiatedMime[] = [
  {
    mimeType: 'video/webm;codecs=vp8',
    extension: 'webm',
    codecLabel: 'VP8 (WebM)',
  },
  {
    mimeType: 'video/webm;codecs=vp9',
    extension: 'webm',
    codecLabel: 'VP9 (WebM)',
  },
  {
    mimeType: 'video/webm;codecs=h264',
    extension: 'webm',
    codecLabel: 'H.264 (WebM)',
  },
  {
    mimeType: 'video/webm',
    extension: 'webm',
    codecLabel: 'WebM',
  },
] as const;

export function negotiateCleanMainWebmMime(
  isTypeSupported?: (mimeType: string) => boolean,
): NegotiatedMime {
  let probe: ((mimeType: string) => boolean) | null = null;
  if (typeof isTypeSupported === 'function') {
    probe = isTypeSupported;
  } else if (
    typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function'
  ) {
    probe = MediaRecorder.isTypeSupported.bind(MediaRecorder);
  }
  if (!probe) return { ...FALLBACK_MIME };
  for (const candidate of CLEAN_MAIN_MIME_CANDIDATES) {
    try {
      if (probe(candidate.mimeType)) return { ...candidate };
    } catch {
      // Continue probing.
    }
  }
  return { ...FALLBACK_MIME };
}

export function negotiateRecorderMime(
  isTypeSupported?: (mimeType: string) => boolean,
): NegotiatedMime {
  let probe: ((mimeType: string) => boolean) | null = null;

  if (typeof isTypeSupported === 'function') {
    probe = isTypeSupported;
  } else if (
    typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function'
  ) {
    probe = MediaRecorder.isTypeSupported.bind(MediaRecorder);
  }

  if (!probe) {
    return { ...FALLBACK_MIME };
  }

  for (const candidate of MIME_CANDIDATES) {
    try {
      if (probe(candidate.mimeType)) {
        return { ...candidate };
      }
    } catch {
      // Some browsers throw on unrecognized codec strings; continue probing.
    }
  }

  return { ...FALLBACK_MIME };
}

/**
 * Formats a sequential recording filename such as `clip-001.mp4` or
 * `continuous-001.webm`. Non-finite or <= 0 indices clamp to `1`.
 */
export function formatClipFilename(
  clipIndex: number,
  extension: RecordingExtension,
  prefix = 'clip',
): string {
  const safeIndex = Number.isFinite(clipIndex)
    ? Math.max(1, Math.floor(clipIndex))
    : 1;
  const safePrefix = prefix.trim() || 'clip';
  return `${safePrefix}-${String(safeIndex).padStart(3, '0')}.${extension}`;
}
