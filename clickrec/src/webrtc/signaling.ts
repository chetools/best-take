import Peer, {
  type DataConnection,
  type MediaConnection,
  type PeerOptions,
} from 'peerjs';
import type {
  CustomPeerServerConfig,
  PeerConnectionStatus,
  PhoneStatusPacket,
} from '../types/clickrec';
import { decodeSdpPayload, encodeSdpPayload } from './qrCodec';

export type PhoneConnectionState = PeerConnectionStatus;
export type PeerServerConfig = CustomPeerServerConfig;

export const CONTROL_CHANNEL_LABEL = 'clickrec-ctrl';
export const DEFAULT_ICE_GATHER_TIMEOUT_MS = 2500;
export const PEER_OPEN_TIMEOUT_MS = 15000;
export const PEER_RECONNECT_TIMEOUT_MS = 5000;

export const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

type ConnectionStateListener = (state: PeerConnectionStatus, detail?: string) => void;
type RemoteStreamListener = (stream: MediaStream | null) => void;
type StatusListener = (packet: PhoneStatusPacket) => void;

function buildPeerOptions(customServer?: CustomPeerServerConfig): PeerOptions {
  const options: PeerOptions = {
    config: {
      iceServers: DEFAULT_STUN_SERVERS,
    },
    debug: 1,
  };

  if (customServer?.host && customServer.host.trim().length > 0) {
    options.host = customServer.host.trim();
    if (customServer.port !== undefined && Number.isFinite(customServer.port)) {
      options.port = customServer.port;
    }
    if (customServer.path && customServer.path.trim().length > 0) {
      options.path = customServer.path.trim();
    }
    if (customServer.secure !== undefined) {
      options.secure = customServer.secure;
    }
  }

  return options;
}

function assertRtcPeerConnection(): void {
  if (typeof RTCPeerConnection !== 'function') {
    throw new Error('RTCPeerConnection is not supported in this browser.');
  }
}

function formatPeerError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { type?: unknown; message?: unknown };
    const type = typeof rec.type === 'string' ? rec.type : '';
    const message = typeof rec.message === 'string' ? rec.message : '';
    if (type && message) {
      return `${type}: ${message}`;
    }
    if (message) {
      return message;
    }
    if (type) {
      return `PeerJS error (${type})`;
    }
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'WebRTC signaling error';
}

/**
 * Validates and normalizes an incoming DataChannel / PeerJS status payload.
 */
export function parsePhoneStatusPacket(raw: unknown): PhoneStatusPacket | null {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  const obj = candidate as Record<string, unknown>;
  if (obj.type !== 'status') {
    return null;
  }
  if (typeof obj.recording !== 'boolean' || typeof obj.armed !== 'boolean') {
    return null;
  }
  if (obj.mode !== 'manual') {
    return null;
  }
  if (
    typeof obj.elapsedMs !== 'number' ||
    !Number.isFinite(obj.elapsedMs) ||
    typeof obj.clipNumber !== 'number' ||
    !Number.isFinite(obj.clipNumber) ||
    typeof obj.markerCount !== 'number' ||
    !Number.isFinite(obj.markerCount) ||
    typeof obj.timestamp !== 'number' ||
    !Number.isFinite(obj.timestamp)
  ) {
    return null;
  }

  return {
    type: 'status',
    recording: obj.recording,
    armed: obj.armed,
    mode: obj.mode,
    elapsedMs: obj.elapsedMs,
    clipNumber: obj.clipNumber,
    markerCount: obj.markerCount,
    timestamp: obj.timestamp,
  };
}

function waitForIceGatheringComplete(
  pc: RTCPeerConnection,
  timeoutMs: number,
  activeCancels: Set<() => void>,
): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let finished = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      activeCancels.delete(finish);
      resolve();
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };

    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);

    activeCancels.add(finish);
    timeoutHandle = setTimeout(finish, timeoutMs);
  });
}

function runAndClearCancels(cancels: Set<() => void>): void {
  for (const cancel of Array.from(cancels)) {
    try {
      cancel();
    } catch {
      // Ignore cancellation errors during teardown.
    }
  }
  cancels.clear();
}

function safeCloseDataChannel(dc: RTCDataChannel): void {
  dc.onopen = null;
  dc.onmessage = null;
  dc.onclose = null;
  try {
    dc.close();
  } catch {
    // Ignore close errors during teardown.
  }
}

function safeClosePeerConnection(pc: RTCPeerConnection): void {
  pc.ontrack = null;
  pc.ondatachannel = null;
  pc.onconnectionstatechange = null;
  pc.oniceconnectionstatechange = null;
  try {
    pc.close();
  } catch {
    // Ignore close errors during teardown.
  }
}

/**
 * Desktop Studio host session that receives the phone's secondary camera stream
 * via either PeerJS signaling or serverless Manual QR SDP exchange, and pushes
 * live `PhoneStatusPacket` updates over the `clickrec-ctrl` DataChannel.
 */
export class PhoneHostSession {
  private disposed = false;
  private state: PeerConnectionStatus = 'idle';
  private lastError: string | null = null;
  private peerId: string | null = null;

  private peer: Peer | null = null;
  private mediaConn: MediaConnection | null = null;
  private dataConn: DataConnection | null = null;

  private manualPc: RTCPeerConnection | null = null;
  private manualDataChannel: RTCDataChannel | null = null;
  private manualRemoteStream: MediaStream | null = null;

  private activeRemoteStream: MediaStream | null = null;
  private lastStatusPacket: PhoneStatusPacket | null = null;

  private readonly remoteStreamListeners = new Set<RemoteStreamListener>();
  private readonly connectionStateListeners = new Set<ConnectionStateListener>();
  private readonly activeCancels = new Set<() => void>();
  private sessionNonce = 0;

  getState(): PeerConnectionStatus {
    return this.state;
  }

  getPeerId(): string | null {
    return this.peerId;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  onRemoteStream(cb: RemoteStreamListener): () => void {
    this.remoteStreamListeners.add(cb);
    return () => {
      this.remoteStreamListeners.delete(cb);
    };
  }

  onConnectionState(cb: ConnectionStateListener): () => void {
    this.connectionStateListeners.add(cb);
    return () => {
      this.connectionStateListeners.delete(cb);
    };
  }

  /**
   * Connects to PeerJS signaling (public cloud or optional custom PeerServer),
   * resolves with the host Peer ID for QR encoding, and waits for phone calls.
   */
  async startPeerJs(
    customServer?: CustomPeerServerConfig,
    peerId?: string,
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }

    const nonce = this.resetTransports();
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while starting PeerJS.',
      );
    }
    this.setState('connecting');
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while starting PeerJS.',
      );
    }

    let peer: Peer;
    try {
      const options = buildPeerOptions(customServer);
      const explicitId = typeof peerId === 'string' ? peerId.trim() : '';
      peer = explicitId ? new Peer(explicitId, options) : new Peer(options);
    } catch (err) {
      const msg = formatPeerError(err);
      if (!this.disposed && this.sessionNonce === nonce) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', msg);
        }
      }
      throw err instanceof Error ? err : new Error(msg);
    }
    if (this.disposed || this.sessionNonce !== nonce) {
      try {
        peer.destroy();
      } catch {
        // Ignore destroy error on disposed/superseded peer.
      }
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while starting PeerJS.',
      );
    }
    this.peer = peer;

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let openTimeout: ReturnType<typeof setTimeout> | null = null;

      const clearOpenTimer = () => {
        if (openTimeout !== null) {
          clearTimeout(openTimeout);
          openTimeout = null;
        }
        this.activeCancels.delete(cancelOpen);
      };

      const failBeforeOpen = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearOpenTimer();
        reject(err);
      };

      const cancelOpen = () => {
        failBeforeOpen(new Error('PeerJS host startup canceled.'));
      };
      this.activeCancels.add(cancelOpen);

      openTimeout = setTimeout(() => {
        if (settled || this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error('PeerJS host startup canceled.'));
          return;
        }
        settled = true;
        clearOpenTimer();
        const msg = 'Timed out connecting to PeerJS signaling server.';
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', msg);
        }
        reject(new Error(msg));
      }, PEER_OPEN_TIMEOUT_MS);

      peer.on('open', (id: string) => {
        if (settled || this.disposed || this.sessionNonce !== nonce) {
          if (!settled) {
            failBeforeOpen(new Error('PhoneHostSession was reset before PeerJS opened.'));
          }
          return;
        }
        settled = true;
        clearOpenTimer();
        this.peerId = id;
        this.setState('waiting');
        if (this.disposed || this.sessionNonce !== nonce) {
          if (this.peer === peer) {
            this.peer = null;
            try {
              peer.destroy();
            } catch {
              // Ignore destroy error on disposed/superseded peer.
            }
          }
          if (this.peerId === id) {
            this.peerId = null;
          }
          reject(
            new Error(
              this.disposed
                ? 'PhoneHostSession has been disposed.'
                : 'PhoneHostSession was reset while opening PeerJS.',
            ),
          );
          return;
        }
        resolve(id);
      });

      peer.on('call', (call: MediaConnection) => {
        if (this.disposed || this.sessionNonce !== nonce) {
          try {
            call.close();
          } catch {
            // Ignore close error on stale call.
          }
          return;
        }

        const prevCall = this.mediaConn;
        this.mediaConn = call;
        if (prevCall && prevCall !== call) {
          try {
            prevCall.close();
          } catch {
            // Ignore previous call close error.
          }
        }

        if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
          try {
            call.close();
          } catch {
            // Ignore close error on superseded call.
          }
          return;
        }

        this.setState('connecting');
        if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
          try {
            call.close();
          } catch {
            // Ignore close error on superseded call.
          }
          return;
        }

        call.on('stream', (remoteStream: MediaStream) => {
          if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
            return;
          }
          this.setState('connected');
          if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
            return;
          }
          this.emitRemoteStream(remoteStream);
        });

        call.on('iceStateChanged', (iceState: RTCIceConnectionState) => {
          if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
            return;
          }
          if (iceState === 'connected' || iceState === 'completed') {
            this.setState('connected');
          } else if (iceState === 'failed') {
            this.setState('error', 'WebRTC ICE connection failed.');
          } else if (iceState === 'disconnected' || iceState === 'closed') {
            this.setState('disconnected');
          }
        });

        call.on('close', () => {
          if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
            return;
          }
          this.mediaConn = null;
          this.emitRemoteStream(null);
          if (this.disposed || this.sessionNonce !== nonce) {
            return;
          }
          this.setState('disconnected');
        });

        call.on('error', (err) => {
          if (this.disposed || this.sessionNonce !== nonce || this.mediaConn !== call) {
            return;
          }
          this.setState('error', formatPeerError(err));
        });

        try {
          call.answer();
        } catch (err) {
          if (!this.disposed && this.sessionNonce === nonce && this.mediaConn === call) {
            this.setState('error', formatPeerError(err));
          }
        }
      });

      peer.on('connection', (conn: DataConnection) => {
        if (this.disposed || this.sessionNonce !== nonce) {
          try {
            conn.close();
          } catch {
            // Ignore close error on stale connection.
          }
          return;
        }

        if (conn.label && conn.label !== CONTROL_CHANNEL_LABEL) {
          return;
        }

        const prevDataConn = this.dataConn;
        this.dataConn = conn;
        if (prevDataConn && prevDataConn !== conn) {
          try {
            prevDataConn.close();
          } catch {
            // Ignore previous data channel close error.
          }
        }

        if (this.disposed || this.sessionNonce !== nonce || this.dataConn !== conn) {
          try {
            conn.close();
          } catch {
            // Ignore close error on superseded data connection.
          }
          return;
        }

        const flushStatus = () => {
          if (this.disposed || this.sessionNonce !== nonce || this.dataConn !== conn) {
            return;
          }
          if (this.lastStatusPacket) {
            this.sendStatus(this.lastStatusPacket);
          }
        };

        conn.on('close', () => {
          if (this.disposed || this.sessionNonce !== nonce) {
            return;
          }
          if (this.dataConn === conn) {
            this.dataConn = null;
          }
        });

        conn.on('error', () => {
          // Keep media stream alive even if control channel experiences transient errors.
        });

        if (conn.open) {
          flushStatus();
        } else {
          conn.on('open', flushStatus);
        }
      });

      peer.on('disconnected', () => {
        if (this.disposed || this.sessionNonce !== nonce) {
          return;
        }
        // Signaling drop does not necessarily drop an established P2P WebRTC stream.
        if (this.state !== 'connected') {
          this.setState('disconnected', 'Signaling server disconnected.');
        }
      });

      peer.on('close', () => {
        if (this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error('PeerJS host closed before opening.'));
          return;
        }
        if (!settled) {
          settled = true;
          clearOpenTimer();
          const resetNonce = this.resetTransports();
          if (!this.disposed && this.sessionNonce === resetNonce && this.state !== 'idle') {
            this.setState('disconnected');
          }
          reject(new Error('PeerJS host connection closed.'));
          return;
        }
        if (this.state !== 'idle') {
          this.setState('disconnected');
        }
      });

      peer.on('error', (err) => {
        if (this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error(formatPeerError(err)));
          return;
        }
        const message = formatPeerError(err);
        if (!settled) {
          settled = true;
          clearOpenTimer();
          const resetNonce = this.resetTransports();
          if (!this.disposed && this.sessionNonce === resetNonce) {
            this.setState('error', message);
          }
          reject(new Error(message));
          return;
        }
        if (this.state !== 'connected' || !this.mediaConn) {
          this.setState('error', message);
        }
      });
    });
  }

  /**
   * Creates a serverless non-trickle WebRTC SDP offer (waiting up to 2.5 s for
   * ICE gathering) and returns it encoded via `encodeSdpPayload('offer', sdp)`.
   */
  async createManualOffer(): Promise<string> {
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }
    assertRtcPeerConnection();

    const nonce = this.resetTransports();
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while creating manual offer.',
      );
    }
    this.setState('connecting');
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while creating manual offer.',
      );
    }

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: DEFAULT_STUN_SERVERS });
    } catch (err) {
      if (!this.disposed && this.sessionNonce === nonce) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', formatPeerError(err));
        }
      }
      throw err;
    }
    if (this.disposed || this.sessionNonce !== nonce) {
      safeClosePeerConnection(pc);
      throw new Error(
        this.disposed
          ? 'PhoneHostSession has been disposed.'
          : 'PhoneHostSession was reset while creating manual offer.',
      );
    }
    this.manualPc = pc;

    let dc: RTCDataChannel | null = null;
    try {
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });

      const channel = pc.createDataChannel(CONTROL_CHANNEL_LABEL, { ordered: true });
      dc = channel;
      this.manualDataChannel = channel;

      channel.onopen = () => {
        if (this.disposed || this.sessionNonce !== nonce || this.manualDataChannel !== channel) {
          return;
        }
        if (this.lastStatusPacket) {
          this.sendStatus(this.lastStatusPacket);
        }
      };

      channel.onclose = () => {
        if (this.disposed || this.sessionNonce !== nonce) {
          return;
        }
        if (this.manualDataChannel === channel) {
          this.manualDataChannel = null;
        }
      };

      pc.ontrack = (event: RTCTrackEvent) => {
        if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
          return;
        }
        const incoming = event.streams[0];
        if (incoming) {
          this.manualRemoteStream = incoming;
        } else {
          if (!this.manualRemoteStream) {
            this.manualRemoteStream = new MediaStream();
          }
          if (!this.manualRemoteStream.getTracks().includes(event.track)) {
            this.manualRemoteStream.addTrack(event.track);
          }
        }
        this.emitRemoteStream(this.manualRemoteStream);
      };

      const handlePeerStateChange = () => {
        if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
          return;
        }
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (connState === 'failed' || iceState === 'failed') {
          this.setState('error', 'Manual WebRTC connection failed.');
        } else if (connState === 'closed' || iceState === 'closed') {
          this.emitRemoteStream(null);
          if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
            return;
          }
          this.setState('disconnected');
        } else if (connState === 'disconnected' || iceState === 'disconnected') {
          this.setState('disconnected');
        } else if (
          connState === 'connected' ||
          iceState === 'connected' ||
          iceState === 'completed'
        ) {
          this.setState('connected');
        }
      };

      pc.onconnectionstatechange = handlePeerStateChange;
      pc.oniceconnectionstatechange = handlePeerStateChange;

      const offer = await pc.createOffer();
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneHostSession was reset while creating manual offer.');
      }

      await pc.setLocalDescription(offer);
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneHostSession was reset while setting local description.');
      }

      await waitForIceGatheringComplete(pc, DEFAULT_ICE_GATHER_TIMEOUT_MS, this.activeCancels);
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneHostSession was reset while gathering ICE candidates.');
      }

      const localSdp = pc.localDescription?.sdp;
      if (!localSdp) {
        throw new Error('Failed to produce local WebRTC SDP offer.');
      }

      const encoded = await encodeSdpPayload('offer', localSdp);
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneHostSession was reset while encoding manual offer.');
      }

      this.setState('waiting');
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error(
          this.disposed
            ? 'PhoneHostSession has been disposed.'
            : 'PhoneHostSession was reset while finalizing manual offer.',
        );
      }
      return encoded;
    } catch (err) {
      if (!this.disposed && this.sessionNonce === nonce && this.manualPc === pc) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', formatPeerError(err));
        }
      } else {
        if (dc) {
          safeCloseDataChannel(dc);
        }
        safeClosePeerConnection(pc);
      }
      throw err;
    }
  }

  /**
   * Completes the manual QR SDP handshake by applying the phone's encoded answer.
   */
  async acceptManualAnswer(encoded: string): Promise<void> {
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }
    const pc = this.manualPc;
    if (!pc) {
      throw new Error('No pending manual offer. Call createManualOffer() first.');
    }
    const nonce = this.sessionNonce;

    const payload = await decodeSdpPayload(encoded);
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }
    if (this.sessionNonce !== nonce || this.manualPc !== pc) {
      throw new Error('PhoneHostSession was reset while decoding manual answer.');
    }
    if (payload.type !== 'answer') {
      throw new Error('Expected an SDP answer payload, but received an offer.');
    }

    this.setState('connecting');
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }
    if (this.sessionNonce !== nonce || this.manualPc !== pc) {
      throw new Error('PhoneHostSession was reset while applying manual answer.');
    }

    try {
      await pc.setRemoteDescription({
        type: 'answer',
        sdp: payload.sdp,
      });
    } catch (err) {
      if (!this.disposed && this.sessionNonce === nonce && this.manualPc === pc) {
        this.setState('error', formatPeerError(err));
      }
      throw err;
    }

    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }
    if (this.sessionNonce !== nonce || this.manualPc !== pc) {
      throw new Error('PhoneHostSession was reset while applying manual answer.');
    }
  }

  /**
   * Sends a live classroom recording status update to the phone over whichever
   * `clickrec-ctrl` DataChannel transport (PeerJS or manual RTCDataChannel) is open.
   */
  sendStatus(packet: PhoneStatusPacket): void {
    this.lastStatusPacket = { ...packet };
    if (this.disposed) {
      return;
    }

    const serialized = JSON.stringify(packet);

    if (this.dataConn && this.dataConn.open) {
      try {
        this.dataConn.send(serialized);
      } catch {
        // Ignore transient PeerJS DataConnection send errors.
      }
    }

    if (this.manualDataChannel && this.manualDataChannel.readyState === 'open') {
      try {
        this.manualDataChannel.send(serialized);
      } catch {
        // Ignore transient RTCDataChannel send errors.
      }
    }
  }

  /**
   * Ensures a PeerJS signaling ID is open so a QR code can pair (or switch)
   * phones without dropping an active WebRTC media call.
   */
  async ensurePeerJsForPairing(
    customServer?: CustomPeerServerConfig,
  ): Promise<{ peerId: string; reused: boolean }> {
    if (this.disposed) {
      throw new Error('PhoneHostSession has been disposed.');
    }

    if (this.peer && !this.peer.destroyed && !this.peer.disconnected && this.peerId) {
      if (this.state !== 'connected') {
        this.setState('waiting');
      }
      return { peerId: this.peerId, reused: true };
    }

    if (
      this.peer &&
      !this.peer.destroyed &&
      this.peer.disconnected &&
      this.peerId &&
      this.state === 'connected' &&
      this.mediaConn
    ) {
      const peer = this.peer;
      const peerId = this.peerId;
      const nonce = this.sessionNonce;
      return new Promise<{ peerId: string; reused: boolean }>((resolve, reject) => {
        let settled = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
          if (reconnectTimer !== null) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          this.activeCancels.delete(onCancel);
          if (typeof peer.off === 'function') {
            peer.off('open', onOpen);
            peer.off('error', onError);
            peer.off('close', onClose);
          }
        };

        const failWithoutReset = (err: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(err);
        };

        const onCancel = () => {
          failWithoutReset(new Error('PeerJS signaling reconnect canceled.'));
        };

        const onOpen = () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          if (this.disposed || this.sessionNonce !== nonce) {
            reject(
              new Error(
                this.disposed
                  ? 'PhoneHostSession has been disposed.'
                  : 'PhoneHostSession was reset while reconnecting PeerJS.',
              ),
            );
            return;
          }
          resolve({ peerId, reused: true });
        };

        const onError = (err: unknown) => {
          if (settled) {
            return;
          }
          failWithoutReset(new Error(formatPeerError(err)));
        };

        const onClose = () => {
          if (settled) {
            return;
          }
          failWithoutReset(new Error('PeerJS signaling connection closed.'));
        };

        this.activeCancels.add(onCancel);
        reconnectTimer = setTimeout(() => {
          failWithoutReset(new Error('Timed out reconnecting PeerJS signaling server.'));
        }, PEER_RECONNECT_TIMEOUT_MS);

        peer.on('open', onOpen);
        peer.on('error', onError);
        peer.on('close', onClose);

        try {
          peer.reconnect();
        } catch (err) {
          failWithoutReset(
            err instanceof Error ? err : new Error(formatPeerError(err)),
          );
        }
      });
    }

    const peerId = await this.startPeerJs(customServer);
    return { peerId, reused: false };
  }

  /**
   * Disconnects the active phone session and clears the remote stream while
   * keeping listeners attached so a new session can be started later.
   */
  disconnect(): void {
    if (this.disposed) {
      return;
    }
    this.resetTransports();
    this.setState('idle');
  }

  /**
   * Idempotently closes all PeerJS/WebRTC transports, timers, and listeners.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.state = 'idle';
    this.lastError = null;
    this.lastStatusPacket = null;
    this.remoteStreamListeners.clear();
    this.connectionStateListeners.clear();
    this.resetTransports();
  }

  private setState(next: PeerConnectionStatus, detail?: string): void {
    if (this.disposed) {
      return;
    }
    this.state = next;
    this.lastError = next === 'error' ? (detail ?? 'WebRTC connection error') : null;
    for (const listener of Array.from(this.connectionStateListeners)) {
      if (this.disposed) {
        break;
      }
      try {
        listener(next, detail);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private emitRemoteStream(stream: MediaStream | null): void {
    if (this.disposed) {
      return;
    }
    this.activeRemoteStream = stream;
    for (const listener of Array.from(this.remoteStreamListeners)) {
      if (this.disposed) {
        break;
      }
      try {
        listener(stream);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private resetTransports(): number {
    this.sessionNonce += 1;
    const resetNonce = this.sessionNonce;
    runAndClearCancels(this.activeCancels);

    const dataConn = this.dataConn;
    this.dataConn = null;
    if (dataConn) {
      try {
        dataConn.close();
      } catch {
        // Ignore close errors.
      }
    }

    const mediaConn = this.mediaConn;
    this.mediaConn = null;
    if (mediaConn) {
      try {
        mediaConn.close();
      } catch {
        // Ignore close errors.
      }
    }

    const peer = this.peer;
    this.peer = null;
    this.peerId = null;
    if (peer) {
      try {
        peer.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }

    const manualDataChannel = this.manualDataChannel;
    this.manualDataChannel = null;
    if (manualDataChannel) {
      safeCloseDataChannel(manualDataChannel);
    }

    const manualPc = this.manualPc;
    this.manualPc = null;
    if (manualPc) {
      safeClosePeerConnection(manualPc);
    }

    this.manualRemoteStream = null;
    if (this.activeRemoteStream !== null) {
      this.activeRemoteStream = null;
      if (!this.disposed && this.sessionNonce === resetNonce) {
        this.emitRemoteStream(null);
      }
    }

    return resetNonce;
  }
}

/**
 * Phone Camera (`?mode=phone`) client session that streams the phone camera to
 * the Desktop Studio host via PeerJS or Manual QR SDP, supports seamless
 * camera-flip track replacement, and receives live `PhoneStatusPacket` updates.
 */
export class PhoneClientSession {
  private disposed = false;
  private state: PeerConnectionStatus = 'idle';
  private lastError: string | null = null;

  private peer: Peer | null = null;
  private mediaConn: MediaConnection | null = null;
  private dataConn: DataConnection | null = null;

  private manualPc: RTCPeerConnection | null = null;
  private manualDataChannel: RTCDataChannel | null = null;
  private currentStream: MediaStream | null = null;

  private readonly statusListeners = new Set<StatusListener>();
  private readonly connectionStateListeners = new Set<ConnectionStateListener>();
  private readonly activeCancels = new Set<() => void>();
  private sessionNonce = 0;
  private streamVersion = 0;

  getState(): PeerConnectionStatus {
    return this.state;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  onStatus(cb: StatusListener): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  onConnectionState(cb: ConnectionStateListener): () => void {
    this.connectionStateListeners.add(cb);
    return () => {
      this.connectionStateListeners.delete(cb);
    };
  }

  /**
   * Connects to the Desktop Studio host Peer ID, sending `stream` and opening
   * the `clickrec-ctrl` DataChannel for live recording status sync.
   */
  async connectPeerJs(
    hostPeerId: string,
    stream: MediaStream,
    customServer?: CustomPeerServerConfig,
  ): Promise<void> {
    if (this.disposed) {
      throw new Error('PhoneClientSession has been disposed.');
    }

    const targetPeerId = hostPeerId.trim();
    if (!targetPeerId) {
      throw new Error('Host Peer ID must be a non-empty string.');
    }

    const startStreamVersion = this.streamVersion;
    const nonce = this.resetTransports();
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while connecting to PeerJS.',
      );
    }
    if (this.streamVersion === startStreamVersion) {
      this.currentStream = stream;
    }
    this.setState('connecting');
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while connecting to PeerJS.',
      );
    }

    let peer: Peer;
    try {
      peer = new Peer(buildPeerOptions(customServer));
    } catch (err) {
      const msg = formatPeerError(err);
      if (!this.disposed && this.sessionNonce === nonce) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', msg);
        }
      }
      throw err instanceof Error ? err : new Error(msg);
    }
    if (this.disposed || this.sessionNonce !== nonce) {
      try {
        peer.destroy();
      } catch {
        // Ignore destroy error on disposed/superseded peer.
      }
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while connecting to PeerJS.',
      );
    }
    this.peer = peer;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let openTimeout: ReturnType<typeof setTimeout> | null = null;

      const clearOpenTimer = () => {
        if (openTimeout !== null) {
          clearTimeout(openTimeout);
          openTimeout = null;
        }
        this.activeCancels.delete(cancelOpen);
      };

      const failBeforeOpen = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearOpenTimer();
        reject(err);
      };

      const cancelOpen = () => {
        failBeforeOpen(new Error('PeerJS client startup canceled.'));
      };
      this.activeCancels.add(cancelOpen);

      openTimeout = setTimeout(() => {
        if (settled || this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error('PeerJS client startup canceled.'));
          return;
        }
        settled = true;
        clearOpenTimer();
        const msg = 'Timed out connecting to PeerJS signaling server.';
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', msg);
        }
        reject(new Error(msg));
      }, PEER_OPEN_TIMEOUT_MS);

      peer.on('open', () => {
        if (settled || this.disposed || this.sessionNonce !== nonce) {
          if (!settled) {
            failBeforeOpen(new Error('PhoneClientSession was reset before PeerJS opened.'));
          }
          return;
        }

        let mediaConn: MediaConnection | undefined;
        let dataConn: DataConnection | undefined;
        try {
          const activeStream = this.currentStream ?? stream;
          mediaConn = peer.call(targetPeerId, activeStream);
          if (!mediaConn) {
            throw new Error('PeerJS failed to create media or control connection.');
          }
          if (this.disposed || this.sessionNonce !== nonce) {
            try {
              mediaConn.close();
            } catch {
              // Ignore close error on superseded media connection.
            }
            failBeforeOpen(new Error('PhoneClientSession was reset before PeerJS opened.'));
            return;
          }
          this.mediaConn = mediaConn;

          dataConn = peer.connect(targetPeerId, {
            label: CONTROL_CHANNEL_LABEL,
            serialization: 'json',
            reliable: true,
          });
          if (!dataConn) {
            throw new Error('PeerJS failed to create media or control connection.');
          }
          if (this.disposed || this.sessionNonce !== nonce) {
            try {
              dataConn.close();
            } catch {
              // Ignore close error on superseded data connection.
            }
            failBeforeOpen(new Error('PhoneClientSession was reset before PeerJS opened.'));
            return;
          }
          this.dataConn = dataConn;

          const activeMediaConn = mediaConn;
          const activeDataConn = dataConn;

          activeMediaConn.on('iceStateChanged', (iceState: RTCIceConnectionState) => {
            if (
              this.disposed ||
              this.sessionNonce !== nonce ||
              this.mediaConn !== activeMediaConn
            ) {
              return;
            }
            if (iceState === 'connected' || iceState === 'completed') {
              this.setState('connected');
            } else if (iceState === 'failed') {
              this.setState('error', 'WebRTC ICE connection failed.');
            } else if (iceState === 'disconnected' || iceState === 'closed') {
              this.setState('disconnected');
            }
          });

          activeMediaConn.on('close', () => {
            if (
              this.disposed ||
              this.sessionNonce !== nonce ||
              this.mediaConn !== activeMediaConn
            ) {
              return;
            }
            this.mediaConn = null;
            this.setState('disconnected');
          });

          activeMediaConn.on('error', (err) => {
            if (
              this.disposed ||
              this.sessionNonce !== nonce ||
              this.mediaConn !== activeMediaConn
            ) {
              return;
            }
            this.setState('error', formatPeerError(err));
          });

          activeDataConn.on('data', (raw: unknown) => {
            if (
              this.disposed ||
              this.sessionNonce !== nonce ||
              this.dataConn !== activeDataConn
            ) {
              return;
            }
            this.handleIncomingStatus(raw);
          });

          activeDataConn.on('close', () => {
            if (this.disposed || this.sessionNonce !== nonce) {
              return;
            }
            if (this.dataConn === activeDataConn) {
              this.dataConn = null;
            }
          });

          activeDataConn.on('error', (err) => {
            if (
              this.disposed ||
              this.sessionNonce !== nonce ||
              this.dataConn !== activeDataConn
            ) {
              return;
            }
            if (this.state !== 'connected') {
              this.setState('error', formatPeerError(err));
            }
          });

          if (!activeDataConn.open) {
            activeDataConn.on('open', () => {
              if (
                this.disposed ||
                this.sessionNonce !== nonce ||
                this.dataConn !== activeDataConn
              ) {
                return;
              }
              this.setState('connected');
            });
          }
        } catch (err) {
          const msg = formatPeerError(err);
          const error = err instanceof Error ? err : new Error(msg);
          clearOpenTimer();
          if (mediaConn && this.mediaConn !== mediaConn) {
            try {
              mediaConn.close();
            } catch {
              // Ignore partial media connection close error.
            }
          }
          if (dataConn && this.dataConn !== dataConn) {
            try {
              dataConn.close();
            } catch {
              // Ignore partial data connection close error.
            }
          }
          if (!this.disposed && this.sessionNonce === nonce) {
            const resetNonce = this.resetTransports();
            if (!this.disposed && this.sessionNonce === resetNonce) {
              this.setState('error', msg);
            }
          } else {
            try {
              peer.destroy();
            } catch {
              // Ignore destroy error on disposed/superseded peer.
            }
          }
          failBeforeOpen(error);
          return;
        }

        if (settled || this.disposed || this.sessionNonce !== nonce) {
          if (mediaConn && this.mediaConn !== mediaConn) {
            try {
              mediaConn.close();
            } catch {
              // Ignore close error on superseded media connection.
            }
          }
          if (dataConn && this.dataConn !== dataConn) {
            try {
              dataConn.close();
            } catch {
              // Ignore close error on superseded data connection.
            }
          }
          if (!settled) {
            failBeforeOpen(new Error('PhoneClientSession was reset before PeerJS opened.'));
          }
          return;
        }

        settled = true;
        clearOpenTimer();
        if (dataConn.open) {
          this.setState('connected');
          if (this.disposed || this.sessionNonce !== nonce) {
            reject(
              new Error(
                this.disposed
                  ? 'PhoneClientSession has been disposed.'
                  : 'PhoneClientSession was reset while opening PeerJS.',
              ),
            );
            return;
          }
        }
        resolve();
      });

      peer.on('disconnected', () => {
        if (this.disposed || this.sessionNonce !== nonce) {
          return;
        }
        if (this.state !== 'connected') {
          this.setState('disconnected', 'Signaling server disconnected.');
        }
      });

      peer.on('close', () => {
        if (this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error('PeerJS client closed before opening.'));
          return;
        }
        if (!settled) {
          settled = true;
          clearOpenTimer();
          const resetNonce = this.resetTransports();
          if (!this.disposed && this.sessionNonce === resetNonce && this.state !== 'idle') {
            this.setState('disconnected');
          }
          reject(new Error('PeerJS client connection closed.'));
          return;
        }
        if (this.state !== 'idle') {
          this.setState('disconnected');
        }
      });

      peer.on('error', (err) => {
        if (this.disposed || this.sessionNonce !== nonce) {
          failBeforeOpen(new Error(formatPeerError(err)));
          return;
        }
        const message = formatPeerError(err);
        if (!settled) {
          settled = true;
          clearOpenTimer();
          const resetNonce = this.resetTransports();
          if (!this.disposed && this.sessionNonce === resetNonce) {
            this.setState('error', message);
          }
          reject(new Error(message));
          return;
        }
        this.setState('error', message);
      });
    });
  }

  /**
   * Accepts a host's encoded manual QR SDP offer, attaches `stream`, gathers
   * non-trickle ICE candidates (up to 2.5 s), and returns the encoded answer.
   */
  async acceptManualOfferAndCreateAnswer(
    encoded: string,
    stream: MediaStream,
  ): Promise<string> {
    if (this.disposed) {
      throw new Error('PhoneClientSession has been disposed.');
    }
    assertRtcPeerConnection();

    const preNonce = this.sessionNonce;
    const startStreamVersion = this.streamVersion;
    const payload = await decodeSdpPayload(encoded);
    if (this.disposed) {
      throw new Error('PhoneClientSession has been disposed.');
    }
    if (this.sessionNonce !== preNonce) {
      throw new Error('PhoneClientSession was reset while decoding manual offer.');
    }
    if (payload.type !== 'offer') {
      throw new Error('Expected an SDP offer payload, but received an answer.');
    }

    const nonce = this.resetTransports();
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while accepting manual offer.',
      );
    }
    if (this.streamVersion === startStreamVersion) {
      this.currentStream = stream;
    }
    this.setState('connecting');
    if (this.disposed || this.sessionNonce !== nonce) {
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while accepting manual offer.',
      );
    }

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: DEFAULT_STUN_SERVERS });
    } catch (err) {
      if (!this.disposed && this.sessionNonce === nonce) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', formatPeerError(err));
        }
      }
      throw err;
    }
    if (this.disposed || this.sessionNonce !== nonce) {
      safeClosePeerConnection(pc);
      throw new Error(
        this.disposed
          ? 'PhoneClientSession has been disposed.'
          : 'PhoneClientSession was reset while accepting manual offer.',
      );
    }
    this.manualPc = pc;

    let manualDc: RTCDataChannel | null = null;
    try {
      pc.ondatachannel = (event: RTCDataChannelEvent) => {
        if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
          return;
        }
        const dc = event.channel;
        if (dc.label && dc.label !== CONTROL_CHANNEL_LABEL) {
          return;
        }
        const prevDc = this.manualDataChannel;
        this.manualDataChannel = dc;
        manualDc = dc;
        if (prevDc && prevDc !== dc) {
          safeCloseDataChannel(prevDc);
        }
        if (this.disposed || this.sessionNonce !== nonce || this.manualDataChannel !== dc) {
          safeCloseDataChannel(dc);
          return;
        }

        dc.onopen = () => {
          if (this.disposed || this.sessionNonce !== nonce || this.manualDataChannel !== dc) {
            return;
          }
          this.setState('connected');
        };

        dc.onmessage = (msgEvent: MessageEvent) => {
          if (this.disposed || this.sessionNonce !== nonce || this.manualDataChannel !== dc) {
            return;
          }
          this.handleIncomingStatus(msgEvent.data);
        };

        dc.onclose = () => {
          if (this.disposed || this.sessionNonce !== nonce) {
            return;
          }
          if (this.manualDataChannel === dc) {
            this.manualDataChannel = null;
          }
        };

        if (dc.readyState === 'open') {
          this.setState('connected');
        }
      };

      const handlePeerStateChange = () => {
        if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
          return;
        }
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (connState === 'failed' || iceState === 'failed') {
          this.setState('error', 'Manual WebRTC connection failed.');
        } else if (connState === 'closed' || iceState === 'closed') {
          this.setState('disconnected');
        } else if (connState === 'disconnected' || iceState === 'disconnected') {
          this.setState('disconnected');
        } else if (
          connState === 'connected' ||
          iceState === 'connected' ||
          iceState === 'completed'
        ) {
          this.setState('connected');
        }
      };

      pc.onconnectionstatechange = handlePeerStateChange;
      pc.oniceconnectionstatechange = handlePeerStateChange;

      await pc.setRemoteDescription({
        type: 'offer',
        sdp: payload.sdp,
      });

      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneClientSession was reset while applying remote offer.');
      }

      const activeStream = this.currentStream ?? stream;
      for (const track of activeStream.getTracks()) {
        pc.addTrack(track, activeStream);
      }

      const answer = await pc.createAnswer();
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneClientSession was reset while creating manual answer.');
      }

      await pc.setLocalDescription(answer);
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneClientSession was reset while setting local description.');
      }

      await waitForIceGatheringComplete(pc, DEFAULT_ICE_GATHER_TIMEOUT_MS, this.activeCancels);

      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneClientSession was reset while gathering ICE candidates.');
      }

      const localSdp = pc.localDescription?.sdp;
      if (!localSdp) {
        throw new Error('Failed to produce local WebRTC SDP answer.');
      }

      const encodedAnswer = await encodeSdpPayload('answer', localSdp);
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error('PhoneClientSession was reset while encoding manual answer.');
      }

      this.setState('waiting');
      if (this.disposed || this.sessionNonce !== nonce || this.manualPc !== pc) {
        throw new Error(
          this.disposed
            ? 'PhoneClientSession has been disposed.'
            : 'PhoneClientSession was reset while finalizing manual answer.',
        );
      }
      return encodedAnswer;
    } catch (err) {
      if (!this.disposed && this.sessionNonce === nonce && this.manualPc === pc) {
        const resetNonce = this.resetTransports();
        if (!this.disposed && this.sessionNonce === resetNonce) {
          this.setState('error', formatPeerError(err));
        }
      } else {
        if (manualDc) {
          safeCloseDataChannel(manualDc);
        }
        safeClosePeerConnection(pc);
      }
      throw err;
    }
  }

  /**
   * Seamlessly replaces outgoing video/audio tracks (e.g. front/back camera flip)
   * on the active PeerJS or manual RTCPeerConnection without dropping the call.
   */
  async replaceStream(stream: MediaStream): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.streamVersion += 1;
    this.currentStream = stream;
    const pc: RTCPeerConnection | null =
      this.manualPc ?? this.mediaConn?.peerConnection ?? null;
    if (!pc) {
      return;
    }

    const newVideoTrack = stream.getVideoTracks()[0] ?? null;
    const newAudioTrack = stream.getAudioTracks()[0] ?? null;
    const transceivers =
      typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];

    const replacements: Promise<void>[] = [];
    for (const sender of pc.getSenders()) {
      const transceiver = transceivers.find((t) => t.sender === sender);
      const kind = sender.track?.kind ?? transceiver?.receiver?.track?.kind;

      if (kind === 'video') {
        replacements.push(sender.replaceTrack(newVideoTrack));
      } else if (kind === 'audio') {
        replacements.push(sender.replaceTrack(newAudioTrack));
      }
    }

    await Promise.all(replacements);
  }

  getCurrentStream(): MediaStream | null {
    return this.currentStream;
  }

  /**
   * Idempotently closes all PeerJS/WebRTC transports, timers, and listeners.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.state = 'idle';
    this.lastError = null;
    this.currentStream = null;
    this.statusListeners.clear();
    this.connectionStateListeners.clear();
    this.resetTransports();
  }

  private setState(next: PeerConnectionStatus, detail?: string): void {
    if (this.disposed) {
      return;
    }
    this.state = next;
    this.lastError = next === 'error' ? (detail ?? 'WebRTC connection error') : null;
    for (const listener of Array.from(this.connectionStateListeners)) {
      if (this.disposed) {
        break;
      }
      try {
        listener(next, detail);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private handleIncomingStatus(raw: unknown): void {
    if (this.disposed) {
      return;
    }
    const packet = parsePhoneStatusPacket(raw);
    if (!packet) {
      return;
    }
    for (const listener of Array.from(this.statusListeners)) {
      if (this.disposed) {
        break;
      }
      try {
        listener(packet);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private resetTransports(): number {
    this.sessionNonce += 1;
    const resetNonce = this.sessionNonce;
    runAndClearCancels(this.activeCancels);

    const dataConn = this.dataConn;
    this.dataConn = null;
    if (dataConn) {
      try {
        dataConn.close();
      } catch {
        // Ignore close errors.
      }
    }

    const mediaConn = this.mediaConn;
    this.mediaConn = null;
    if (mediaConn) {
      try {
        mediaConn.close();
      } catch {
        // Ignore close errors.
      }
    }

    const peer = this.peer;
    this.peer = null;
    if (peer) {
      try {
        peer.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }

    const manualDataChannel = this.manualDataChannel;
    this.manualDataChannel = null;
    if (manualDataChannel) {
      safeCloseDataChannel(manualDataChannel);
    }

    const manualPc = this.manualPc;
    this.manualPc = null;
    if (manualPc) {
      safeClosePeerConnection(manualPc);
    }

    return resetNonce;
  }
}
