import type { ClickerTelemetry } from '../types/clickrec';

export interface ClickerPanelProps {
  microphones: MediaDeviceInfo[];
  micDeviceId: string;
  onMicDeviceChange: (deviceId: string) => void;
  telemetry: ClickerTelemetry | null;
  cooldownMs: number;
  onCooldownChange: (ms: number) => void;
  chimeEnabled: boolean;
  onChimeChange: (enabled: boolean) => void;
  phoneMixEnabled: boolean;
  onPhoneMixChange: (enabled: boolean) => void;
  onCalibrate: () => void;
  /** Whether the selected microphone has been calibrated this session. */
  calibrated: boolean;
  audioError: string | null;
  fsmNote: string | null;
}

function micLabel(device: MediaDeviceInfo, index: number): string {
  return device.label && device.label.trim().length > 0
    ? device.label
    : `Microphone ${index + 1}`;
}

interface SwitchProps {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  testId: string;
}

function ToggleSwitch({ label, checked, onChange, testId }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      className={`rounded-lg px-3 py-2 text-sm font-medium ${
        checked
          ? 'bg-[var(--accent-teal)] text-black'
          : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
      }`}
    >
      {label}: {checked ? 'On' : 'Off'}
    </button>
  );
}

export function ClickerPanel({
  microphones,
  micDeviceId,
  onMicDeviceChange,
  telemetry,
  cooldownMs,
  onCooldownChange,
  chimeEnabled,
  onChimeChange,
  phoneMixEnabled,
  onPhoneMixChange,
  onCalibrate,
  calibrated,
  audioError,
  fsmNote,
}: ClickerPanelProps) {
  const peak = telemetry ? Math.min(1, Math.max(0, telemetry.peak)) : 0;
  const thresholdPct = telemetry
    ? Math.round(Math.min(1, Math.max(0, telemetry.threshold)) * 100)
    : 0;

  return (
    <section aria-label="Audio clicker" className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
        Audio Clicker
      </h2>

      {audioError && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--rec-red)] bg-[var(--rec-red-dim)] px-3 py-2 text-sm"
        >
          {audioError}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor="mic-select" className="text-sm font-medium">
          Microphone
        </label>
        <select
          id="mic-select"
          data-testid="mic-select"
          value={micDeviceId}
          onChange={(event) => onMicDeviceChange(event.target.value)}
          className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-2 text-sm"
        >
          {microphones.length === 0 && <option value="">Default Microphone</option>}
          {microphones.map((mic, index) => (
            <option key={`${mic.deviceId}-${index}`} value={mic.deviceId}>
              {micLabel(mic, index)}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-medium">HPF Level (5 kHz)</span>
          <span className="text-xs text-[var(--text-muted)]">
            {telemetry
              ? `Crest factor ${telemetry.crestFactor.toFixed(1)} · threshold ${thresholdPct}%`
              : 'Start monitoring to start the live meter'}
          </span>
        </div>
        <meter
          role="meter"
          aria-label="HPF clicker level"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(peak * 100)}
          data-testid="hpf-meter"
          min={0}
          max={1}
          value={peak}
          className="studio-progress w-full"
        />
        <p className="text-xs text-[var(--text-muted)]">
          HPF level meter with threshold tick at {thresholdPct}%.
          {telemetry?.muted ? ' Detector muted (chime gate).' : ''}
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="cooldown-slider" className="text-sm font-medium">
          Single-click cooldown: {cooldownMs} ms
        </label>
        <input
          id="cooldown-slider"
          type="range"
          min={1500}
          max={2000}
          step={50}
          value={cooldownMs}
          onChange={(event) => onCooldownChange(Number(event.target.value))}
          className="studio-range"
        />
        <p className="text-xs text-[var(--text-muted)]">
          A second click inside the cooldown is ignored, so one physical click can never
          toggle twice.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <ToggleSwitch
          label="Chime"
          checked={chimeEnabled}
          onChange={onChimeChange}
          testId="chime-toggle"
        />
        <ToggleSwitch
          label="Mix Phone Audio"
          checked={phoneMixEnabled}
          onChange={onPhoneMixChange}
          testId="phone-audio-mix-toggle"
        />
      </div>

      <div className="flex flex-col gap-1">
        <div>
          <button
            type="button"
            data-testid="calibrate-btn"
            onClick={onCalibrate}
            className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-semibold"
          >
            Calibrate clicker
          </button>
        </div>
        <p className="text-xs text-[var(--text-muted)]" data-testid="calibration-state">
          {calibrated
            ? 'Clicker calibrated for this microphone: your clicks are matched against a recording of your clicker, and your voice sample cannot trip it. Calibrate again any time — each room echoes differently.'
            : 'Calibrate with your own clicker in this room before monitoring: you will click five times, then speak a sentence, so the detector learns your clicker and learns to ignore your voice. Required once per microphone.'}
        </p>
      </div>

      {fsmNote && <p className="text-xs text-[var(--text-muted)]">{fsmNote}</p>}
    </section>
  );
}
