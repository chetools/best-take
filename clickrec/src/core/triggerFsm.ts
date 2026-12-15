import type {
  TriggerFsmConfig,
  TriggerFsmState,
  TriggerMode,
  TriggerResult,
} from '../types/clickrec';

export const DEFAULT_SINGLE_COOLDOWN_MS = 1750;
export const DEFAULT_DOUBLE_CLICK_WINDOW_MS = 900;

function clampCooldownMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_SINGLE_COOLDOWN_MS;
  return Math.max(0, ms);
}

function clampDoubleClickWindowMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) {
    return DEFAULT_DOUBLE_CLICK_WINDOW_MS;
  }
  return Math.max(1, ms);
}

/**
 * Pure finite-state machine governing clicker-to-recording trigger logic:
 * - Arm/disarm gating
 * - Single-Click mode with configurable cooldown (1500–2000 ms, default 1750 ms)
 * - Double-Click mode requiring a 2nd click within doubleClickWindowMs (default 900 ms)
 */
export class TriggerFsm {
  private mode: TriggerMode;
  private cooldownMs: number;
  private doubleClickWindowMs: number;
  private armed: boolean;

  private cooldownUntilMs: number | null = null;
  private awaitingSecondStartMs: number | null = null;
  private awaitingSecondUntilMs: number | null = null;

  constructor(config: TriggerFsmConfig) {
    this.mode = config.mode;
    this.cooldownMs = clampCooldownMs(config.cooldownMs);
    this.doubleClickWindowMs = clampDoubleClickWindowMs(
      config.doubleClickWindowMs,
    );
    this.armed = config.armed;
  }

  onClick(nowMs: number): TriggerResult {
    if (!this.armed) {
      return { triggered: false, reason: 'disarmed' };
    }

    if (!Number.isFinite(nowMs)) {
      return { triggered: false, reason: 'cooldown' };
    }

    if (this.cooldownUntilMs !== null && nowMs < this.cooldownUntilMs) {
      return { triggered: false, reason: 'cooldown' };
    }

    const nextCooldownUntil = nowMs + this.cooldownMs;
    const safeCooldownUntil = Number.isFinite(nextCooldownUntil)
      ? nextCooldownUntil
      : Number.MAX_VALUE;

    if (this.mode === 'single') {
      this.awaitingSecondStartMs = null;
      this.awaitingSecondUntilMs = null;
      this.cooldownUntilMs = safeCooldownUntil;
      return { triggered: true, reason: 'triggered' };
    }

    // Double-Click mode: require click within [awaitingSecondStartMs, awaitingSecondUntilMs]
    if (
      this.awaitingSecondStartMs !== null &&
      this.awaitingSecondUntilMs !== null &&
      nowMs >= this.awaitingSecondStartMs &&
      nowMs <= this.awaitingSecondUntilMs
    ) {
      this.awaitingSecondStartMs = null;
      this.awaitingSecondUntilMs = null;
      this.cooldownUntilMs = safeCooldownUntil;
      return { triggered: true, reason: 'triggered' };
    }

    const nextAwaitingUntil = nowMs + this.doubleClickWindowMs;
    this.awaitingSecondStartMs = nowMs;
    this.awaitingSecondUntilMs = Number.isFinite(nextAwaitingUntil)
      ? nextAwaitingUntil
      : Number.MAX_VALUE;
    return { triggered: false, reason: 'awaiting-second' };
  }

  setConfig(partial: Partial<TriggerFsmConfig>): void {
    if (partial.mode !== undefined) {
      this.mode = partial.mode;
    }
    if (partial.cooldownMs !== undefined) {
      this.cooldownMs = clampCooldownMs(partial.cooldownMs);
    }
    if (partial.doubleClickWindowMs !== undefined) {
      this.doubleClickWindowMs = clampDoubleClickWindowMs(
        partial.doubleClickWindowMs,
      );
    }
    if (partial.armed !== undefined) {
      this.armed = partial.armed;
    }

    if (!this.armed || this.mode === 'single') {
      this.awaitingSecondStartMs = null;
      this.awaitingSecondUntilMs = null;
    }
  }

  getState(nowMs: number = Date.now()): TriggerFsmState {
    if (!Number.isFinite(nowMs)) {
      return {
        armed: this.armed,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      };
    }

    const cooldownRemainingMs =
      this.cooldownUntilMs !== null
        ? Math.max(0, this.cooldownUntilMs - nowMs)
        : 0;
    const awaitingSecond =
      this.armed &&
      this.mode === 'double' &&
      cooldownRemainingMs === 0 &&
      this.awaitingSecondStartMs !== null &&
      this.awaitingSecondUntilMs !== null &&
      nowMs >= this.awaitingSecondStartMs &&
      nowMs <= this.awaitingSecondUntilMs;

    return {
      armed: this.armed,
      awaitingSecond,
      cooldownRemainingMs,
    };
  }

  reset(): void {
    this.cooldownUntilMs = null;
    this.awaitingSecondStartMs = null;
    this.awaitingSecondUntilMs = null;
  }
}
