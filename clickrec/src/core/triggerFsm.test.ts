import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOUBLE_CLICK_WINDOW_MS,
  DEFAULT_SINGLE_COOLDOWN_MS,
  TriggerFsm,
} from './triggerFsm';

describe('TriggerFsm', () => {
  describe('Single-Click mode', () => {
    it('triggers on first click, enforces cooldown window, and accepts exact cooldown boundary', () => {
      const fsm = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1750,
        armed: true,
      });

      expect(fsm.getState(1000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });

      // First click triggers and starts 1750 ms cooldown [1000, 2750)
      expect(fsm.onClick(1000)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
      expect(fsm.getState(1000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 1750,
      });

      // Click mid-cooldown and 1 ms before boundary are blocked
      expect(fsm.onClick(1500)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(fsm.getState(1500).cooldownRemainingMs).toBe(1250);

      expect(fsm.onClick(2749)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(fsm.getState(2749).cooldownRemainingMs).toBe(1);

      // Exact boundary nowMs === cooldownUntilMs (2750) MUST be accepted
      expect(fsm.getState(2750).cooldownRemainingMs).toBe(0);
      expect(fsm.onClick(2750)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
      expect(fsm.getState(2750).cooldownRemainingMs).toBe(1750);

      // New cooldown runs until 4500
      expect(fsm.onClick(4499)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(fsm.onClick(4500)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
    });

    it('supports configurable 1500 ms and 2000 ms classroom cooldowns as well as 0 ms', () => {
      const fsm1500 = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1500,
        armed: true,
      });
      expect(fsm1500.onClick(500).triggered).toBe(true);
      expect(fsm1500.onClick(1999)).toEqual({ triggered: false, reason: 'cooldown' });
      expect(fsm1500.onClick(2000)).toEqual({ triggered: true, reason: 'triggered' });

      const fsm2000 = new TriggerFsm({
        mode: 'single',
        cooldownMs: 2000,
        armed: true,
      });
      expect(fsm2000.onClick(500).triggered).toBe(true);
      expect(fsm2000.onClick(2499)).toEqual({ triggered: false, reason: 'cooldown' });
      expect(fsm2000.onClick(2500)).toEqual({ triggered: true, reason: 'triggered' });

      const fsmZero = new TriggerFsm({
        mode: 'single',
        cooldownMs: 0,
        armed: true,
      });
      expect(fsmZero.onClick(100).triggered).toBe(true);
      expect(fsmZero.onClick(100).triggered).toBe(true);
    });
  });

  describe('Double-Click mode', () => {
    it('requires 2 clicks within default 900 ms window, accepts exact boundary, then enters cooldown', () => {
      expect(DEFAULT_DOUBLE_CLICK_WINDOW_MS).toBe(900);
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: 1750,
        armed: true,
      });

      // Click 1 -> awaiting-second until 1900 ms
      expect(fsm.onClick(1000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.getState(1400)).toEqual({
        armed: true,
        awaitingSecond: true,
        cooldownRemainingMs: 0,
      });
      expect(fsm.getState(1900).awaitingSecond).toBe(true);

      // Click 2 at exact boundary (1000 + 900 = 1900) triggers and enters cooldown
      expect(fsm.onClick(1900)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
      expect(fsm.getState(1900)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 1750,
      });

      // Click during post-trigger cooldown is rejected without starting awaiting-second
      expect(fsm.onClick(2500)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(fsm.getState(2500).awaitingSecond).toBe(false);

      // Click at exact cooldown boundary (1900 + 1750 = 3650) starts a fresh pair
      expect(fsm.onClick(3650)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.onClick(4000)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
    });

    it('expires timed-out first click and starts a fresh awaiting-second window', () => {
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: 1500,
        doubleClickWindowMs: 800,
        armed: true,
      });

      expect(fsm.onClick(1000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.getState(1800).awaitingSecond).toBe(true);
      expect(fsm.getState(1801).awaitingSecond).toBe(false);

      // 1 ms past 800 ms window -> does NOT trigger; starts a new window [1801, 2601]
      expect(fsm.onClick(1801)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.getState(2000).awaitingSecond).toBe(true);

      // Follow-up click within the new window triggers cleanly
      expect(fsm.onClick(2300)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
    });
  });

  describe('Arm/Disarm gating & setConfig transitions', () => {
    it('blocks clicks when disarmed without mutating cooldown or awaitingSecond', () => {
      const fsm = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1750,
        armed: false,
      });

      expect(fsm.onClick(1000)).toEqual({
        triggered: false,
        reason: 'disarmed',
      });
      expect(fsm.getState(1000)).toEqual({
        armed: false,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });

      // Arm -> trigger -> disarm while in cooldown -> disarmed takes precedence over cooldown
      fsm.setConfig({ armed: true });
      expect(fsm.onClick(2000).triggered).toBe(true);
      fsm.setConfig({ armed: false });
      expect(fsm.onClick(2100)).toEqual({
        triggered: false,
        reason: 'disarmed',
      });
    });

    it('clears stale awaitingSecond when disarming or switching to single mode', () => {
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: 1750,
        doubleClickWindowMs: 900,
        armed: true,
      });

      // Enter awaiting-second
      expect(fsm.onClick(1000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.getState(1100).awaitingSecond).toBe(true);

      // Disarming clears awaitingSecond even if re-armed before original window expires
      fsm.setConfig({ armed: false });
      expect(fsm.getState(1100).awaitingSecond).toBe(false);
      fsm.setConfig({ armed: true });
      expect(fsm.getState(1200).awaitingSecond).toBe(false);
      expect(fsm.onClick(1200)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });

      // Switching to single mode and back to double clears stale awaitingSecond
      fsm.setConfig({ mode: 'single' });
      expect(fsm.getState(1300).awaitingSecond).toBe(false);
      fsm.setConfig({ mode: 'double' });
      expect(fsm.getState(1300).awaitingSecond).toBe(false);
      expect(fsm.onClick(1300)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
    });

    it('clamps negative and non-finite cooldownMs / doubleClickWindowMs values', () => {
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: -500,
        doubleClickWindowMs: 0,
        armed: true,
      });

      // doubleClickWindowMs clamped to >= 1 ms
      expect(fsm.onClick(1000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.onClick(1001)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
      // cooldownMs clamped to 0 ms
      expect(fsm.getState(1001).cooldownRemainingMs).toBe(0);

      // Non-finite config values fall back to safe defaults
      fsm.setConfig({
        cooldownMs: Number.NaN,
        doubleClickWindowMs: Number.POSITIVE_INFINITY,
      });
      expect(fsm.onClick(2000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      expect(fsm.onClick(2000 + DEFAULT_DOUBLE_CLICK_WINDOW_MS)).toEqual({
        triggered: true,
        reason: 'triggered',
      });
      expect(
        fsm.getState(2000 + DEFAULT_DOUBLE_CLICK_WINDOW_MS).cooldownRemainingMs,
      ).toBe(DEFAULT_SINGLE_COOLDOWN_MS);
    });
  });

  describe('getState() and reset()', () => {
    it('allows zero-argument getState() call for UI callers', () => {
      const fsm = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1750,
        armed: true,
      });
      const state = fsm.getState();
      expect(state.armed).toBe(true);
      expect(state.awaitingSecond).toBe(false);
      expect(state.cooldownRemainingMs).toBe(0);
    });

    it('reset() clears active cooldown and awaitingSecond while preserving config', () => {
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: 2000,
        doubleClickWindowMs: 900,
        armed: true,
      });

      // Enter awaiting-second, then reset
      expect(fsm.onClick(1000).reason).toBe('awaiting-second');
      fsm.reset();
      expect(fsm.getState(1100)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      // Config preserved (still armed & double mode)
      expect(fsm.onClick(1100).reason).toBe('awaiting-second');
      expect(fsm.onClick(1400).reason).toBe('triggered');
      expect(fsm.getState(1500).cooldownRemainingMs).toBe(1900);

      // Reset clears active cooldown immediately
      fsm.reset();
      expect(fsm.getState(1500)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      expect(fsm.onClick(1500).reason).toBe('awaiting-second');
    });
  });

  describe('Non-finite timestamps, backwards clock jumps, and negative cold-start', () => {
    it('rejects NaN and ±Infinity timestamps without bypassing cooldown or bricking FSM state', () => {
      // Single mode: onClick(NaN) during active cooldown must NOT trigger or wipe cooldown
      const single = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1750,
        armed: true,
      });
      expect(single.onClick(1000)).toEqual({ triggered: true, reason: 'triggered' });
      expect(single.getState(1500).cooldownRemainingMs).toBe(1250);

      expect(single.onClick(Number.NaN)).toEqual({ triggered: false, reason: 'cooldown' });
      expect(single.getState(1500).cooldownRemainingMs).toBe(1250);
      expect(single.onClick(1500)).toEqual({ triggered: false, reason: 'cooldown' });
      expect(single.onClick(2750)).toEqual({ triggered: true, reason: 'triggered' });

      // Single mode: +Infinity / -Infinity must NOT permanently brick the FSM
      const singleInf = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1750,
        armed: true,
      });
      expect(singleInf.onClick(Number.POSITIVE_INFINITY)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(singleInf.onClick(Number.NEGATIVE_INFINITY)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(singleInf.getState(1_000_000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      expect(singleInf.onClick(1_000_000)).toEqual({
        triggered: true,
        reason: 'triggered',
      });

      // Double mode: +Infinity / NaN must NOT open an infinite awaiting-second window
      const dbl = new TriggerFsm({
        mode: 'double',
        cooldownMs: 1750,
        doubleClickWindowMs: 900,
        armed: true,
      });
      expect(dbl.onClick(Number.POSITIVE_INFINITY)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(dbl.onClick(Number.NaN)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(dbl.getState(1000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      expect(dbl.onClick(1000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      // Non-finite click while awaiting-second must not clear or trigger the valid window
      expect(dbl.onClick(Number.NaN)).toEqual({
        triggered: false,
        reason: 'cooldown',
      });
      expect(dbl.getState(1400).awaitingSecond).toBe(true);
      expect(dbl.onClick(1400)).toEqual({ triggered: true, reason: 'triggered' });

      // Disarmed takes precedence over non-finite nowMs
      dbl.setConfig({ armed: false });
      expect(dbl.onClick(Number.NaN)).toEqual({ triggered: false, reason: 'disarmed' });
      expect(dbl.onClick(Number.POSITIVE_INFINITY)).toEqual({
        triggered: false,
        reason: 'disarmed',
      });

      // getState() with non-finite nowMs returns finite safe values (never Infinity/NaN)
      dbl.setConfig({ armed: true });
      for (const badNow of [
        Number.NaN,
        Number.NEGATIVE_INFINITY,
        Number.POSITIVE_INFINITY,
      ]) {
        expect(dbl.getState(badNow)).toEqual({
          armed: true,
          awaitingSecond: false,
          cooldownRemainingMs: 0,
        });
      }
    });

    it('handles backwards clock jumps cleanly and preserves mutual exclusivity between cooldown and awaitingSecond', () => {
      const fsm = new TriggerFsm({
        mode: 'double',
        cooldownMs: 1750,
        doubleClickWindowMs: 900,
        armed: true,
      });

      // Click 1 at 10000 -> awaiting-second [10000, 10900]
      expect(fsm.onClick(10000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      // Backwards jump to 5000 must NOT falsely pair with 10000
      expect(fsm.getState(5000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      expect(fsm.onClick(5000)).toEqual({
        triggered: false,
        reason: 'awaiting-second',
      });
      // Subsequent click within the fresh [5000, 5900] window triggers normally
      expect(fsm.onClick(5400)).toEqual({ triggered: true, reason: 'triggered' });

      // Trigger cooldown [1200, 2950), then start awaiting-second at 3000 [3000, 3900]
      fsm.reset();
      expect(fsm.onClick(1000).reason).toBe('awaiting-second');
      expect(fsm.onClick(1200).reason).toBe('triggered'); // cooldownUntilMs = 2950
      expect(fsm.onClick(3000).reason).toBe('awaiting-second');

      // Backwards jump to 2500 (inside active cooldown) must report cooldown ONLY
      expect(fsm.getState(2500)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 450,
      });
      expect(fsm.onClick(2500)).toEqual({ triggered: false, reason: 'cooldown' });
    });

    it('triggers cleanly on negative cold-start timestamps', () => {
      const fsm = new TriggerFsm({
        mode: 'single',
        cooldownMs: 1500,
        armed: true,
      });
      expect(fsm.getState(-5000)).toEqual({
        armed: true,
        awaitingSecond: false,
        cooldownRemainingMs: 0,
      });
      expect(fsm.onClick(-5000)).toEqual({ triggered: true, reason: 'triggered' });
      expect(fsm.getState(-4000).cooldownRemainingMs).toBe(500);
      expect(fsm.onClick(-4000)).toEqual({ triggered: false, reason: 'cooldown' });
      expect(fsm.onClick(-3500)).toEqual({ triggered: true, reason: 'triggered' });
    });
  });
});
