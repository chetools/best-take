import { useEffect, useRef, useState } from 'react';
import { NativeDialog } from './NativeDialog';
import type {
  CalibrationOutcome,
  CalibrationPcmCapture,
} from '../types/clickrec';

export interface CalibrationModalProps {
  open: boolean;
  onClose: () => void;
  /** One prompted click's capture: a short window (2.5 s) in which
   *  the student clicks once, in isolation, and the room settles. */
  onCaptureClick: () => Promise<CalibrationPcmCapture>;
  /** Was a click heard in that capture? (Prompt feedback.) */
  onProbeClick: (capture: CalibrationPcmCapture) => boolean;
  /** Step 2 capture: the student reads the passage aloud (18 s). */
  onCaptureSpeech: () => Promise<CalibrationPcmCapture>;
  /** Builds the template and runs the separation check. */
  onAnalyze: (
    clicks: CalibrationPcmCapture[],
    speech: CalibrationPcmCapture,
  ) => CalibrationOutcome;
  onApply: (outcome: CalibrationOutcome) => void;
}

type Phase =
  | 'idle'
  | 'prompting'
  | 'clicks-done'
  | 'capturing-speech'
  | 'done'
  | 'error';

type PromptStatus = 'listening' | 'heard' | 'missed';

const CLICKS_WANTED = 5;
const MAX_ATTEMPTS_PER_CLICK = 3;
const SPEECH_SECONDS = 18;

/**
 * The passage the student reads aloud for the speech step. It stays
 * on the screen for the whole capture; the capture length matches
 * reading it at a natural pace.
 */
export const CALIBRATION_READING_PASSAGE =
  'On Saturday morning, the market square fills early with farmers, bakers, ' +
  'and families from the nearby villages. People greet their neighbours, ' +
  'compare the price of apples and bread, and stop to talk about the ' +
  'weather. By ten o\u2019clock the stalls are busy, and the whole square ' +
  'smells of rain and fresh bread.';

export function CalibrationModal({
  open,
  onClose,
  onCaptureClick,
  onProbeClick,
  onCaptureSpeech,
  onAnalyze,
  onApply,
}: CalibrationModalProps) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [outcome, setOutcome] = useState<CalibrationOutcome | null>(null);
  const [errorText, setErrorText] = useState<string>('');
  const [clickIndex, setClickIndex] = useState(0);
  const [promptStatus, setPromptStatus] = useState<PromptStatus>('listening');
  const [secondsLeft, setSecondsLeft] = useState(SPEECH_SECONDS);
  const clicksRef = useRef<CalibrationPcmCapture[]>([]);
  const generationRef = useRef(0);

  useEffect(() => {
    if (open) {
      generationRef.current += 1;
      setPhase('idle');
      setOutcome(null);
      setErrorText('');
      setClickIndex(0);
      setPromptStatus('listening');
      setSecondsLeft(SPEECH_SECONDS);
      clicksRef.current = [];
    }
  }, [open ]);

  useEffect(() => {
    if (phase !== 'capturing-speech') return;
    setSecondsLeft(SPEECH_SECONDS);
    const interval = window.setInterval(() => {
      setSecondsLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [phase]);

  if (!open) return null;

  const runClickPrompt = async (
    generation: number,
    index: number,
    attempt: number,
  ): Promise<void> => {
    if (generationRef.current !== generation) return;
    setClickIndex(index);
    setPromptStatus('listening');
    let captured: CalibrationPcmCapture;
    try {
      captured = await onCaptureClick();
    } catch (err) {
      if (generationRef.current !== generation) return;
      setErrorText(err instanceof Error ? err.message : 'Calibration capture failed.');
      setPhase('error');
      return;
    }
    if (generationRef.current !== generation) return;
    if (onProbeClick(captured)) {
      clicksRef.current = [...clicksRef.current, captured];
      setPromptStatus('heard');
      await new Promise((r) => window.setTimeout(r, 700));
      if (generationRef.current !== generation) return;
      if (index + 1 >= CLICKS_WANTED) {
        setPhase('clicks-done');
      } else {
        await runClickPrompt(generation, index + 1, 0);
      }
      return;
    }
    // Nothing heard: ask again for the same click, a few times,
    // then move on — the analysis refuses if too few clicks landed.
    setPromptStatus('missed');
    await new Promise((r) => window.setTimeout(r, 900));
    if (generationRef.current !== generation) return;
    if (attempt + 1 < MAX_ATTEMPTS_PER_CLICK) {
      await runClickPrompt(generation, index, attempt + 1);
    } else if (index + 1 >= CLICKS_WANTED) {
      setPhase('clicks-done');
    } else {
      await runClickPrompt(generation, index + 1, 0);
    }
  };

  const startClicks = async () => {
    const generation = ++generationRef.current;
    clicksRef.current = [];
    setOutcome(null);
    setErrorText('');
    setPhase('prompting');
    await runClickPrompt(generation, 0, 0);
  };

  const startSpeech = async () => {
    const generation = ++generationRef.current;
    setPhase('capturing-speech');
    setErrorText('');
    try {
      const speech = await onCaptureSpeech();
      if (generationRef.current !== generation) return;
      if (clicksRef.current.length === 0) {
        throw new Error('The click captures were lost; please start again.');
      }
      setOutcome(onAnalyze(clicksRef.current, speech));
      setPhase('done');
    } catch (err) {
      if (generationRef.current !== generation) return;
      setErrorText(err instanceof Error ? err.message : 'Calibration capture failed.');
      setPhase('error');
    }
  };

  const handleCancel = () => {
    generationRef.current += 1; // abort any in-flight capture without throwing
    onClose();
  };

  const handleApply = () => {
    if (outcome && outcome.separationOk) onApply(outcome);
    onClose();
  };

  const retry = () => {
    clicksRef.current = [];
    setOutcome(null);
    setClickIndex(0);
    setPhase('idle');
  };

  return (
    <NativeDialog open={open} onClose={handleCancel} title="Clicker Calibration">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-[var(--text-secondary)]">
          Calibration records <strong>your clicker</strong> and <strong>your voice</strong> in
          this room, and builds a template from them. While monitoring, a sound toggles
          recording only if it matches your clicker&rsquo;s level, spectrum and shape —
          speech does not. ClickRec also measures how long each click rings in this
          room, so the click and its echo can be kept out of your recordings. Both
          steps use the microphone and the distance you will record with.
        </p>

        {phase === 'idle' && (
          <>
            <p className="text-sm">
              <strong>Step 1 of 2 — your clicks.</strong> Press Start, then click your
              clicker <strong>once each time ClickRec asks</strong> — five clicks, one
              at a time. After each click, stay quiet while ClickRec listens to the
              room settle: that is how it measures the echo.
            </p>
            <button
              type="button"
              data-testid="calibration-start-btn"
              onClick={() => void startClicks()}
              className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
            >
              Start: record my clicks
            </button>
          </>
        )}

        {phase === 'prompting' && (
          <div className="flex flex-col gap-2" aria-live="polite">
            <p className="text-sm">
              <strong>Step 1 of 2 — your clicks.</strong>
            </p>
            <p
              className="text-xl font-bold"
              data-testid="calibration-prompt"
            >
              Click {Math.min(clickIndex + 1, CLICKS_WANTED)} of {CLICKS_WANTED} —{' '}
              {promptStatus === 'listening' && 'click your clicker once, now'}
              {promptStatus === 'heard' && 'heard it — listening to the room settle…'}
              {promptStatus === 'missed' && 'I didn\u2019t hear that one — get ready to click again'}
            </p>
            <p className="text-sm text-[var(--text-secondary)]">
              {clicksRef.current.length} of {CLICKS_WANTED} clicks recorded. Keep the
              clicker at its normal distance, and stay quiet between clicks so the
              echo can be measured.
            </p>
          </div>
        )}

        {phase === 'clicks-done' && (
          <>
            <p className="text-sm">
              <strong>Step 2 of 2 — your voice.</strong> Press Start, then read this
              passage aloud at your normal recording volume. It stays on the screen
              while you read; if the listening ends before you finish, that is fine.
              ClickRec checks that your voice cannot imitate your clicker; if it can,
              calibration will not be accepted and it will tell you what to change.
            </p>
            <blockquote
              className="rounded-lg bg-[var(--bg-elevated)] p-3 text-base leading-relaxed"
              data-testid="calibration-passage"
            >
              {CALIBRATION_READING_PASSAGE}
            </blockquote>
            <button
              type="button"
              data-testid="calibration-speech-btn"
              onClick={() => void startSpeech()}
              className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
            >
              Start: record my voice
            </button>
          </>
        )}

        {phase === 'capturing-speech' && (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium" aria-live="polite">
              Listening to your voice… {secondsLeft} s remaining. Read the passage
              aloud now, at your normal recording volume:
            </p>
            <blockquote
              className="rounded-lg bg-[var(--bg-elevated)] p-3 text-base leading-relaxed"
              data-testid="calibration-passage"
            >
              {CALIBRATION_READING_PASSAGE}
            </blockquote>
          </div>
        )}

        {phase === 'error' && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-[var(--rec-red)]">Calibration failed: {errorText}</p>
            <button
              type="button"
              data-testid="calibration-start-btn"
              onClick={() => void startClicks()}
              className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
            >
              Start again
            </button>
          </div>
        )}

        {phase === 'done' && outcome && (
          <div className="flex flex-col gap-2">
            <p
              className={`text-sm ${outcome.separationOk ? '' : 'text-[var(--rec-red)]'}`}
              aria-live="polite"
              data-testid="calibration-message"
            >
              {outcome.separationMessage}
            </p>
            {outcome.separationOk && outcome.template && (
              <p className="text-sm">
                Template: <strong>{outcome.template.clickCount} clicks</strong> · click
                peak <strong>{outcome.template.peakMedian.toFixed(2)}</strong> ·
                high-frequency share{' '}
                <strong>
                  {Math.round(outcome.template.highBandFractionMedian * 100)}%
                </strong>{' '}
                · click echo in this room{' '}
                <strong>≈ {outcome.template.decayMeasuredMs} ms</strong> (discarded
                after every click: <strong>{outcome.template.decayMs} ms</strong>) ·
                detector cutoff{' '}
                <strong>{outcome.result.recommendedCutoffHz} Hz</strong>
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {outcome.separationOk && (
                <button
                  type="button"
                  data-testid="calibration-apply-btn"
                  onClick={handleApply}
                  className="rounded-lg bg-[var(--accent-amber)] px-3 py-2 text-sm font-semibold text-black"
                >
                  Apply
                </button>
              )}
              <button
                type="button"
                data-testid="calibration-retry-btn"
                onClick={retry}
                className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium"
              >
                {outcome.separationOk ? 'Retry' : 'Calibrate again'}
              </button>
            </div>
          </div>
        )}

        <div>
          <button
            type="button"
            data-testid="calibration-cancel-btn"
            onClick={handleCancel}
            className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium"
          >
            Cancel
          </button>
        </div>
      </div>
    </NativeDialog>
  );
}
