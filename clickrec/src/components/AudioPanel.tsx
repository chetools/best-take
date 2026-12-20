export interface AudioPanelProps {
  microphones: MediaDeviceInfo[];
  micDeviceId: string;
  onMicDeviceChange: (deviceId: string) => void;
  audioError: string | null;
  autoDetectedMic?: boolean;
}

function micLabel(device: MediaDeviceInfo, index: number): string {
  return device.label && device.label.trim().length > 0
    ? device.label
    : `Microphone ${index + 1}`;
}

export function AudioPanel({
  microphones,
  micDeviceId,
  onMicDeviceChange,
  audioError,
  autoDetectedMic = false,
}: AudioPanelProps) {
  return (
    <section aria-label="Audio" className="flex flex-col gap-1.5">
      {audioError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/70 px-2.5 py-1.5 text-[11px] text-rose-100"
        >
          {audioError}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="mic-select"
            className="text-xs font-medium text-[var(--text-secondary)]"
          >
            Microphone
          </label>
          {autoDetectedMic && (
            <span
              data-testid="mic-auto-badge"
              className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
            >
              Auto
            </span>
          )}
        </div>
        <select
          id="mic-select"
          data-testid="mic-select"
          value={micDeviceId}
          onChange={(event) => onMicDeviceChange(event.target.value)}
          className="min-h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)]"
        >
          {microphones.length === 0 && <option value="">Default Microphone</option>}
          {microphones.map((mic, index) => (
            <option key={`${mic.deviceId}-${index}`} value={mic.deviceId}>
              {micLabel(mic, index)}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
