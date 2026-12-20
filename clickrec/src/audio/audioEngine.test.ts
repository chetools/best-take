import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from './audioEngine';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

class FakeMediaStreamTrack {
  readonly kind: 'audio' | 'video';
  readonly id: string;
  private readonly deviceId: string;
  stopped = false;
  stopCalls = 0;

  constructor(kind: 'audio' | 'video', id: string, deviceId = '') {
    this.kind = kind;
    this.id = id;
    this.deviceId = deviceId;
  }

  stop(): void {
    this.stopped = true;
    this.stopCalls++;
  }

  getSettings(): MediaTrackSettings {
    return this.deviceId ? { deviceId: this.deviceId } : {};
  }
}

class FakeMediaStream {
  readonly id: string;
  private readonly tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[], id = 'stream') {
    this.tracks = tracks;
    this.id = id;
  }

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class FakeAudioParam {
  value: number;
  readonly events: Array<{ method: string; value: number; time: number }> = [];

  constructor(initialValue = 0) {
    this.value = initialValue;
  }

  setValueAtTime(value: number, time: number): this {
    this.value = value;
    this.events.push({ method: 'setValueAtTime', value, time });
    return this;
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.value = value;
    this.events.push({ method: 'linearRampToValueAtTime', value, time });
    return this;
  }

  exponentialRampToValueAtTime(value: number, time: number): this {
    this.value = value;
    this.events.push({ method: 'exponentialRampToValueAtTime', value, time });
    return this;
  }
}

class FakeAudioNode {
  readonly label: string;
  readonly connections = new Set<FakeAudioNode>();
  disconnectCalls = 0;

  constructor(label: string) {
    this.label = label;
  }

  connect(destination: FakeAudioNode): FakeAudioNode {
    this.connections.add(destination);
    return destination;
  }

  disconnect(destination?: FakeAudioNode): void {
    this.disconnectCalls++;
    if (destination) {
      this.connections.delete(destination);
    } else {
      this.connections.clear();
    }
  }
}

class FakeGainNode extends FakeAudioNode {
  readonly gain = new FakeAudioParam(1);

  constructor(label = 'gain') {
    super(label);
  }
}

class FakeAnalyserNode extends FakeAudioNode {
  fftSize = 2048;

  constructor(label = 'analyser') {
    super(label);
  }

  getByteTimeDomainData(array: Uint8Array): void {
    array.fill(128);
  }
}

class FakeOscillatorNode extends FakeAudioNode {
  type: OscillatorType = 'sine';
  readonly frequency = new FakeAudioParam(440);
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stoppedAt: number | null = null;

  constructor() {
    super('oscillator');
  }

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when = 0): void {
    this.stoppedAt = when;
  }
}

class FakeMediaStreamSourceNode extends FakeAudioNode {
  readonly mediaStream: FakeMediaStream;

  constructor(stream: FakeMediaStream) {
    super(`mediaStreamSource(${stream.id})`);
    this.mediaStream = stream;
  }
}

class FakeMediaStreamDestinationNode extends FakeAudioNode {
  readonly stream: FakeMediaStream;

  constructor(id: string) {
    super(`recDest(${id})`);
    this.stream = new FakeMediaStream(
      [new FakeMediaStreamTrack('audio', `rec-track-${id}`)],
      `rec-stream-${id}`,
    );
  }
}

interface AudioTestHarness {
  contexts: FakeAudioContext[];
  getUserMediaCalls: MediaStreamConstraints[];
  onGetUserMedia: (constraints: MediaStreamConstraints) => Promise<FakeMediaStream>;
  nextContextInitialState: AudioContextState;
}

let activeHarness: AudioTestHarness;

class FakeAudioContext {
  readonly id: number;
  state: AudioContextState;
  currentTime = 1.25;
  sampleRate = 48000;
  readonly destination = new FakeAudioNode('destination');
  readonly gainNodes: FakeGainNode[] = [];
  readonly oscillators: FakeOscillatorNode[] = [];
  readonly sources: FakeMediaStreamSourceNode[] = [];
  readonly destinations: FakeMediaStreamDestinationNode[] = [];
  readonly analysers: FakeAnalyserNode[] = [];
  resumeCalls = 0;
  closeCalls = 0;

  constructor() {
    this.id = activeHarness.contexts.length + 1;
    this.state = activeHarness.nextContextInitialState;
    activeHarness.contexts.push(this);
  }

  async resume(): Promise<void> {
    this.resumeCalls++;
    if (this.state === 'suspended') {
      this.state = 'running';
    }
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.state = 'closed';
  }

  createGain(): FakeGainNode {
    const node = new FakeGainNode(`gain#${this.gainNodes.length + 1}`);
    this.gainNodes.push(node);
    return node;
  }

  createAnalyser(): FakeAnalyserNode {
    const node = new FakeAnalyserNode();
    this.analysers.push(node);
    return node;
  }

  createOscillator(): FakeOscillatorNode {
    const osc = new FakeOscillatorNode();
    this.oscillators.push(osc);
    return osc;
  }

  createMediaStreamDestination(): FakeMediaStreamDestinationNode {
    const dest = new FakeMediaStreamDestinationNode(
      `ctx${this.id}-dest${this.destinations.length + 1}`,
    );
    this.destinations.push(dest);
    return dest;
  }

  createMediaStreamSource(stream: FakeMediaStream): FakeMediaStreamSourceNode {
    if (stream.getAudioTracks().length === 0) {
      throw new Error('InvalidStateError: MediaStream has no audio track');
    }
    const source = new FakeMediaStreamSourceNode(stream);
    this.sources.push(source);
    return source;
  }
}

function makeMicStream(deviceId: string, label = deviceId || 'default-mic'): FakeMediaStream {
  return new FakeMediaStream(
    [new FakeMediaStreamTrack('audio', `mic-track-${label}`, deviceId)],
    `mic-stream-${label}`,
  );
}

function extractRequestedDeviceId(constraints: MediaStreamConstraints): string | undefined {
  const audio = constraints.audio;
  if (!audio || typeof audio === 'boolean') return undefined;
  const dev = audio.deviceId;
  if (typeof dev === 'string') return dev;
  if (dev && typeof dev === 'object' && !Array.isArray(dev)) {
    if (typeof dev.exact === 'string') return dev.exact;
    if (typeof dev.ideal === 'string') return dev.ideal;
  }
  return undefined;
}

describe('AudioEngine', () => {
  beforeEach(() => {
    let micCounter = 0;
    activeHarness = {
      contexts: [],
      getUserMediaCalls: [],
      onGetUserMedia: async (constraints) => {
        const reqId = extractRequestedDeviceId(constraints);
        micCounter++;
        return makeMicStream(reqId ?? `default-mic-${micCounter}`, `mic-${micCounter}`);
      },
      nextContextInitialState: 'running',
    };

    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: (constraints: MediaStreamConstraints) => {
          activeHarness.getUserMediaCalls.push(constraints);
          return activeHarness.onGetUserMedia(constraints);
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('initialization and recording graph', () => {
    it('routes the selected mic through mic gain and analyser to the recording destination only', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-1');

      expect(activeHarness.contexts).toHaveLength(1);
      const ctx = activeHarness.contexts[0];
      const [micRecGain] = ctx.gainNodes;
      const recDest = ctx.destinations[0];
      const analyser = ctx.analysers[0];

      expect(ctx.sources).toHaveLength(1);
      const micSource = ctx.sources[0];
      // Mic source connects ONLY to the recording gain — never to the
      // speakers (ctx.destination).
      expect(Array.from(micSource.connections)).toEqual([micRecGain]);
      expect(micSource.connections.has(ctx.destination)).toBe(false);
      expect(Array.from(micRecGain.connections)).toEqual([analyser]);
      expect(Array.from(analyser.connections)).toEqual([recDest]);

      expect(engine.getRecordingAudioTrack()).toBe(
        recDest.stream.getAudioTracks()[0],
      );
      expect(engine.getRecordingStream()).toBe(recDest.stream);
      expect(engine.getRecordingAnalyser()).toBe(analyser);

      await engine.dispose();
    });

    it('requests the mic with echoCancellation and noiseSuppression enabled', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-1');

      expect(activeHarness.getUserMediaCalls).toHaveLength(1);
      const audio = activeHarness.getUserMediaCalls[0].audio as MediaTrackConstraints;
      expect(audio.echoCancellation).toBe(true);
      expect(audio.noiseSuppression).toBe(true);
      expect(audio.autoGainControl).toBe(false);
      expect(audio.deviceId).toEqual({ exact: 'mic-1' });
      expect(activeHarness.getUserMediaCalls[0].video).toBe(false);

      await engine.dispose();
    });

    it('exposes no phone-audio or detection API surface', () => {
      const engine = new AudioEngine() as unknown as Record<string, unknown>;
      expect(engine.setPhoneAudioStream).toBeUndefined();
      expect(engine.setPhoneAudioMixEnabled).toBeUndefined();
      expect(engine.connectPhoneStream).toBeUndefined();
      expect(engine.updateDetectorConfig).toBeUndefined();
      expect(engine.onClick).toBeUndefined();
      expect(engine.onTelemetry).toBeUndefined();
    });

    it('deduplicates concurrent init() calls into one context and one mic request', async () => {
      const gumDeferred = createDeferred<FakeMediaStream>();
      activeHarness.onGetUserMedia = () => gumDeferred.promise;

      const engine = new AudioEngine();
      const p1 = engine.init('mic-a');
      const p2 = engine.init('mic-a');
      await flushMicrotasks();

      expect(activeHarness.contexts).toHaveLength(1);
      expect(activeHarness.getUserMediaCalls).toHaveLength(1);

      gumDeferred.resolve(makeMicStream('mic-a'));
      await Promise.all([p1, p2]);
      expect(engine.getRecordingAudioTrack()).not.toBeNull();

      await engine.dispose();
    });

    it('propagates a mic permission error and closes the context', async () => {
      const permError = new Error('Permission denied');
      permError.name = 'NotAllowedError';
      activeHarness.onGetUserMedia = () => Promise.reject(permError);

      const engine = new AudioEngine();
      await expect(engine.init('mic-a')).rejects.toThrow('Permission denied');
      expect(activeHarness.contexts[0].state).toBe('closed');
      expect(engine.getRecordingAudioTrack()).toBeNull();
    });
  });

  describe('StrictMode dispose / re-init lifecycle', () => {
    it('stops the stale mic stream when dispose() runs while init() awaits getUserMedia()', async () => {
      const firstMicDeferred = createDeferred<FakeMediaStream>();
      const secondMicStream = makeMicStream('mic-2', 'mic-2');
      let gumCount = 0;
      activeHarness.onGetUserMedia = () => {
        gumCount++;
        return gumCount === 1
          ? firstMicDeferred.promise
          : Promise.resolve(secondMicStream);
      };

      const engine = new AudioEngine();
      const init1 = engine.init('mic-1');
      await flushMicrotasks();
      expect(activeHarness.contexts).toHaveLength(1);
      expect(activeHarness.getUserMediaCalls).toHaveLength(1);

      await engine.dispose();
      expect(activeHarness.contexts[0].state).toBe('closed');

      const init2 = engine.init('mic-2');
      await flushMicrotasks();

      const staleMicStream = makeMicStream('mic-1', 'stale-mic-1');
      firstMicDeferred.resolve(staleMicStream);
      await Promise.all([init1, init2]);

      expect(staleMicStream.getAudioTracks()[0].stopped).toBe(true);
      expect(activeHarness.contexts).toHaveLength(2);
      const [, ctx2] = activeHarness.contexts;
      expect(ctx2.state).toBe('running');
      expect(secondMicStream.getAudioTracks()[0].stopped).toBe(false);
      expect(engine.getRecordingAudioTrack()).toBe(
        ctx2.destinations[0].stream.getAudioTracks()[0],
      );

      await engine.dispose();
      expect(secondMicStream.getAudioTracks()[0].stopped).toBe(true);
    });
  });

  describe('setMicDevice()', () => {
    it('throws before init()', async () => {
      const engine = new AudioEngine();
      await expect(engine.setMicDevice('mic-x')).rejects.toThrow(
        'AudioEngine must be initialized',
      );
    });

    it('swaps the mic source, stopping the previous mic stream', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-a');
      const ctx = activeHarness.contexts[0];
      const [micRecGain] = ctx.gainNodes;
      const sourceA = ctx.sources[0];
      const streamA = sourceA.mediaStream;

      await engine.setMicDevice('mic-b');

      expect(ctx.sources).toHaveLength(2);
      const sourceB = ctx.sources[1];
      expect(Array.from(sourceB.connections)).toEqual([micRecGain]);
      expect(sourceA.connections.size).toBe(0);
      expect(streamA.getAudioTracks()[0].stopped).toBe(true);
      expect(engine.getRecordingAudioTrack()).toBe(
        ctx.destinations[0].stream.getAudioTracks()[0],
      );

      await engine.dispose();
    });

    it('falls back to an ideal deviceId when the exact device is gone', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-a');

      const gone = new Error('device gone');
      gone.name = 'OverconstrainedError';
      let calls = 0;
      activeHarness.onGetUserMedia = async (constraints) => {
        calls++;
        if (calls === 1) throw gone;
        return makeMicStream(extractRequestedDeviceId(constraints) ?? 'fallback');
      };

      await engine.setMicDevice('mic-missing');
      expect(calls).toBe(2);
      const retryAudio = activeHarness.getUserMediaCalls[2]
        .audio as MediaTrackConstraints;
      expect(retryAudio.deviceId).toEqual({ ideal: 'mic-missing' });
      expect(retryAudio.echoCancellation).toBe(true);
      expect(retryAudio.noiseSuppression).toBe(true);

      await engine.dispose();
    });
  });

  describe('playChime()', () => {
    it('routes the chime oscillator to the speakers only, never to the recording destination', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-1');
      const ctx = activeHarness.contexts[0];
      const recDest = ctx.destinations[0];

      engine.playChime('start');

      expect(ctx.oscillators).toHaveLength(1);
      const osc = ctx.oscillators[0];
      const chimeGain = ctx.gainNodes[1];
      expect(Array.from(osc.connections)).toEqual([chimeGain]);
      expect(Array.from(chimeGain.connections)).toEqual([ctx.destination]);
      expect(chimeGain.connections.has(recDest)).toBe(false);
      expect(osc.frequency.events.map((e) => e.value)).toEqual([520, 780]);
      expect(osc.startedAt).not.toBeNull();

      await engine.dispose();
    });

    it('is a no-op before init()', () => {
      const engine = new AudioEngine();
      expect(() => engine.playChime('marker')).not.toThrow();
      expect(activeHarness.contexts).toHaveLength(0);
    });
  });

  describe('dispose()', () => {
    it('stops mic tracks, closes the context, and clears the recording track', async () => {
      const engine = new AudioEngine();
      await engine.init('mic-1');
      const ctx = activeHarness.contexts[0];
      const micTrack = ctx.sources[0].mediaStream.getAudioTracks()[0];

      await engine.dispose();

      expect(micTrack.stopped).toBe(true);
      expect(ctx.state).toBe('closed');
      expect(engine.getRecordingAudioTrack()).toBeNull();
      expect(engine.getRecordingAnalyser()).toBeNull();
    });
  });
});
