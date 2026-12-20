import { useEffect, useRef } from 'react';

export interface AudioWaveformProps {
  /** Returns the AnalyserNode tapped off the recording mix, or null when the audio engine is not live yet. */
  getAnalyser: () => AnalyserNode | null;
  /** Pauses the rAF draw loop when hidden (e.g. switched to Cut & Export mode). */
  active?: boolean;
}

/**
 * Live oscilloscope of the microphone mix (`AudioEngine` recording analyser).
 */
export function AudioWaveform({ getAnalyser, active = true }: AudioWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const getAnalyserRef = useRef(getAnalyser);
  getAnalyserRef.current = getAnalyser;

  useEffect(() => {
    const drawBaseline = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const { width, height } = canvas;
      ctx.clearRect(0, 0, width, height);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#475569';
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
    };

    if (!active) {
      drawBaseline();
      return;
    }

    let raf = 0;
    const data = new Uint8Array(new ArrayBuffer(2048));

    const draw = () => {
      raf = requestAnimationFrame(draw);
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const { width, height } = canvas;
      ctx.clearRect(0, 0, width, height);
      ctx.lineWidth = 2;
      ctx.beginPath();

      const analyser = getAnalyserRef.current();
      if (analyser) {
        ctx.strokeStyle = '#f59e0b';
        const bins = Math.min(data.length, analyser.fftSize);
        analyser.getByteTimeDomainData(data.subarray(0, bins));
        const step = Math.max(1, Math.floor(bins / width));
        for (let x = 0; x < width; x += 1) {
          const v = (data[Math.min(bins - 1, x * step)] - 128) / 128;
          const y = height / 2 + v * (height / 2 - 2);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      } else {
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1.5;
        ctx.moveTo(0, height / 2);
        ctx.lineTo(width, height / 2);
        ctx.moveTo(0, height / 2 - 5);
        ctx.lineTo(0, height / 2 + 5);
        ctx.moveTo(width - 1, height / 2 - 5);
        ctx.lineTo(width - 1, height / 2 + 5);
        ctx.stroke();
      }
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium text-[var(--text-secondary)]">Mic Level</span>
      </div>
      <canvas
        ref={canvasRef}
        data-testid="audio-waveform"
        role="img"
        aria-label="Recording audio waveform"
        width={640}
        height={52}
        className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80"
      />
    </div>
  );
}
