import { useCallback, useEffect, useRef, useState } from 'react';
import type { PhoneStatusPacket } from '../types/clickrec';
import { openPhoneRearCamera, stopStream } from '../sources/cameraSources';
import { PhoneClientSession } from '../webrtc/signaling';
import { parsePhoneConnectUrl } from '../webrtc/qrCodec';
import { WakeLockManager } from '../utils/wakeLock';
import { formatElapsedMmSs } from './ClassroomFeedbackHud';

type FacingMode = 'environment' | 'user';

export function PhoneCameraView() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef<PhoneClientSession | null>(null);
  const wakeLockRef = useRef<WakeLockManager | null>(null);
  const facingRef = useRef<FacingMode>('environment');

  const [facing, setFacing] = useState<FacingMode>('environment');
  const [statusPacket, setStatusPacket] = useState<PhoneStatusPacket | null>(null);
  const [connected, setConnected] = useState(false);
  const [baseStatus, setBaseStatus] = useState('Waiting to be connected');
  const [cameraError, setCameraError] = useState<string | null>(null);

  const getSession = useCallback((): PhoneClientSession => {
    if (!sessionRef.current) {
      const session = new PhoneClientSession();
      session.onStatus((packet) => {
        setStatusPacket(packet);
        setConnected(true);
      });
      session.onConnectionState((state) => {
        if (state === 'connected') {
          setConnected(true);
          setBaseStatus('Connected');
        } else if (state === 'connecting' || state === 'waiting') {
          setBaseStatus('Connecting');
        } else if (state === 'error') {
          setBaseStatus('Waiting to be connected');
        }
      });
      sessionRef.current = session;
    }
    return sessionRef.current;
  }, []);

  const attachStream = useCallback((stream: MediaStream) => {
    streamRef.current = stream;
    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
      video.play().catch(() => {
        // Autoplay is permitted for muted playsInline video; ignore transient errors.
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const parsed = parsePhoneConnectUrl(window.location.href);
    const wakeLock = new WakeLockManager();
    wakeLockRef.current = wakeLock;
    void wakeLock.acquire();

    const start = async () => {
      try {
        const stream = await openPhoneRearCamera('environment', false);
        if (cancelled) {
          stopStream(stream);
          return;
        }
        attachStream(stream);
        if (parsed.peerId) {
          setBaseStatus('Connecting');
          try {
            await getSession().connectPeerJs(
              parsed.peerId,
              stream,
              parsed.customServer,
            );
            if (!cancelled) {
              setConnected(true);
              setBaseStatus('Connected');
            }
          } catch {
            if (!cancelled) setBaseStatus('Waiting to be connected');
          }
        }
      } catch (err) {
        if (!cancelled) {
          setCameraError(
            err instanceof Error
              ? `Camera error: ${err.message}`
              : 'Camera error: unable to open the phone camera.',
          );
        }
      }
    };
    void start();

    return () => {
      cancelled = true;
      stopStream(streamRef.current);
      streamRef.current = null;
      sessionRef.current?.dispose();
      sessionRef.current = null;
      void wakeLock.release();
    };
  }, [attachStream, getSession]);

  const flipCamera = async () => {
    const next: FacingMode = facingRef.current === 'environment' ? 'user' : 'environment';
    facingRef.current = next;
    setFacing(next);
    try {
      const stream = await openPhoneRearCamera(next, false);
      const old = streamRef.current;
      attachStream(stream);
      stopStream(old);
      await getSession().replaceStream(stream);
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? `Camera error: ${err.message}`
          : 'Camera error: unable to flip the camera.',
      );
    }
  };

  const recording = statusPacket?.recording === true;
  const statusText = recording
    ? 'RECORDING'
    : statusPacket || connected
      ? 'Connected — Standby'
      : baseStatus;

  return (
    <main className="flex min-h-dvh flex-col bg-black text-[var(--text-primary)]">
      <div className="relative flex-1">
        <video
          ref={videoRef}
          data-testid="phone-video"
          autoPlay
          playsInline
          muted
          className="absolute inset-0 h-full w-full object-cover"
        />
        {recording && (
          <div className="phone-tally-border">
            <div className="rec-hud-pill fixed left-1/2 top-5 flex -translate-x-1/2 items-center gap-3 rounded-2xl px-5 py-2">
              <span className="text-xl font-extrabold text-[var(--rec-red)]">REC</span>
              <span className="mono-num text-2xl font-bold">
                {formatElapsedMmSs(statusPacket?.elapsedMs ?? 0)}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3 p-4">
        <p data-testid="phone-status" className="text-center text-lg font-semibold">
          {statusText}
        </p>
        {cameraError && (
          <div role="alert" className="rounded-lg bg-[var(--rec-red-dim)] px-3 py-2 text-sm">
            {cameraError}
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-2">
          <button
            type="button"
            data-testid="phone-flip-btn"
            onClick={() => void flipCamera()}
            className="rounded-lg bg-[var(--bg-elevated)] px-4 py-2 text-sm font-semibold"
          >
            Flip Camera ({facing === 'environment' ? 'Rear' : 'Front'})
          </button>
        </div>
      </div>
    </main>
  );
}
