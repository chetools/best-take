/**
 * The monitoring session: the student app's one recording workflow.
 *
 * Start Monitoring (a button at the laptop) starts the click
 * detector listening. The clicker is then a remote control: each
 * detected click toggles recording <-> paused. Only recorded spans
 * are kept — the recorder is paused between spans, so paused time
 * never reaches the intermediate file at all. Stop Monitoring ends
 * the session and the kept spans, joined, become one take.
 *
 * This module is the pure state machine behind that workflow: it
 * owns the phase, the toggle gating (the shared single-click
 * TriggerFsm, so a click, the on-screen toggle button and the
 * spacebar all pass the same 1,750 ms cooldown), the span list, and
 * the keep-ranges the take is closed with. It is driven with two
 * clocks supplied by the caller:
 * - a wall clock (ms) for the cooldown gate, and
 * - the recorder's active-time clock (ms of media actually
 *   recorded, paused intervals excluded — RecorderEngine's
 *   getActiveElapsedMs), in which span boundaries are recorded.
 *
 * Click boundaries are GUARDED INTERVALS around the click's
 * onset, not points. Onset placement alone left the click audible
 * in the kept recording: the recorder's pause does not take effect
 * at a sample-exact instant, and a resume click's reverberant tail
 * decays into the following span while the room rings. So a kept
 * span ends before the onset (by the detection's age, which the
 * recorder did capture, plus a small pre-guard), and the next kept
 * span begins only once onset + decay has passed, where the decay
 * is the ring time measured by calibration in the student's own
 * room. The click and its echo fall entirely in the discarded
 * interval; speech outside the guards is untouched.
 *
 * The model is the editor's asymmetric click padding (clickcut
 * timeline: an exclusion of preClickPaddingSec before and
 * postClickPaddingSec after an auto marker), with two changes of
 * content, not of form: the post side is the measured decay rather
 * than the editor's fixed default, and the pre side is a small
 * fixed guard against recorder/clock slop rather than the editor's
 * speech-protecting quarter second — a monitoring student clicks
 * instead of speaking, so there is no speech running up to the
 * click to protect.
 */

import { TriggerFsm } from '../core/triggerFsm';

export type MonitorPhase = 'idle' | 'listening' | 'recording' | 'paused';

/** A recorded span shorter than this is not kept as its own segment. */
export const MIN_SPAN_MS = 1000;

/**
 * The pre-guard before a click onset (ms): kept media ends this
 * far ahead of the onset, on top of the detection age the recorder
 * captured. Covers the pause's non-sample-exact effect and the
 * small clock offset between the detector's stream and the
 * recorded mix.
 */
export const CLICK_PRE_GUARD_MS = 50;

/**
 * The decay used when no measured decay is available (ms). In
 * practice unreachable for detector clicks — monitoring is gated
 * on a version-2 calibration, which always measures the decay —
 * and kept conservative (long) so a defensive path errs toward
 * discarding more sound around a click, never less.
 */
export const FALLBACK_CLICK_DECAY_MS = 600;

export interface ClickGuardConfig {
  /** Discarded before each click onset (beyond the detection age). */
  preGuardMs: number;
  /** Discarded after each click onset (the measured ring time). */
  decayMs: number;
}

export const DEFAULT_CLICK_GUARD: ClickGuardConfig = {
  preGuardMs: CLICK_PRE_GUARD_MS,
  decayMs: FALLBACK_CLICK_DECAY_MS,
};

export interface MonitorSpan {
  /** Start, in recorder active time (ms). */
  startMs: number;
  /** End, in recorder active time (ms): the kept media ends here. */
  endMs: number;
}

interface RawSpan {
  startMs: number;
  /** Guard discarded at the span's start (a starting click's ring). */
  startGuardMs: number;
  /** When the pause took effect (active ms), or null while open. */
  endEffectMs: number | null;
  /** To cut from the end: detection age + pre-guard for a click. */
  endTrimMs: number;
}

export interface ToggleOutcome {
  accepted: boolean;
  /** Why a toggle was refused, when it was. */
  reason?: 'cooldown' | 'not-monitoring';
  phase: MonitorPhase;
}

export class MonitorSession {
  private readonly fsm: TriggerFsm;
  private readonly guard: ClickGuardConfig;
  private phase: MonitorPhase = 'idle';
  private spans: RawSpan[] = [];
  private acceptedToggles = 0;

  constructor(cooldownMs = 1750, guard: ClickGuardConfig = DEFAULT_CLICK_GUARD) {
    this.fsm = new TriggerFsm({
      mode: 'single',
      cooldownMs,
      doubleClickWindowMs: 900,
      armed: false,
    });
    this.guard = {
      preGuardMs: Math.max(0, Number.isFinite(guard.preGuardMs) ? guard.preGuardMs : CLICK_PRE_GUARD_MS),
      decayMs: Math.max(0, Number.isFinite(guard.decayMs) ? guard.decayMs : FALLBACK_CLICK_DECAY_MS),
    };
  }

  getPhase(): MonitorPhase {
    return this.phase;
  }

  /** True once any click has been accepted (the recorder has run). */
  hasMedia(): boolean {
    return this.spans.length > 0;
  }

  getAcceptedToggles(): number {
    return this.acceptedToggles;
  }

  /** Begins monitoring: idle -> listening, the detector is armed. */
  start(): void {
    if (this.phase !== 'idle') return;
    this.fsm.setConfig({ armed: true });
    this.phase = 'listening';
  }

  /**
   * One toggle act — a detected click, the on-screen toggle button,
   * or the spacebar; all three are the same act to this machine.
   * `activeNowMs` is the recorder's active clock at delivery (0 and
   * frozen while the recorder has not started / is paused).
   * `clickAgeMs` distinguishes the acts: for a detected click it is
   * how long before delivery the click's onset occurred, and the
   * guarded interval is applied around that onset; for the mirror
   * controls (button, spacebar) it is null — they make no sound,
   * so there is nothing to guard against and no media is cut.
   */
  toggle(wallNowMs: number, activeNowMs: number, clickAgeMs: number | null): ToggleOutcome {
    if (this.phase === 'idle') {
      return { accepted: false, reason: 'not-monitoring', phase: this.phase };
    }
    const result = this.fsm.onClick(wallNowMs);
    if (!result.triggered) {
      return { accepted: false, reason: 'cooldown', phase: this.phase };
    }
    this.acceptedToggles += 1;
    const age =
      clickAgeMs !== null && Number.isFinite(clickAgeMs)
        ? Math.max(0, clickAgeMs)
        : null;
    // A starting click's ring occupies the first (decay − age) ms
    // of the span's media: the recorder starts (or resumes) at
    // delivery, and the tail keeps sounding until onset + decay.
    const startGuardMs =
      age === null ? 0 : Math.max(0, this.guard.decayMs - age);
    switch (this.phase) {
      case 'listening':
        this.spans.push({
          startMs: Math.max(0, activeNowMs),
          startGuardMs,
          endEffectMs: null,
          endTrimMs: 0,
        });
        this.phase = 'recording';
        break;
      case 'recording': {
        const open = this.spans[this.spans.length - 1];
        if (open && open.endEffectMs === null) {
          open.endEffectMs = Math.max(open.startMs, activeNowMs);
          open.endTrimMs =
            age === null ? 0 : age + this.guard.preGuardMs;
        }
        this.phase = 'paused';
        break;
      }
      case 'paused':
        this.spans.push({
          startMs: Math.max(0, activeNowMs),
          startGuardMs,
          endEffectMs: null,
          endTrimMs: 0,
        });
        this.phase = 'recording';
        break;
    }
    return { accepted: true, phase: this.phase };
  }

  /**
   * Ends the session (Stop Monitoring). An open span closes at the
   * recorder's current active time with no trim — a manual stop is
   * not a click, so nothing needs cutting from its end.
   */
  finish(activeNowMs: number): void {
    const open = this.spans[this.spans.length - 1];
    if (open && open.endEffectMs === null) {
      open.endEffectMs = Math.max(open.startMs, activeNowMs);
      open.endTrimMs = 0;
    }
    this.fsm.setConfig({ armed: false });
    this.phase = 'idle';
  }

  /** Abandons the session without keeping anything (an error path). */
  reset(): void {
    this.spans = [];
    this.acceptedToggles = 0;
    this.fsm.setConfig({ armed: false });
    this.fsm.reset();
    this.phase = 'idle';
  }

  /**
   * Closed spans with the guarded intervals applied: each span's
   * media starts after its starting click's ring and ends before
   * its ending click's onset. A span the guards consume entirely
   * (a click followed almost immediately by another) drops out.
   */
  private effectiveSpans(): MonitorSpan[] {
    const out: MonitorSpan[] = [];
    for (const span of this.spans) {
      if (span.endEffectMs === null) continue;
      const startMs = span.startMs + span.startGuardMs;
      const endMs = Math.max(span.startMs, span.endEffectMs - span.endTrimMs);
      if (endMs > startMs) out.push({ startMs, endMs });
    }
    return out;
  }

  /**
   * The session's segments, as the student made them: the guarded
   * spans. A span shorter than MIN_SPAN_MS is merged into its
   * neighbour rather than kept as a fragment — the previous
   * segment simply extends over it (or, for a short first span,
   * the following segment reaches back to its start). Merging
   * changes only the segment list; the kept media (keepRanges) is
   * the same either way, so no speech is lost.
   */
  segments(): MonitorSpan[] {
    const raw = this.effectiveSpans();
    const merged: MonitorSpan[] = [];
    for (const span of raw) {
      const prev = merged[merged.length - 1];
      if (prev && span.endMs - span.startMs < MIN_SPAN_MS) {
        prev.endMs = span.endMs;
      } else {
        merged.push({ ...span });
      }
    }
    if (merged.length > 1 && merged[0].endMs - merged[0].startMs < MIN_SPAN_MS) {
      const first = merged.shift() as MonitorSpan;
      merged[0].startMs = first.startMs;
    }
    return merged;
  }

  /**
   * The ranges of the intermediate file that make the take: the
   * guarded spans, in seconds, in order, non-overlapping. Built
   * from the effective spans, not the merged segment list —
   * merging a short span into its neighbours joins their media in
   * the segment list, but the guarded intervals at the boundaries
   * between them are still discarded here. The gaps between the
   * ranges are exactly the clicks and their echoes.
   */
  keepRanges(): Array<{ startSec: number; endSec: number }> {
    const ranges: Array<{ startSec: number; endSec: number }> = [];
    for (const span of this.effectiveSpans()) {
      const startSec = Math.round(span.startMs) / 1000;
      const endSec = Math.round(span.endMs) / 1000;
      if (endSec > startSec) ranges.push({ startSec, endSec });
    }
    return ranges;
  }

  /** Total kept duration (seconds) the closed take should have. */
  keptDurationSec(): number {
    return this.keepRanges().reduce((sum, r) => sum + (r.endSec - r.startSec), 0);
  }
}
