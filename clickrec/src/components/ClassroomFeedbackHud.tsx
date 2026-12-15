import type { MonitorPhase } from '../combined/monitoring';

interface ClassroomFeedbackHudProps {
  /** The monitoring phase; the HUD is shown for every non-idle phase. */
  phase: MonitorPhase;
  /** Recorded time so far (ms) — paused spans are already excluded. */
  elapsedMs: number;
}

export function formatElapsedMmSs(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * Full-window feedback for a monitoring session, readable from
 * across the room: a red edge around the whole window while
 * recording, the word PAUSED in large letters while paused (so the
 * student does not keep talking into a paused recorder), and a
 * distinct teal LISTENING state before the first click — nothing is
 * being recorded yet, and it must not be confusable with PAUSED.
 * The clock shows recorded time only; pauses do not advance it.
 *
 * Layering contract: every layer here is pointer-events-none and
 * purely visual. The PAUSED word sits in the window's upper band,
 * not over the page's middle where the panels live, and the
 * monitoring controls (RecordingPanel) stack ABOVE these layers —
 * Stop Monitoring stays visible and clickable in every phase.
 */
export function ClassroomFeedbackHud({ phase, elapsedMs }: ClassroomFeedbackHudProps) {
  if (phase === 'idle') return null;
  const listening = phase === 'listening';
  const paused = phase === 'paused';
  return (
    <>
      <div
        className={
          listening
            ? 'rec-screen-border-listening'
            : paused
              ? 'rec-screen-border-paused'
              : 'rec-screen-border'
        }
        aria-hidden="true"
        data-testid="rec-screen-border"
      />
      {paused && (
        <div
          className="pointer-events-none fixed inset-x-0 top-0 z-[61] flex items-start justify-center pt-[8vh]"
          aria-hidden="true"
        >
          <span className="rec-hud-paused-word" data-testid="hud-paused-word">
            PAUSED
          </span>
        </div>
      )}
      <div className="pointer-events-none fixed bottom-5 left-1/2 z-[62] -translate-x-1/2">
        <div
          className={`rec-hud-pill flex items-center gap-4 rounded-full px-5 py-3 ${
            listening ? 'rec-hud-pill-listening' : paused ? 'rec-hud-pill-paused' : ''
          }`}
          role="status"
          aria-live="polite"
          data-testid="rec-hud"
        >
          {listening ? (
            <span className="text-sm font-bold tracking-widest text-[color:var(--accent-teal)]">
              LISTENING — CLICK YOUR CLICKER TO START RECORDING
            </span>
          ) : paused ? (
            <>
              <span className="h-3.5 w-3.5 rounded-sm bg-[color:var(--accent-amber)]" aria-hidden="true" />
              <span className="text-sm font-bold tracking-widest text-[color:var(--accent-amber)]">
                PAUSED
              </span>
            </>
          ) : (
            <>
              <span className="rec-dot-pulse h-3.5 w-3.5 rounded-full bg-[color:var(--rec-red)]" aria-hidden="true" />
              <span className="text-sm font-bold tracking-widest text-[color:var(--rec-red)]">REC</span>
            </>
          )}
          <span className="mono-num rec-hud-timer text-white" data-testid="rec-hud-timer">
            {formatElapsedMmSs(elapsedMs)}
          </span>
        </div>
      </div>
    </>
  );
}
