import { Crosshair } from 'lucide-react';
import { formatTimecode } from '../core/timeline';
import { CalibrationResult } from '../types/project';
import { NativeDialog } from './NativeDialog';

interface CalibrationModalProps {
  open: boolean;
  takeName: string;
  loading: boolean;
  error: string | null;
  result: CalibrationResult | null;
  onClose: () => void;
  onApply: (applyToAll: boolean) => void;
}

export function CalibrationModal({
  open,
  takeName,
  loading,
  error,
  result,
  onClose,
  onApply,
}: CalibrationModalProps) {
  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title="Sample-a-Click Calibration"
      subtitle={`Analyzing transient signature inside ${takeName}`}
      maxWidthClass="max-w-lg"
    >
      {loading && (
        <div className="py-8 text-center text-xs text-[#9aa7b8]">
          <Crosshair className="mx-auto mb-2 h-6 w-6 animate-pulse text-[#f59e0b]" aria-hidden="true" />
          Decoding selected audio slice across candidate Butterworth high-pass bands…
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-[#881337] bg-[#4c0519]/60 p-3 text-xs text-[#fecdd3]">
          {error}
        </div>
      )}

      {!loading && !error && result && (
        <div className="flex flex-col gap-4 text-xs">
          <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
            <div className="mb-2 flex items-center justify-between text-[#9aa7b8]">
              <span>Sample Window</span>
              <span className="mono-num text-[#eef2f6]">
                {formatTimecode(result.sampleWindowStart)} →{' '}
                {formatTimecode(result.sampleWindowEnd)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3 border-t border-[#262c36] pt-3">
              <div>
                <div className="text-[11px] text-[#9aa7b8]">Optimal High-Pass Cutoff</div>
                <div className="mono-num mt-0.5 text-base font-bold text-[#2dd4bf]">
                  {result.recommendedCutoffHz.toLocaleString()} Hz
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#9aa7b8]">Recommended Sensitivity</div>
                <div className="mono-num mt-0.5 text-base font-bold text-[#f59e0b]">
                  {Math.round(result.recommendedSensitivity * 100)}%
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#9aa7b8]">Measured Crest Factor</div>
                <div className="mono-num mt-0.5 font-semibold text-[#eef2f6]">
                  {result.measuredCrestFactor.toFixed(2)}×
                </div>
              </div>
              <div>
                <div className="text-[11px] text-[#9aa7b8]">Filtered Peak Level</div>
                <div className="mono-num mt-0.5 font-semibold text-[#eef2f6]">
                  {result.peakDbfs} dBFS
                </div>
              </div>
            </div>
            <div className="mt-3 border-t border-[#262c36] pt-2.5 text-[11px] text-[#9aa7b8]">
              Detected profile: <strong className="text-[#eef2f6]">{result.dominantBandLabel}</strong>
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-8 rounded-lg border border-[#343d4b] bg-[#181c23] px-3 font-medium text-[#cbd5e1] hover:text-[#eef2f6]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onApply(false)}
              className="min-h-8 rounded-lg border border-[#14b8a6]/60 bg-[#0f2928] px-3 font-semibold text-[#5eead4] hover:bg-[#115e59]"
            >
              Apply to This Take
            </button>
            <button
              type="button"
              onClick={() => onApply(true)}
              className="min-h-8 rounded-lg bg-[#f59e0b] px-3.5 font-semibold text-[#0b0d10] hover:bg-[#fbbf24]"
            >
              Apply & Rescan All Takes
            </button>
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
