import { useState } from 'react';
import {
  buildVdoDirectorUrl,
  generateVdoRoomId,
  isIriunCameraLabel,
} from '../sources/vdoNinja';

export type SourceKindUi = 'phone' | 'local' | 'vdo' | 'iriun';

export interface SourcePanelProps {
  cameras: MediaDeviceInfo[];
  mainDeviceId: string;
  onMainDeviceChange: (deviceId: string) => void;
  secondDeviceId: string;
  onSecondDeviceChange: (deviceId: string) => void;
  /** The secondary source currently shown in the PiP preview, or null when both toggles are off. */
  activeSource: SourceKindUi | null;
  onToggleSource: (kind: SourceKindUi, on: boolean) => void;
  onOpenPhonePanel: () => void;
  phoneStatus: string;
  cameraError: string | null;
  sourceNote: string | null;
  duplicateWarning: boolean;
  /** True once a VDO.Ninja tab capture is live in the preview. */
  vdoCaptured: boolean;
  onCaptureVdoTab: () => void;
  /** The Iriun phone camera device, when one is currently connected. */
  iriunCamera: MediaDeviceInfo | null;
  onRecheckDevices: () => void;
}

function deviceLabel(device: MediaDeviceInfo, index: number, fallback: string): string {
  const base =
    device.label && device.label.trim().length > 0
      ? device.label
      : `${fallback} ${index + 1}`;
  return isIriunCameraLabel(device.label) ? `${base} (Iriun phone camera)` : base;
}

const TOGGLES: Array<{ kind: SourceKindUi; label: string; testId: string }> = [
  { kind: 'phone', label: 'WebRTC', testId: 'source-phone' },
  { kind: 'vdo', label: 'VDONinja', testId: 'source-vdo' },
  { kind: 'iriun', label: 'Iriun', testId: 'source-iriun' },
  { kind: 'local', label: 'Webcam 2', testId: 'source-local-camera' },
];

export function SourcePanel({
  cameras,
  mainDeviceId,
  onMainDeviceChange,
  secondDeviceId,
  onSecondDeviceChange,
  activeSource,
  onToggleSource,
  onOpenPhonePanel,
  phoneStatus,
  cameraError,
  sourceNote,
  duplicateWarning,
  vdoCaptured,
  onCaptureVdoTab,
  iriunCamera,
  onRecheckDevices,
}: SourcePanelProps) {
  // One VDO.Ninja room per page session, created on first render; the
  // student never sees or types the room name.
  const [vdoRoomId] = useState(() => generateVdoRoomId());
  const vdoDirectorUrl = buildVdoDirectorUrl(vdoRoomId);
  // Capturing is only offered after the VDO.Ninja tab has been opened:
  // before that, the browser picker would contain no VDO.Ninja tab.
  const [vdoOpened, setVdoOpened] = useState(false);

  return (
    <section aria-label="Camera sources" className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
        Sources
      </h2>

      {cameraError && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--rec-red)] bg-[var(--rec-red-dim)] px-3 py-2 text-sm text-[var(--text-primary)]"
        >
          {cameraError}
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor="main-camera-select" className="text-sm font-medium">
          Main Camera
        </label>
        <select
          id="main-camera-select"
          data-testid="main-camera-select"
          value={mainDeviceId}
          onChange={(event) => onMainDeviceChange(event.target.value)}
          className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-2 text-sm"
        >
          {cameras.length === 0 && <option value="">No camera available</option>}
          {cameras.map((camera, index) => (
            <option key={`${camera.deviceId}-${index}`} value={camera.deviceId}>
              {deviceLabel(camera, index, 'Camera')}
            </option>
          ))}
        </select>
      </div>

      <div>
        <p className="mb-1 text-sm font-medium">Secondary Source</p>
        <div className="flex flex-wrap gap-2">
          {TOGGLES.map(({ kind, label, testId }) => {
            const on = activeSource === kind;
            return (
              <button
                key={kind}
                type="button"
                role="switch"
                aria-checked={on}
                data-testid={testId}
                onClick={() => onToggleSource(kind, !on)}
                className={`rounded-lg px-3 py-2 text-sm ${
                  on
                    ? 'bg-[var(--accent-amber)] font-semibold text-black'
                    : 'bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          Turn a source on to show it in the preview — only one can be on at a
          time. Turning it off takes it out of the preview and the recording,
          but keeps its connection alive — turn it back on to restore it.
        </p>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          Adding your phone? WebRTC is the standard way. VDONinja and Iriun
          are alternatives if WebRTC does not connect.
        </p>
      </div>

      {activeSource === 'local' && (
        <div className="flex flex-col gap-1">
          <label htmlFor="second-camera-select" className="text-sm font-medium">
            Webcam 2
          </label>
          <select
            id="second-camera-select"
            data-testid="second-camera-select"
            value={secondDeviceId}
            onChange={(event) => onSecondDeviceChange(event.target.value)}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-2 text-sm"
          >
            {cameras.length === 0 && <option value="">No camera available</option>}
            {cameras.map((camera, index) => (
              <option key={`${camera.deviceId}-${index}`} value={camera.deviceId}>
                {deviceLabel(camera, index, 'Camera')}
              </option>
            ))}
          </select>
          {duplicateWarning && (
            <div
              role="alert"
              className="rounded-lg border border-[var(--accent-amber)] bg-[var(--accent-amber-dim)] px-3 py-2 text-sm text-[var(--text-primary)]"
            >
              Warning: Webcam 2 is the same camera as the Main Camera (duplicate
              device). Choose a different camera for the secondary view.
            </div>
          )}
        </div>
      )}

      {activeSource === 'phone' && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-[var(--text-secondary)]">
            Phone status: <span data-testid="phone-connection-status">{phoneStatus}</span>
          </p>
          <button
            type="button"
            data-testid="phone-panel-open-btn"
            onClick={onOpenPhonePanel}
            className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
          >
            Show Phone Pairing
          </button>
          <p className="text-xs text-[var(--text-muted)]">
            Open the phone pairing panel and scan the QR code with the phone
            to connect it.
          </p>
        </div>
      )}

      {activeSource === 'vdo' && (
        <div className="flex flex-col gap-2" data-testid="vdo-panel">
          {vdoCaptured ? (
            <>
              <p className="text-sm text-[var(--text-secondary)]" data-testid="vdo-status">
                The tab you shared is showing in the preview. If your phone is
                not in the picture, switch to the VDO.Ninja tab and point your
                phone's camera at its QR code, then come back and capture it
                again. If it still does not appear, click WebRTC
                instead.
              </p>
              <button
                type="button"
                data-testid="vdo-capture-btn"
                onClick={onCaptureVdoTab}
                className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
              >
                Capture the tab again
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-[var(--text-secondary)]">
                1. Open VDO.Ninja in a new tab. That page shows a QR code —
                point your phone's camera at it, and your phone's camera will
                show in that tab.
              </p>
              <a
                data-testid="vdo-open-btn"
                href={vdoDirectorUrl}
                target="_blank"
                rel="noreferrer"
                onClick={() => setVdoOpened(true)}
                className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
              >
                Open VDO.Ninja in a new tab
              </a>
              <p className="text-sm text-[var(--text-secondary)]">
                2. Come back here and capture that tab. In the list that
                opens, choose the VDO.Ninja tab (under “Chrome Tab”), then
                click Share.
              </p>
              <button
                type="button"
                data-testid="vdo-capture-btn"
                onClick={onCaptureVdoTab}
                disabled={!vdoOpened}
                className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black disabled:cursor-not-allowed disabled:opacity-40"
              >
                Capture the VDO.Ninja tab
              </button>
              {!vdoOpened && (
                <p className="text-xs text-[var(--text-muted)]">
                  This button becomes available after step 1.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {activeSource === 'iriun' && (
        <div className="flex flex-col gap-2" data-testid="iriun-panel">
          {iriunCamera ? (
            <p className="text-sm text-[var(--text-secondary)]" data-testid="iriun-status">
              Iriun phone camera found: {iriunCamera.label}. It is showing in
              the preview.
            </p>
          ) : (
            <>
              <p className="text-sm text-[var(--text-secondary)]">
                No Iriun phone camera found yet. To connect:
              </p>
              <ol className="list-decimal pl-5 text-sm text-[var(--text-secondary)]">
                <li>
                  Install Iriun Webcam on your phone (from its app store) and on
                  this computer (from{' '}
                  <a
                    href="https://iriun.com"
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >
                    iriun.com
                  </a>
                  ), and open both.
                </li>
                <li>Plug the phone into this computer with a USB cable (best connection, and it charges the phone). Being on the same Wi-Fi network as this computer also works.</li>
                <li>Your phone camera then appears here on its own — no reload needed. If it has not appeared after a few seconds, click Check again.</li>
              </ol>
              <button
                type="button"
                data-testid="iriun-recheck-btn"
                onClick={onRecheckDevices}
                className="self-start rounded-lg bg-[var(--accent-teal)] px-3 py-2 text-sm font-semibold text-black"
              >
                Check again
              </button>
            </>
          )}
        </div>
      )}

      {sourceNote && <p className="text-sm text-[var(--text-secondary)]">{sourceNote}</p>}
    </section>
  );
}
