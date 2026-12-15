/**
 * Manages the Screen Wake Lock API (`navigator.wakeLock`) with graceful no-op
 * behavior when unsupported and automatic re-acquisition on `visibilitychange`.
 */
export class WakeLockManager {
  private sentinel: WakeLockSentinel | null = null;
  private desiredActive = false;
  private listenerAttached = false;
  private pendingRequest: Promise<boolean> | null = null;
  private pendingRequestId = 0;
  private requestSeq = 0;
  private generation = 0;

  private readonly onVisibilityChange = (): void => {
    if (
      this.desiredActive &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      (!this.sentinel || this.sentinel.released)
    ) {
      void this.requestSentinel();
    }
  };

  isSupported(): boolean {
    return (
      typeof navigator !== 'undefined' &&
      typeof navigator.wakeLock?.request === 'function'
    );
  }

  isActive(): boolean {
    return Boolean(this.sentinel && !this.sentinel.released);
  }

  private attachVisibilityListener(): void {
    if (
      !this.listenerAttached &&
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function'
    ) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.listenerAttached = true;
    }
  }

  private detachVisibilityListener(): void {
    if (
      this.listenerAttached &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.listenerAttached = false;
    }
  }

  private requestSentinel(): Promise<boolean> {
    if (!this.isSupported()) {
      return Promise.resolve(false);
    }
    if (this.sentinel && !this.sentinel.released) {
      return Promise.resolve(true);
    }
    if (this.pendingRequest) {
      return this.pendingRequest;
    }

    const requestGen = this.generation;
    const requestId = ++this.requestSeq;
    this.pendingRequestId = requestId;
    let settled = false;

    const requestPromise = (async (): Promise<boolean> => {
      try {
        const currentSentinel = await navigator.wakeLock.request('screen');

        if (!this.desiredActive || requestGen !== this.generation) {
          try {
            await currentSentinel.release();
          } catch {
            // Ignore release failures if already released by the browser.
          }
          return false;
        }

        if (currentSentinel.released) {
          return false;
        }

        const previous = this.sentinel;
        this.sentinel = currentSentinel;

        if (previous && previous !== currentSentinel && !previous.released) {
          try {
            await previous.release();
          } catch {
            // Ignore release failures for replaced sentinel.
          }
        }

        if (typeof currentSentinel.addEventListener === 'function') {
          currentSentinel.addEventListener('release', () => {
            if (this.sentinel === currentSentinel) {
              this.sentinel = null;
            }
          });
        }

        return true;
      } catch {
        return false;
      } finally {
        settled = true;
        if (this.pendingRequestId === requestId) {
          this.pendingRequest = null;
        }
      }
    })();

    if (!settled && this.pendingRequestId === requestId) {
      this.pendingRequest = requestPromise;
    }
    return requestPromise;
  }

  async acquire(): Promise<boolean> {
    if (!this.isSupported()) {
      this.desiredActive = false;
      return false;
    }
    this.desiredActive = true;
    this.attachVisibilityListener();
    return this.requestSentinel();
  }

  async release(): Promise<void> {
    this.generation += 1;
    this.desiredActive = false;
    this.pendingRequest = null;
    this.pendingRequestId = 0;
    this.detachVisibilityListener();

    const current = this.sentinel;
    this.sentinel = null;

    if (current && !current.released) {
      try {
        await current.release();
      } catch {
        // Ignore errors when releasing an already-released sentinel.
      }
    }
  }
}
