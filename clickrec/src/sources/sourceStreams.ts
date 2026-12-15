/**
 * Per-source cache for secondary camera streams.
 *
 * Toggling the shown secondary source must never tear down the other
 * source: each kind (`phone`, `local`, `vdo`, `iriun`) keeps its own live
 * stream in this cache, and toggling a kind back on re-attaches its cached
 * stream to the sub-video element immediately. Streams are only removed
 * when their own source ends or is explicitly disconnected.
 */

export type CachedSourceKind = 'phone' | 'local' | 'vdo' | 'iriun';

export class SourceStreamCache {
  private readonly streams = new Map<CachedSourceKind, MediaStream>();

  /** Stores (or, with null, clears) the live stream for one source kind. */
  set(kind: CachedSourceKind, stream: MediaStream | null): void {
    if (stream) {
      this.streams.set(kind, stream);
    } else {
      this.streams.delete(kind);
    }
  }

  /** The cached live stream for a kind, or null when none is connected. */
  get(kind: CachedSourceKind): MediaStream | null {
    return this.streams.get(kind) ?? null;
  }

  has(kind: CachedSourceKind): boolean {
    return this.streams.has(kind);
  }

  /** The stream that should feed the sub-video element for a selection. */
  streamForSelection(kind: CachedSourceKind | 'none'): MediaStream | null {
    if (kind === 'none') return null;
    return this.get(kind);
  }

  /** Drops every cached stream reference (streams themselves are not stopped). */
  clear(): void {
    this.streams.clear();
  }
}
