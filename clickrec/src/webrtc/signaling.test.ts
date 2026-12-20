import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerConnectionStatus, PhoneStatusPacket } from '../types/clickrec';
import { encodeSdpPayload } from './qrCodec';
import {
  CONTROL_CHANNEL_LABEL,
  PEER_OPEN_TIMEOUT_MS,
  PEER_RECONNECT_TIMEOUT_MS,
  PhoneClientSession,
  PhoneHostSession,
} from './signaling';

const peerMock = vi.hoisted(() => {
  type EventCallback = (...args: unknown[]) => void;

  class FakeEmitter {
    private readonly listeners = new Map<string, Set<EventCallback>>();

    on(event: string, cb: EventCallback): this {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(cb);
      return this;
    }

    off(event: string, cb: EventCallback): this {
      const set = this.listeners.get(event);
      if (set) {
        set.delete(cb);
      }
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      const set = this.listeners.get(event);
      if (!set) {
        return;
      }
      for (const cb of Array.from(set)) {
        cb(...args);
      }
    }
  }

  class FakeDataConnection extends FakeEmitter {
    label: string;
    open: boolean;
    closed = false;
    sentPayloads: unknown[] = [];

    constructor(label = 'clickrec-ctrl', open = false) {
      super();
      this.label = label;
      this.open = open;
    }

    send(data: unknown): void {
      this.sentPayloads.push(data);
    }

    close(): void {
      const wasOpen = this.open;
      this.closed = true;
      this.open = false;
      if (wasOpen) {
        this.emit('close');
      }
    }
  }

  class FakeMediaConnection extends FakeEmitter {
    answered = false;
    closed = false;
    open = false;
    peerConnection: RTCPeerConnection | null = null;

    answer(): void {
      this.answered = true;
    }

    close(): void {
      const wasOpen = this.open;
      this.closed = true;
      this.open = false;
      if (wasOpen) {
        this.emit('close');
      }
    }
  }

  const state: {
    instances: FakePeer[];
    constructorError: Error | null;
    callReturnsUndefined: boolean;
    connectReturnsUndefined: boolean;
  } = {
    instances: [],
    constructorError: null,
    callReturnsUndefined: false,
    connectReturnsUndefined: false,
  };

  class FakePeer extends FakeEmitter {
    readonly options: unknown;
    destroyed = false;
    disconnected = false;
    destroyCount = 0;
    reconnectCount = 0;
    callInvocations: Array<{ peerId: string; stream: MediaStream }> = [];
    connectInvocations: Array<{ peerId: string; options: unknown }> = [];
    createdMediaConns: FakeMediaConnection[] = [];
    createdDataConns: FakeDataConnection[] = [];

    requestedId: string | null = null;

    constructor(idOrOptions?: unknown, maybeOptions?: unknown) {
      super();
      if (state.constructorError) {
        const err = state.constructorError;
        state.constructorError = null;
        throw err;
      }
      if (typeof idOrOptions === 'string') {
        this.requestedId = idOrOptions;
        this.options = maybeOptions;
      } else {
        this.options = idOrOptions;
      }
      state.instances.push(this);
    }

    call(peerId: string, stream: MediaStream): FakeMediaConnection | undefined {
      this.callInvocations.push({ peerId, stream });
      if (state.callReturnsUndefined) {
        return undefined;
      }
      const conn = new FakeMediaConnection();
      this.createdMediaConns.push(conn);
      return conn;
    }

    connect(peerId: string, options?: { label?: string }): FakeDataConnection | undefined {
      this.connectInvocations.push({ peerId, options });
      if (state.connectReturnsUndefined) {
        return undefined;
      }
      const conn = new FakeDataConnection(options?.label ?? 'clickrec-ctrl', false);
      this.createdDataConns.push(conn);
      return conn;
    }

    reconnect(): void {
      this.reconnectCount += 1;
    }

    destroy(): void {
      this.destroyed = true;
      this.destroyCount += 1;
    }
  }

  return {
    FakePeer,
    FakeMediaConnection,
    FakeDataConnection,
    state,
  };
});

vi.mock('peerjs', () => ({
  default: peerMock.FakePeer,
  Peer: peerMock.FakePeer,
}));

class FakeMediaStreamTrack {
  readonly kind: 'video' | 'audio';
  readonly id: string;
  readyState: MediaStreamTrackState = 'live';

  constructor(kind: 'video' | 'audio', id = `${kind}-track`) {
    this.kind = kind;
    this.id = id;
  }

  stop(): void {
    this.readyState = 'ended';
  }
}

class FakeMediaStream {
  readonly id: string;
  private readonly tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = [], id = 'media-stream') {
    this.tracks = [...tracks];
    this.id = id;
  }

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }

  getVideoTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  addTrack(track: FakeMediaStreamTrack): void {
    this.tracks.push(track);
  }
}

class FakeRTCDataChannel {
  readonly label: string;
  readyState: RTCDataChannelState;
  closed = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(label: string, readyState: RTCDataChannelState = 'connecting') {
    this.label = label;
    this.readyState = readyState;
  }

  send(data: string): void {
    if (this.readyState !== 'open') {
      throw new Error('RTCDataChannel is not open');
    }
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }

  simulateOpen(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

interface FakeRtcHooks {
  initialIceGatheringState?: RTCIceGatheringState;
  createOfferImpl?: (pc: FakeRTCPeerConnection) => Promise<RTCSessionDescriptionInit>;
  createAnswerImpl?: (pc: FakeRTCPeerConnection) => Promise<RTCSessionDescriptionInit>;
  setLocalDescriptionImpl?: (
    pc: FakeRTCPeerConnection,
    desc: RTCSessionDescriptionInit,
  ) => Promise<void>;
  setRemoteDescriptionImpl?: (
    pc: FakeRTCPeerConnection,
    desc: RTCSessionDescriptionInit,
  ) => Promise<void>;
}

const rtcMockState: {
  instances: FakeRTCPeerConnection[];
  nextHooks: FakeRtcHooks;
} = {
  instances: [],
  nextHooks: {},
};

class FakeRTCPeerConnection {
  readonly config: RTCConfiguration | undefined;
  iceGatheringState: RTCIceGatheringState;
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  closed = false;
  closeCount = 0;

  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;

  readonly createdChannels: FakeRTCDataChannel[] = [];
  readonly addedTransceivers: Array<{ kind: string; init?: RTCRtpTransceiverInit }> = [];
  readonly addedTracks: Array<{ track: MediaStreamTrack; streams: MediaStream[] }> = [];
  readonly setRemoteDescriptionCalls: RTCSessionDescriptionInit[] = [];

  private readonly hooks: FakeRtcHooks;
  private readonly eventListeners = new Map<string, Set<EventListener>>();

  constructor(config?: RTCConfiguration) {
    this.config = config;
    this.hooks = { ...rtcMockState.nextHooks };
    rtcMockState.nextHooks = {};
    this.iceGatheringState = this.hooks.initialIceGatheringState ?? 'complete';
    rtcMockState.instances.push(this);
  }

  addTransceiver(kind: string, init?: RTCRtpTransceiverInit): void {
    this.addedTransceivers.push({ kind, init });
  }

  createDataChannel(label: string): FakeRTCDataChannel {
    const dc = new FakeRTCDataChannel(label, 'connecting');
    this.createdChannels.push(dc);
    return dc;
  }

  addTrack(track: MediaStreamTrack, ...streams: MediaStream[]): void {
    this.addedTracks.push({ track, streams });
  }

  getSenders(): RTCRtpSender[] {
    return [];
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return [];
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (this.hooks.createOfferImpl) {
      return this.hooks.createOfferImpl(this);
    }
    return {
      type: 'offer',
      sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    if (this.hooks.createAnswerImpl) {
      return this.hooks.createAnswerImpl(this);
    }
    return {
      type: 'answer',
      sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
    };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (this.hooks.setLocalDescriptionImpl) {
      await this.hooks.setLocalDescriptionImpl(this, desc);
      return;
    }
    this.localDescription = {
      type: desc.type,
      sdp: desc.sdp ?? '',
      toJSON: () => ({ type: desc.type, sdp: desc.sdp ?? '' }),
    } as RTCSessionDescription;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.setRemoteDescriptionCalls.push(desc);
    if (this.hooks.setRemoteDescriptionImpl) {
      await this.hooks.setRemoteDescriptionImpl(this, desc);
      return;
    }
    this.remoteDescription = {
      type: desc.type,
      sdp: desc.sdp ?? '',
      toJSON: () => ({ type: desc.type, sdp: desc.sdp ?? '' }),
    } as RTCSessionDescription;
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.eventListeners.get(type);
    if (!set) {
      set = new Set();
      this.eventListeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.eventListeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }

  emitConnectionStates(
    nextConn: RTCPeerConnectionState,
    nextIce: RTCIceConnectionState,
  ): void {
    this.connectionState = nextConn;
    this.iceConnectionState = nextIce;
    this.onconnectionstatechange?.();
  }

  emitTrack(track: FakeMediaStreamTrack, stream: FakeMediaStream): void {
    this.ontrack?.({
      track: track as unknown as MediaStreamTrack,
      streams: [stream as unknown as MediaStream],
    } as unknown as RTCTrackEvent);
  }

  emitDataChannel(channel: FakeRTCDataChannel): void {
    this.ondatachannel?.({
      channel: channel as unknown as RTCDataChannel,
    } as unknown as RTCDataChannelEvent);
  }
}

function makeStatusPacket(overrides: Partial<PhoneStatusPacket> = {}): PhoneStatusPacket {
  return {
    type: 'status',
    recording: true,
    armed: true,
    mode: 'manual',
    elapsedMs: 4200,
    clipNumber: 2,
    markerCount: 0,
    timestamp: 1730000001000,
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installPausedDecompressionStream(): {
  waitUntilStarted: () => Promise<void>;
  release: () => void;
  restore: () => void;
} {
  const Original = globalThis.DecompressionStream;
  const started = createDeferred<void>();
  const gateDeferred = createDeferred<void>();

  class GatedDecompressionStream {
    readonly readable: ReadableStream<Uint8Array<ArrayBuffer>>;
    readonly writable: WritableStream<BufferSource>;

    constructor(format: CompressionFormat) {
      const inner = new Original(format);
      this.writable = inner.writable;
      const gate = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          started.resolve();
          controller.enqueue(chunk);
        },
        async flush() {
          started.resolve();
          await gateDeferred.promise;
        },
      });
      this.readable = inner.readable.pipeThrough(gate);
    }
  }

  (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream =
    GatedDecompressionStream;

  return {
    waitUntilStarted: () => started.promise,
    release: () => {
      gateDeferred.resolve();
    },
    restore: () => {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = Original;
    },
  };
}

const SAMPLE_OFFER_SDP =
  'v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n';
const SAMPLE_ANSWER_SDP =
  'v=0\r\no=- 222 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n';

interface GlobalWebRtcBindings {
  RTCPeerConnection?: unknown;
  MediaStream?: unknown;
}

describe('signaling.ts — PhoneHostSession & PhoneClientSession', () => {
  const globals = globalThis as unknown as GlobalWebRtcBindings;
  let originalRtcPeerConnection: unknown;
  let originalMediaStream: unknown;

  beforeEach(() => {
    originalRtcPeerConnection = globals.RTCPeerConnection;
    originalMediaStream = globals.MediaStream;
    globals.RTCPeerConnection = FakeRTCPeerConnection;
    globals.MediaStream = FakeMediaStream;

    peerMock.state.instances = [];
    peerMock.state.constructorError = null;
    peerMock.state.callReturnsUndefined = false;
    peerMock.state.connectReturnsUndefined = false;
    rtcMockState.instances = [];
    rtcMockState.nextHooks = {};
  });

  afterEach(() => {
    vi.useRealTimers();
    globals.RTCPeerConnection = originalRtcPeerConnection;
    globals.MediaStream = originalMediaStream;
  });

  describe('PeerJS open timeout teardown & late-open guard', () => {
    it('PhoneHostSession.startPeerJs destroys hung Peer, enters error, rejects, and ignores late open', async () => {
      vi.useFakeTimers();
      const host = new PhoneHostSession();
      const states: Array<{ state: PeerConnectionStatus; detail?: string }> = [];
      host.onConnectionState((state, detail) => {
        states.push({ state, detail });
      });

      const startPromise = host.startPeerJs();
      const rejectionCheck = expect(startPromise).rejects.toThrow(/timed out/i);

      expect(peerMock.state.instances).toHaveLength(1);
      const hungPeer = peerMock.state.instances[0];
      expect(host.getState()).toBe('connecting');

      await vi.advanceTimersByTimeAsync(PEER_OPEN_TIMEOUT_MS);
      await rejectionCheck;

      expect(hungPeer.destroyed).toBe(true);
      expect(hungPeer.destroyCount).toBe(1);
      expect(host.getState()).toBe('error');
      expect(host.getLastError()).toMatch(/timed out/i);
      expect(host.getPeerId()).toBeNull();
      expect(states.map((s) => s.state)).toEqual(['connecting', 'error']);

      // Late open event arriving after timeout must be completely ignored.
      hungPeer.emit('open', 'zombie-host-id');
      expect(host.getState()).toBe('error');
      expect(host.getPeerId()).toBeNull();
      expect(states.map((s) => s.state)).toEqual(['connecting', 'error']);

      // Late incoming call after timeout must be closed immediately, not answered.
      const lateCall = new peerMock.FakeMediaConnection();
      hungPeer.emit('call', lateCall);
      expect(lateCall.answered).toBe(false);
      expect(lateCall.closed).toBe(true);
      expect(host.getState()).toBe('error');

      host.dispose();
    });

    it('PhoneClientSession.connectPeerJs destroys hung Peer, enters error, rejects, and prevents zombie call/connect on late open', async () => {
      vi.useFakeTimers();
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((state) => {
        states.push(state);
      });

      const connectPromise = client.connectPeerJs('host-peer-99', stream);
      const rejectionCheck = expect(connectPromise).rejects.toThrow(/timed out/i);

      expect(peerMock.state.instances).toHaveLength(1);
      const hungPeer = peerMock.state.instances[0];
      expect(client.getState()).toBe('connecting');

      await vi.advanceTimersByTimeAsync(PEER_OPEN_TIMEOUT_MS);
      await rejectionCheck;

      expect(hungPeer.destroyed).toBe(true);
      expect(hungPeer.destroyCount).toBe(1);
      expect(client.getState()).toBe('error');
      expect(client.getLastError()).toMatch(/timed out/i);
      expect(states).toEqual(['connecting', 'error']);

      // Late open event must NOT trigger zombie peer.call() or peer.connect().
      hungPeer.emit('open', 'late-client-id');
      expect(hungPeer.callInvocations).toHaveLength(0);
      expect(hungPeer.connectInvocations).toHaveLength(0);
      expect(client.getState()).toBe('error');
      expect(states).toEqual(['connecting', 'error']);

      client.dispose();
    });
  });

  describe('Explicit peer ID (short code) registration', () => {
    it('startPeerJs with an explicit id registers that id and resolves with it on open', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs(undefined, 'clickrec-k7x2pq');
      expect(peerMock.state.instances).toHaveLength(1);
      const peer = peerMock.state.instances[0];
      expect(peer.requestedId).toBe('clickrec-k7x2pq');
      peer.emit('open', 'clickrec-k7x2pq');
      await expect(startPromise).resolves.toBe('clickrec-k7x2pq');
      expect(host.getPeerId()).toBe('clickrec-k7x2pq');
      host.dispose();
    });

    it('startPeerJs rejects with the unavailable-id error when the id is taken', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs(undefined, 'clickrec-taken1');
      const rejectionCheck = expect(startPromise).rejects.toThrow(/unavailable-id/);
      const peer = peerMock.state.instances[0];
      peer.emit('error', { type: 'unavailable-id', message: 'ID "clickrec-taken1" is taken' });
      await rejectionCheck;
      expect(host.getState()).toBe('error');
      host.dispose();
    });
  });

  describe('Synchronous new Peer(...) constructor error handling', () => {
    it('PhoneHostSession.startPeerJs transitions to error instead of hanging in connecting', async () => {
      const host = new PhoneHostSession();
      const states: PeerConnectionStatus[] = [];
      host.onConnectionState((state) => states.push(state));

      peerMock.state.constructorError = new Error('PeerJS WebSocket constructor blocked');
      await expect(host.startPeerJs()).rejects.toThrow(/WebSocket constructor blocked/);

      expect(host.getState()).toBe('error');
      expect(host.getLastError()).toContain('WebSocket constructor blocked');
      expect(states).toEqual(['connecting', 'error']);

      host.dispose();
    });

    it('PhoneClientSession.connectPeerJs transitions to error instead of hanging in connecting', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((state) => states.push(state));

      peerMock.state.constructorError = new Error('PeerJS client init failed');
      await expect(client.connectPeerJs('host-1', stream)).rejects.toThrow(/client init failed/);

      expect(client.getState()).toBe('error');
      expect(client.getLastError()).toContain('client init failed');
      expect(states).toEqual(['connecting', 'error']);

      client.dispose();
    });
  });

  describe('Post-await decodeSdpPayload lifecycle guards', () => {
    it('PhoneHostSession.acceptManualAnswer rejects cleanly when disposed mid-decode without dereferencing null or mutating state', async () => {
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc = rtcMockState.instances[0];
      const encodedAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);

      const statesAfterOffer: PeerConnectionStatus[] = [];
      host.onConnectionState((s) => statesAfterOffer.push(s));

      const gate = installPausedDecompressionStream();
      try {
        const acceptPromise = host.acceptManualAnswer(encodedAnswer);
        await gate.waitUntilStarted();

        host.dispose();
        gate.release();

        await expect(acceptPromise).rejects.toThrow(/disposed/i);
        expect(pc.closed).toBe(true);
        expect(pc.setRemoteDescriptionCalls).toHaveLength(0);
        expect(statesAfterOffer).toEqual([]);
        expect(host.getState()).toBe('idle');
      } finally {
        gate.restore();
      }
    });

    it('PhoneHostSession.acceptManualAnswer rejects cleanly when transports reset mid-decode and leaves replacement PC untouched', async () => {
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc1 = rtcMockState.instances[0];
      const encodedAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);

      const gate = installPausedDecompressionStream();
      try {
        const acceptPromise = host.acceptManualAnswer(encodedAnswer);
        await gate.waitUntilStarted();

        // Start a brand-new manual offer while decoding the stale answer.
        const newOfferPromise = host.createManualOffer();
        gate.release();

        await expect(acceptPromise).rejects.toThrow(/reset/i);
        await newOfferPromise;

        expect(rtcMockState.instances).toHaveLength(2);
        const pc2 = rtcMockState.instances[1];
        expect(pc1.closed).toBe(true);
        expect(pc1.setRemoteDescriptionCalls).toHaveLength(0);
        expect(pc2.closed).toBe(false);
        expect(pc2.setRemoteDescriptionCalls).toHaveLength(0);
        expect(host.getState()).toBe('waiting');
      } finally {
        gate.restore();
        host.dispose();
      }
    });

    it('PhoneClientSession.acceptManualOfferAndCreateAnswer rejects cleanly when disposed mid-decode without leaking an RTCPeerConnection', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((s) => states.push(s));

      const gate = installPausedDecompressionStream();
      try {
        const answerPromise = client.acceptManualOfferAndCreateAnswer(encodedOffer, stream);
        await gate.waitUntilStarted();

        client.dispose();
        gate.release();

        await expect(answerPromise).rejects.toThrow(/disposed/i);
        expect(rtcMockState.instances).toHaveLength(0);
        expect(states).toEqual([]);
        expect(client.getState()).toBe('idle');
      } finally {
        gate.restore();
      }
    });

    it('PhoneClientSession.acceptManualOfferAndCreateAnswer rejects cleanly when superseded by another transport mid-decode', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);

      const gate = installPausedDecompressionStream();
      try {
        const answerPromise = client.acceptManualOfferAndCreateAnswer(encodedOffer, stream);
        await gate.waitUntilStarted();

        // User switches to PeerJS while manual offer QR is still decoding.
        const peerPromise = client.connectPeerJs('host-peer-1', stream);
        const peer = peerMock.state.instances[0];
        peer.emit('open', 'client-peer-1');
        await peerPromise;

        gate.release();

        await expect(answerPromise).rejects.toThrow(/reset/i);
        expect(rtcMockState.instances).toHaveLength(0);
        expect(peer.destroyed).toBe(false);
      } finally {
        gate.restore();
        client.dispose();
      }
    });
  });

  describe('Manual SDP error recovery (no stuck connecting state or leaked RTCPeerConnection)', () => {
    it('PhoneHostSession.createManualOffer closes PC and transitions to error when createOffer fails', async () => {
      const host = new PhoneHostSession();
      const states: PeerConnectionStatus[] = [];
      host.onConnectionState((s) => states.push(s));

      rtcMockState.nextHooks = {
        createOfferImpl: async () => {
          throw new Error('ICE engine failed during createOffer');
        },
      };

      await expect(host.createManualOffer()).rejects.toThrow(/ICE engine failed/);

      expect(rtcMockState.instances).toHaveLength(1);
      expect(rtcMockState.instances[0].closed).toBe(true);
      expect(host.getState()).toBe('error');
      expect(host.getLastError()).toContain('ICE engine failed');
      expect(states).toEqual(['connecting', 'error']);

      // manualPc was cleared so acceptManualAnswer knows no offer is pending.
      const encodedAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);
      await expect(host.acceptManualAnswer(encodedAnswer)).rejects.toThrow(
        /No pending manual offer/i,
      );

      host.dispose();
    });

    it('PhoneHostSession.createManualOffer closes PC silently when disposed mid-createOffer', async () => {
      const host = new PhoneHostSession();
      const states: PeerConnectionStatus[] = [];
      host.onConnectionState((s) => states.push(s));

      const offerDeferred = createDeferred<RTCSessionDescriptionInit>();
      rtcMockState.nextHooks = {
        createOfferImpl: () => offerDeferred.promise,
      };

      const offerPromise = host.createManualOffer();
      const pc = rtcMockState.instances[0];

      host.dispose();
      offerDeferred.resolve({ type: 'offer', sdp: SAMPLE_OFFER_SDP });

      await expect(offerPromise).rejects.toThrow(/reset/i);
      expect(pc.closed).toBe(true);
      expect(host.getState()).toBe('idle');
      expect(states).toEqual(['connecting']);
    });

    it('PhoneClientSession.acceptManualOfferAndCreateAnswer closes PC and transitions to error when setRemoteDescription fails', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((s) => states.push(s));

      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
      rtcMockState.nextHooks = {
        setRemoteDescriptionImpl: async () => {
          throw new Error('InvalidAccessError: mismatched m-lines');
        },
      };

      await expect(client.acceptManualOfferAndCreateAnswer(encodedOffer, stream)).rejects.toThrow(
        /mismatched m-lines/,
      );

      expect(rtcMockState.instances).toHaveLength(1);
      expect(rtcMockState.instances[0].closed).toBe(true);
      expect(client.getState()).toBe('error');
      expect(client.getLastError()).toContain('mismatched m-lines');
      expect(states).toEqual(['connecting', 'error']);

      client.dispose();
    });

    it('PhoneHostSession.acceptManualAnswer transitions to error on setRemoteDescription failure while keeping manualPc open for retry', async () => {
      const host = new PhoneHostSession();
      let failFirst = true;
      rtcMockState.nextHooks = {
        setRemoteDescriptionImpl: async (pc, desc) => {
          if (failFirst) {
            failFirst = false;
            throw new Error('OperationError: Failed to parse remote SDP answer');
          }
          pc.remoteDescription = {
            type: desc.type,
            sdp: desc.sdp ?? '',
            toJSON: () => ({ type: desc.type, sdp: desc.sdp ?? '' }),
          } as RTCSessionDescription;
        },
      };

      await host.createManualOffer();
      const pc = rtcMockState.instances[0];
      const states: PeerConnectionStatus[] = [];
      host.onConnectionState((s) => states.push(s));

      const badAnswer = await encodeSdpPayload('answer', 'v=0\r\nmalformed-answer');
      await expect(host.acceptManualAnswer(badAnswer)).rejects.toThrow(/Failed to parse/);

      expect(host.getState()).toBe('error');
      expect(host.getLastError()).toContain('Failed to parse');
      expect(pc.closed).toBe(false);
      expect(states).toEqual(['connecting', 'error']);

      // Retrying with a corrected answer succeeds on the exact same manualPc.
      const goodAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);
      await expect(host.acceptManualAnswer(goodAnswer)).resolves.toBeUndefined();
      expect(pc.closed).toBe(false);
      expect(pc.remoteDescription?.sdp).toBe(SAMPLE_ANSWER_SDP);
      expect(pc.setRemoteDescriptionCalls).toHaveLength(2);

      host.dispose();
    });
  });

  describe('handlePeerStateChange state precedence (DTLS/terminal states never masked by ICE connected)', () => {
    it('PhoneHostSession evaluates failed -> closed -> disconnected -> connected in strict precedence order', async () => {
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc = rtcMockState.instances[0];

      const remoteStreams: Array<MediaStream | null> = [];
      host.onRemoteStream((s) => remoteStreams.push(s));

      const incomingStream = new FakeMediaStream([new FakeMediaStreamTrack('video')]);
      pc.emitTrack(new FakeMediaStreamTrack('video'), incomingStream);
      expect(remoteStreams).toHaveLength(1);
      expect(remoteStreams[0]).toBe(incomingStream);

      // 1. Healthy connected
      pc.emitConnectionStates('connected', 'connected');
      expect(host.getState()).toBe('connected');

      // 2. DTLS failure while ICE still reports 'connected' -> MUST be 'error'
      pc.emitConnectionStates('failed', 'connected');
      expect(host.getState()).toBe('error');
      expect(host.getLastError()).toMatch(/Manual WebRTC connection failed/i);

      // 3. DTLS failure while ICE reports 'completed' -> MUST be 'error'
      pc.emitConnectionStates('failed', 'completed');
      expect(host.getState()).toBe('error');

      // 4. Disconnected while ICE still reports 'connected' -> MUST be 'disconnected'
      pc.emitConnectionStates('disconnected', 'connected');
      expect(host.getState()).toBe('disconnected');

      // 5. Closed while ICE still reports 'completed' -> MUST emit null stream and 'disconnected'
      pc.emitConnectionStates('closed', 'completed');
      expect(host.getState()).toBe('disconnected');
      expect(remoteStreams[remoteStreams.length - 1]).toBeNull();

      host.dispose();
    });

    it('PhoneClientSession evaluates failed -> closed -> disconnected -> connected in strict precedence order', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
      await client.acceptManualOfferAndCreateAnswer(encodedOffer, stream);
      const pc = rtcMockState.instances[0];

      // 1. Healthy connected
      pc.emitConnectionStates('connected', 'connected');
      expect(client.getState()).toBe('connected');

      // 2. DTLS failure while ICE is 'completed' -> MUST be 'error'
      pc.emitConnectionStates('failed', 'completed');
      expect(client.getState()).toBe('error');
      expect(client.getLastError()).toMatch(/Manual WebRTC connection failed/i);

      // 3. Disconnected while ICE is 'connected' -> MUST be 'disconnected'
      pc.emitConnectionStates('disconnected', 'connected');
      expect(client.getState()).toBe('disconnected');

      // 4. Closed while ICE is 'connected' -> MUST be 'disconnected'
      pc.emitConnectionStates('closed', 'connected');
      expect(client.getState()).toBe('disconnected');

      // 5. Back to healthy connected via ICE completed + connectionState connecting
      pc.emitConnectionStates('connecting', 'completed');
      expect(client.getState()).toBe('connected');

      client.dispose();
    });
  });

  describe('DataChannel already-open delivery & Host sendStatus buffering/flush', () => {
    it('PhoneClientSession emits connected immediately when pc.ondatachannel delivers an already-open channel and forwards status packets', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
      await client.acceptManualOfferAndCreateAnswer(encodedOffer, stream);
      const pc = rtcMockState.instances[0];

      expect(client.getState()).toBe('waiting');

      const receivedPackets: PhoneStatusPacket[] = [];
      client.onStatus((packet) => receivedPackets.push(packet));

      // Browser delivers a DataChannel whose readyState is already 'open'.
      const alreadyOpenChannel = new FakeRTCDataChannel(CONTROL_CHANNEL_LABEL, 'open');
      pc.emitDataChannel(alreadyOpenChannel);

      expect(client.getState()).toBe('connected');

      const status = makeStatusPacket({ clipNumber: 7, recording: true });
      alreadyOpenChannel.simulateMessage(JSON.stringify(status));
      expect(receivedPackets).toEqual([status]);

      client.dispose();
    });

    it('PhoneHostSession buffers sendStatus while manual DataChannel is connecting and flushes the latest packet on open', async () => {
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc = rtcMockState.instances[0];
      const dc = pc.createdChannels[0];
      expect(dc.label).toBe(CONTROL_CHANNEL_LABEL);
      expect(dc.readyState).toBe('connecting');

      const packet1 = makeStatusPacket({ clipNumber: 1, elapsedMs: 1000 });
      const packet2 = makeStatusPacket({ clipNumber: 2, elapsedMs: 5500, recording: true });
      host.sendStatus(packet1);
      host.sendStatus(packet2);

      // Nothing sent while channel is not yet open.
      expect(dc.sent).toHaveLength(0);

      // Opening the channel flushes the latest buffered status packet.
      dc.simulateOpen();
      expect(dc.sent).toHaveLength(1);
      expect(JSON.parse(dc.sent[0])).toEqual(packet2);

      // Subsequent updates send immediately.
      const packet3 = makeStatusPacket({ clipNumber: 2, elapsedMs: 6500, recording: false });
      host.sendStatus(packet3);
      expect(dc.sent).toHaveLength(2);
      expect(JSON.parse(dc.sent[1])).toEqual(packet3);

      host.dispose();
    });

    it('PhoneHostSession buffers sendStatus and flushes the latest packet when PeerJS DataConnection opens', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-id-42');
      expect(await startPromise).toBe('host-id-42');

      const packet1 = makeStatusPacket({ clipNumber: 1, recording: false });
      const packet2 = makeStatusPacket({ clipNumber: 4, recording: true, elapsedMs: 9000 });
      host.sendStatus(packet1);
      host.sendStatus(packet2);

      const incomingDataConn = new peerMock.FakeDataConnection(CONTROL_CHANNEL_LABEL, false);
      peer.emit('connection', incomingDataConn);
      expect(incomingDataConn.sentPayloads).toHaveLength(0);

      incomingDataConn.open = true;
      incomingDataConn.emit('open');

      expect(incomingDataConn.sentPayloads).toHaveLength(1);
      expect(JSON.parse(String(incomingDataConn.sentPayloads[0]))).toEqual(packet2);

      host.dispose();
    });
  });

  describe('Mid-flight PhoneClientSession.replaceStream() camera flip (Bug 1)', () => {
    it('connectPeerJs transmits the flipped frontStream when replaceStream() is called before peer open', async () => {
      const client = new PhoneClientSession();
      const rearStream = new FakeMediaStream(
        [new FakeMediaStreamTrack('video', 'rear-video')],
        'rear-stream',
      ) as unknown as MediaStream;
      const frontStream = new FakeMediaStream(
        [new FakeMediaStreamTrack('video', 'front-video')],
        'front-stream',
      ) as unknown as MediaStream;

      const connectPromise = client.connectPeerJs('host-peer-1', rearStream);
      const peer = peerMock.state.instances[0];

      // Flip camera while PeerJS signaling handshake is still in flight.
      await client.replaceStream(frontStream);
      expect(client.getCurrentStream()).toBe(frontStream);

      peer.emit('open', 'client-peer-1');
      await connectPromise;

      expect(peer.callInvocations).toHaveLength(1);
      expect(peer.callInvocations[0].stream).toBe(frontStream);
      expect(client.getCurrentStream()).toBe(frontStream);

      client.dispose();
    });

    it('acceptManualOfferAndCreateAnswer adds frontStream tracks when replaceStream() is called mid-decodeSdpPayload', async () => {
      const client = new PhoneClientSession();
      const rearTrack = new FakeMediaStreamTrack('video', 'rear-video');
      const frontTrack = new FakeMediaStreamTrack('video', 'front-video');
      const rearStream = new FakeMediaStream([rearTrack], 'rear-stream') as unknown as MediaStream;
      const frontStream = new FakeMediaStream([frontTrack], 'front-stream') as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);

      const gate = installPausedDecompressionStream();
      try {
        const answerPromise = client.acceptManualOfferAndCreateAnswer(encodedOffer, rearStream);
        await gate.waitUntilStarted();

        // Camera flip happens while QR SDP offer is still decompressing.
        await client.replaceStream(frontStream);
        expect(client.getCurrentStream()).toBe(frontStream);

        gate.release();
        const encodedAnswer = await answerPromise;
        expect(encodedAnswer.length).toBeGreaterThan(0);

        const pc = rtcMockState.instances[0];
        expect(client.getCurrentStream()).toBe(frontStream);
        expect(pc.addedTracks).toHaveLength(1);
        expect(pc.addedTracks[0].track).toBe(frontTrack);
        expect(pc.addedTracks[0].streams).toEqual([frontStream]);
      } finally {
        gate.restore();
        client.dispose();
      }
    });

    it('acceptManualOfferAndCreateAnswer adds frontStream tracks when replaceStream() is called mid-setRemoteDescription', async () => {
      const client = new PhoneClientSession();
      const rearTrack = new FakeMediaStreamTrack('video', 'rear-video');
      const frontTrack = new FakeMediaStreamTrack('video', 'front-video');
      const rearStream = new FakeMediaStream([rearTrack], 'rear-stream') as unknown as MediaStream;
      const frontStream = new FakeMediaStream([frontTrack], 'front-stream') as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);

      const srdStarted = createDeferred<void>();
      const srdRelease = createDeferred<void>();
      rtcMockState.nextHooks = {
        setRemoteDescriptionImpl: async (pc, desc) => {
          srdStarted.resolve();
          await srdRelease.promise;
          pc.remoteDescription = {
            type: desc.type,
            sdp: desc.sdp ?? '',
            toJSON: () => ({ type: desc.type, sdp: desc.sdp ?? '' }),
          } as RTCSessionDescription;
        },
      };

      const answerPromise = client.acceptManualOfferAndCreateAnswer(encodedOffer, rearStream);
      await srdStarted.promise;

      // Camera flip happens while setRemoteDescription is awaiting.
      await client.replaceStream(frontStream);
      srdRelease.resolve();

      await answerPromise;

      const pc = rtcMockState.instances[0];
      expect(client.getCurrentStream()).toBe(frontStream);
      expect(pc.addedTracks).toHaveLength(1);
      expect(pc.addedTracks[0].track).toBe(frontTrack);
      expect(pc.addedTracks[0].streams).toEqual([frontStream]);

      client.dispose();
    });
  });

  describe('PhoneHostSession swap-before-close on PeerJS connections (Bug 2)', () => {
    it('hot-swaps an incoming MediaConnection whose predecessor synchronously emits close without spurious disconnected or null stream', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-id-swap');
      await startPromise;

      const call1 = new peerMock.FakeMediaConnection();
      call1.open = true;
      const stream1 = new FakeMediaStream(
        [new FakeMediaStreamTrack('video', 's1')],
        'stream-1',
      ) as unknown as MediaStream;

      peer.emit('call', call1);
      call1.emit('stream', stream1);
      expect(host.getState()).toBe('connected');

      const statesDuringSwap: PeerConnectionStatus[] = [];
      const streamsDuringSwap: Array<MediaStream | null> = [];
      host.onConnectionState((s) => statesDuringSwap.push(s));
      host.onRemoteStream((s) => streamsDuringSwap.push(s));

      const call2 = new peerMock.FakeMediaConnection();
      call2.open = true;
      const stream2 = new FakeMediaStream(
        [new FakeMediaStreamTrack('video', 's2')],
        'stream-2',
      ) as unknown as MediaStream;

      // call1.close() synchronously emits 'close' (matching real PeerJS).
      peer.emit('call', call2);
      call2.emit('stream', stream2);

      expect(call1.closed).toBe(true);
      expect(call2.answered).toBe(true);
      expect(statesDuringSwap).toEqual(['connecting', 'connected']);
      expect(streamsDuringSwap).toEqual([stream2]);
      expect(host.getState()).toBe('connected');

      host.dispose();
    });

    it('hot-swaps an incoming DataConnection whose predecessor synchronously emits close without clearing active dataConn', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-id-dc-swap');
      await startPromise;

      const dc1 = new peerMock.FakeDataConnection(CONTROL_CHANNEL_LABEL, true);
      peer.emit('connection', dc1);

      const dc2 = new peerMock.FakeDataConnection(CONTROL_CHANNEL_LABEL, true);
      // dc1.close() synchronously emits 'close' (matching real PeerJS).
      peer.emit('connection', dc2);

      expect(dc1.closed).toBe(true);
      const packet = makeStatusPacket({ clipNumber: 9, recording: true });
      host.sendStatus(packet);

      expect(dc2.sentPayloads).toHaveLength(1);
      expect(JSON.parse(String(dc2.sentPayloads[0]))).toEqual(packet);

      host.dispose();
    });

    it('closes incoming call without answering when subscriber disposes inside connecting callback', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-id-call-dispose');
      await startPromise;

      host.onConnectionState((s) => {
        if (s === 'connecting') {
          host.dispose();
        }
      });

      const incomingCall = new peerMock.FakeMediaConnection();
      peer.emit('call', incomingCall);

      expect(incomingCall.answered).toBe(false);
      expect(incomingCall.closed).toBe(true);
      expect(host.getState()).toBe('idle');
    });
  });

  describe('PhoneClientSession.connectPeerJs handles undefined peer.call() / peer.connect() (Bug 3)', () => {
    it('rejects cleanly, destroys peer, clears timer, and transitions to error when peer.call() returns undefined', async () => {
      vi.useFakeTimers();
      peerMock.state.callReturnsUndefined = true;

      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((s) => states.push(s));

      const connectPromise = client.connectPeerJs('host-1', stream);
      const rejectionCheck = expect(connectPromise).rejects.toThrow(
        /failed to create media or control connection/i,
      );

      const peer = peerMock.state.instances[0];
      expect(() => peer.emit('open', 'client-1')).not.toThrow();

      await rejectionCheck;

      expect(peer.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.getState()).toBe('error');
      expect(states).toEqual(['connecting', 'error']);

      client.dispose();
    });

    it('closes partial mediaConn, destroys peer, clears timer, and transitions to error when peer.connect() returns undefined', async () => {
      vi.useFakeTimers();
      peerMock.state.connectReturnsUndefined = true;

      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const states: PeerConnectionStatus[] = [];
      client.onConnectionState((s) => states.push(s));

      const connectPromise = client.connectPeerJs('host-1', stream);
      const rejectionCheck = expect(connectPromise).rejects.toThrow(
        /failed to create media or control connection/i,
      );

      const peer = peerMock.state.instances[0];
      expect(() => peer.emit('open', 'client-1')).not.toThrow();

      await rejectionCheck;

      expect(peer.createdMediaConns).toHaveLength(1);
      expect(peer.createdMediaConns[0].closed).toBe(true);
      expect(peer.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.getState()).toBe('error');
      expect(states).toEqual(['connecting', 'error']);

      client.dispose();
    });
  });

  describe('Re-entrant dispose() during synchronous notifications leaks zero resources (Bug 4)', () => {
    it('PhoneHostSession.startPeerJs aborts before constructing Peer or timer when disposed inside onConnectionState(connecting)', async () => {
      vi.useFakeTimers();
      const host = new PhoneHostSession();
      host.onConnectionState((s) => {
        if (s === 'connecting') {
          host.dispose();
        }
      });

      await expect(host.startPeerJs()).rejects.toThrow(/disposed/i);
      expect(peerMock.state.instances).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(host.getState()).toBe('idle');
    });

    it('PhoneClientSession.connectPeerJs aborts before constructing Peer or timer when disposed inside onConnectionState(connecting)', async () => {
      vi.useFakeTimers();
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      client.onConnectionState((s) => {
        if (s === 'connecting') {
          client.dispose();
        }
      });

      await expect(client.connectPeerJs('host-1', stream)).rejects.toThrow(/disposed/i);
      expect(peerMock.state.instances).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.getState()).toBe('idle');
    });

    it('PhoneHostSession.createManualOffer aborts before constructing RTCPeerConnection or RTCDataChannel when disposed inside onConnectionState(connecting)', async () => {
      const host = new PhoneHostSession();
      host.onConnectionState((s) => {
        if (s === 'connecting') {
          host.dispose();
        }
      });

      await expect(host.createManualOffer()).rejects.toThrow(/disposed/i);
      expect(rtcMockState.instances).toHaveLength(0);
      expect(host.getState()).toBe('idle');
    });

    it('PhoneHostSession.acceptManualAnswer aborts before setRemoteDescription when disposed inside onConnectionState(connecting)', async () => {
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc = rtcMockState.instances[0];
      const encodedAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);

      host.onConnectionState((s) => {
        if (s === 'connecting') {
          host.dispose();
        }
      });

      await expect(host.acceptManualAnswer(encodedAnswer)).rejects.toThrow(/disposed/i);
      expect(pc.setRemoteDescriptionCalls).toHaveLength(0);
      expect(pc.closed).toBe(true);
      expect(host.getState()).toBe('idle');
    });

    it('PhoneClientSession.acceptManualOfferAndCreateAnswer aborts before constructing RTCPeerConnection when disposed inside onConnectionState(connecting)', async () => {
      const client = new PhoneClientSession();
      const stream = new FakeMediaStream([
        new FakeMediaStreamTrack('video'),
      ]) as unknown as MediaStream;
      const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);

      client.onConnectionState((s) => {
        if (s === 'connecting') {
          client.dispose();
        }
      });

      await expect(
        client.acceptManualOfferAndCreateAnswer(encodedOffer, stream),
      ).rejects.toThrow(/disposed/i);
      expect(rtcMockState.instances).toHaveLength(0);
      expect(client.getState()).toBe('idle');
    });

    it('PhoneHostSession.startPeerJs aborts cleanly without mutating disposed state or leaking Peer/timer when disposed inside onRemoteStream(null)', async () => {
      vi.useFakeTimers();
      const host = new PhoneHostSession();
      await host.createManualOffer();
      const pc = rtcMockState.instances[0];
      const activeStream = new FakeMediaStream([new FakeMediaStreamTrack('video')]);
      pc.emitTrack(new FakeMediaStreamTrack('video'), activeStream);

      const statesAfterTrack: PeerConnectionStatus[] = [];
      host.onConnectionState((s) => statesAfterTrack.push(s));
      host.onRemoteStream((stream) => {
        if (stream === null) {
          host.dispose();
        }
      });

      await expect(host.startPeerJs()).rejects.toThrow(/disposed/i);
      expect(host.getState()).toBe('idle');
      expect(statesAfterTrack).toEqual([]);
      expect(peerMock.state.instances).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('PhoneHostSession.createManualOffer closes RTCDataChannel alongside RTCPeerConnection when disposed mid-createOffer', async () => {
      const host = new PhoneHostSession();
      const offerDeferred = createDeferred<RTCSessionDescriptionInit>();
      rtcMockState.nextHooks = {
        createOfferImpl: () => offerDeferred.promise,
      };

      const offerPromise = host.createManualOffer();
      const pc = rtcMockState.instances[0];
      expect(pc.createdChannels).toHaveLength(1);
      const dc = pc.createdChannels[0];

      host.dispose();
      offerDeferred.resolve({ type: 'offer', sdp: SAMPLE_OFFER_SDP });

      await expect(offerPromise).rejects.toThrow(/reset/i);
      expect(pc.closed).toBe(true);
      expect(dc.closed).toBe(true);
      expect(host.getState()).toBe('idle');
    });
  });

  describe('PhoneHostSession pairing reuse and disconnect', () => {
    it('reuses open peer while connected without dropping active call', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-peer-1');
      await expect(startPromise).resolves.toBe('host-peer-1');

      const incomingCall = new peerMock.FakeMediaConnection();
      incomingCall.open = true;
      peer.emit('call', incomingCall);
      const stream = new FakeMediaStream([new FakeMediaStreamTrack('video')]);
      incomingCall.emit('stream', stream);
      expect(host.getState()).toBe('connected');

      await expect(host.ensurePeerJsForPairing()).resolves.toEqual({
        peerId: 'host-peer-1',
        reused: true,
      });
      expect(peerMock.state.instances).toHaveLength(1);
      expect(incomingCall.closed).toBe(false);
      expect(host.getState()).toBe('connected');
    });

    it('reuses open peer after call closed and transitions state back to waiting', async () => {
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-peer-2');
      await expect(startPromise).resolves.toBe('host-peer-2');

      const incomingCall = new peerMock.FakeMediaConnection();
      incomingCall.open = true;
      peer.emit('call', incomingCall);
      incomingCall.emit('stream', new FakeMediaStream([new FakeMediaStreamTrack('video')]));
      incomingCall.close();
      expect(host.getState()).toBe('disconnected');

      await expect(host.ensurePeerJsForPairing()).resolves.toEqual({
        peerId: 'host-peer-2',
        reused: true,
      });
      expect(peerMock.state.instances).toHaveLength(1);
      expect(host.getState()).toBe('waiting');
    });

    it('reconnects signaling when peer is disconnected during live call and preserves mediaConn on success, error, and timeout', async () => {
      vi.useFakeTimers();
      const host = new PhoneHostSession();
      const startPromise = host.startPeerJs();
      const peer = peerMock.state.instances[0];
      peer.emit('open', 'host-peer-3');
      await expect(startPromise).resolves.toBe('host-peer-3');

      const incomingCall = new peerMock.FakeMediaConnection();
      incomingCall.open = true;
      peer.emit('call', incomingCall);
      incomingCall.emit('stream', new FakeMediaStream([new FakeMediaStreamTrack('video')]));
      expect(host.getState()).toBe('connected');

      peer.disconnected = true;
      peer.emit('disconnected');
      expect(host.getState()).toBe('connected');

      // 1. Success on reconnect
      const okPromise = host.ensurePeerJsForPairing();
      expect(peer.reconnectCount).toBe(1);
      peer.disconnected = false;
      peer.emit('open', 'host-peer-3');
      await expect(okPromise).resolves.toEqual({ peerId: 'host-peer-3', reused: true });
      expect(incomingCall.closed).toBe(false);
      expect(host.getState()).toBe('connected');

      // 2. Failure on signaling error leaves active call alive
      peer.disconnected = true;
      const errPromise = host.ensurePeerJsForPairing();
      expect(peer.reconnectCount).toBe(2);
      peer.emit('error', new Error('signaling down'));
      await expect(errPromise).rejects.toThrow(/signaling down/);
      expect(incomingCall.closed).toBe(false);
      expect(host.getState()).toBe('connected');

      // 3. Timeout on signaling reconnect leaves active call alive
      const timeoutPromise = host.ensurePeerJsForPairing();
      expect(peer.reconnectCount).toBe(3);
      const caught = timeoutPromise.catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(PEER_RECONNECT_TIMEOUT_MS);
      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/timed out/i);
      expect(incomingCall.closed).toBe(false);
      expect(host.getState()).toBe('connected');
    });

    it('starts a fresh PeerJS session when no peer exists or previous peer was destroyed', async () => {
      const host = new PhoneHostSession();
      const firstPromise = host.ensurePeerJsForPairing();
      const p1 = peerMock.state.instances[0];
      p1.emit('open', 'fresh-1');
      await expect(firstPromise).resolves.toEqual({ peerId: 'fresh-1', reused: false });

      p1.destroyed = true;
      const secondPromise = host.ensurePeerJsForPairing();
      expect(peerMock.state.instances).toHaveLength(2);
      const p2 = peerMock.state.instances[1];
      p2.emit('open', 'fresh-2');
      await expect(secondPromise).resolves.toEqual({ peerId: 'fresh-2', reused: false });
    });

    it('disconnect closes active call, destroys peer, emits null stream, sets idle, and allows restarting', async () => {
      const host = new PhoneHostSession();
      const streams: Array<MediaStream | null> = [];
      const states: PeerConnectionStatus[] = [];
      host.onRemoteStream((s) => streams.push(s));
      host.onConnectionState((s) => states.push(s));

      const startPromise = host.startPeerJs();
      const p1 = peerMock.state.instances[0];
      p1.emit('open', 'dc-peer-1');
      await expect(startPromise).resolves.toBe('dc-peer-1');

      const incomingCall = new peerMock.FakeMediaConnection();
      incomingCall.open = true;
      p1.emit('call', incomingCall);
      const stream = new FakeMediaStream([new FakeMediaStreamTrack('video')]);
      incomingCall.emit('stream', stream);

      host.disconnect();
      expect(incomingCall.closed).toBe(true);
      expect(p1.destroyed).toBe(true);
      expect(streams[streams.length - 1]).toBeNull();
      expect(host.getState()).toBe('idle');
      expect(states[states.length - 1]).toBe('idle');

      const restartPromise = host.ensurePeerJsForPairing();
      const p2 = peerMock.state.instances[1];
      p2.emit('open', 'dc-peer-2');
      await expect(restartPromise).resolves.toEqual({ peerId: 'dc-peer-2', reused: false });
      expect(host.getState()).toBe('waiting');
    });
  });
});
