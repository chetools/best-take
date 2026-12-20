import { describe, expect, it, vi } from 'vitest';
import {
  detectBestActiveMicrophone,
  rankMicrophonesForAutoSelect,
  type AudioContextLike,
} from './micAutoSelect';

function makeDevice(
  deviceId: string,
  label: string,
  groupId = '',
  kind: MediaDeviceKind = 'audioinput',
): MediaDeviceInfo {
  return {
    deviceId,
    groupId,
    kind,
    label,
    toJSON() {
      return { deviceId, groupId, kind, label };
    },
  };
}

interface MockStreamOpts {
  live?: boolean;
  muted?: boolean;
  samples?: number[];
}

function makeMockStream(
  opts: MockStreamOpts & { onStop?: () => void } = {},
): MediaStream & { __samples: number[] } {
  const stop = vi.fn(() => {
    opts.onStop?.();
  });
  const track = {
    readyState: opts.live === false ? 'ended' : 'live',
    muted: opts.muted === true,
    stop,
  } as unknown as MediaStreamTrack;
  return {
    __samples: opts.samples ?? [0, 0, 0, 0],
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream & { __samples: number[] };
}

function makeMockAudioContext(
  initialState: AudioContextState = 'running',
  resumeToState: AudioContextState = 'running',
) {
  let state: AudioContextState = initialState;
  const close = vi.fn(async () => {
    state = 'closed';
  });
  const resume = vi.fn(async () => {
    state = resumeToState;
  });
  const disconnect = vi.fn();

  const ctx: AudioContextLike = {
    get state() {
      return state;
    },
    resume,
    close,
    createMediaStreamSource(stream) {
      const mockStream = stream as MediaStream & { __samples?: number[] };
      return {
        connect(analyser) {
          (analyser as unknown as { __samples?: number[] }).__samples =
            mockStream.__samples;
        },
        disconnect,
      };
    },
    createAnalyser() {
      const analyser = {
        fftSize: 1024,
        __samples: [] as number[],
        getFloatTimeDomainData(array: Float32Array) {
          const src = analyser.__samples;
          for (let i = 0; i < array.length; i++) {
            array[i] = src.length > 0 ? src[i % src.length] : 0;
          }
        },
      };
      return analyser;
    },
  };

  return { ctx, close, resume, disconnect };
}

describe('rankMicrophonesForAutoSelect', () => {
  it('ranks built-in laptop mics ahead of default, USB, and virtual/loopback mics', () => {
    const devices = [
      makeDevice('cam1', 'FaceTime HD Camera', 'g-cam', 'videoinput'),
      makeDevice('vb', 'VB-Cable Virtual Output', 'g-vb'),
      makeDevice('usb', 'Blue Yeti USB Microphone', 'g-usb'),
      makeDevice('bt', 'AirPods Hands-Free AG Audio', 'g-bt'),
      makeDevice('builtin', 'MacBook Pro Microphone (Built-in)', 'g-builtin'),
      makeDevice('default', 'Default - Blue Yeti USB Microphone', 'g-other'),
    ];

    const ranked = rankMicrophonesForAutoSelect(devices);
    expect(ranked.map((d) => d.deviceId)).toEqual([
      'builtin',
      'default',
      'usb',
      'vb',
      'bt',
    ]);
  });

  it('drops communications alias and default duplicate sharing a groupId with a specific device', () => {
    const devices = [
      makeDevice('default', 'Default - Internal Microphone', 'g-laptop'),
      makeDevice('communications', 'Communications - Internal Microphone', 'g-laptop'),
      makeDevice('laptop-id', 'Internal Microphone (Realtek Audio)', 'g-laptop'),
      makeDevice('usb-id', 'USB Condenser Mic', 'g-usb'),
    ];

    const ranked = rankMicrophonesForAutoSelect(devices);
    expect(ranked.map((d) => d.deviceId)).toEqual(['laptop-id', 'usb-id']);
  });
});

describe('detectBestActiveMicrophone', () => {
  it('returns immediately after probing the active built-in laptop mic without touching other devices', async () => {
    const devices = [
      makeDevice('virtual-1', 'BlackHole 2ch', 'g1'),
      makeDevice('laptop-1', 'Built-in Laptop Microphone', 'g2'),
      makeDevice('usb-1', 'USB Desk Mic', 'g3'),
    ];

    const stoppedIds: string[] = [];
    const requestedIds: string[] = [];
    const { ctx, close, disconnect } = makeMockAudioContext('running');

    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const exact =
        typeof constraints.audio === 'object' &&
        constraints.audio &&
        typeof constraints.audio.deviceId === 'object' &&
        constraints.audio.deviceId &&
        'exact' in constraints.audio.deviceId
          ? String(constraints.audio.deviceId.exact)
          : 'default';
      requestedIds.push(exact);
      return makeMockStream({
        live: true,
        muted: false,
        samples: [0.02, -0.015, 0.03, -0.01],
        onStop: () => stoppedIds.push(exact),
      });
    });

    const result = await detectBestActiveMicrophone(devices, {
      getUserMedia,
      createAudioContext: () => ctx,
      sampleWindowMs: 25,
    });

    expect(result).not.toBeNull();
    expect(result?.deviceId).toBe('laptop-1');
    expect(result?.active).toBe(true);
    expect(result?.probedCount).toBe(1);
    expect(requestedIds).toEqual(['laptop-1']);
    expect(stoppedIds).toEqual(['laptop-1']);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('skips muted, dead, or constant-DC mics and selects the first active one', async () => {
    const devices = [
      makeDevice('laptop-muted', 'Internal Microphone', 'g1'),
      makeDevice('usb-silent', 'USB Silent Line-In', 'g2'),
      makeDevice('usb-dc', 'Broken DC Interface', 'g3'),
      makeDevice('usb-live', 'USB Active Microphone', 'g4'),
    ];

    const stoppedIds: string[] = [];
    const { ctx, close } = makeMockAudioContext('running');

    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const exact =
        typeof constraints.audio === 'object' &&
        constraints.audio &&
        typeof constraints.audio.deviceId === 'object' &&
        constraints.audio.deviceId &&
        'exact' in constraints.audio.deviceId
          ? String(constraints.audio.deviceId.exact)
          : 'default';

      if (exact === 'laptop-muted') {
        return makeMockStream({
          live: true,
          muted: true,
          samples: [0.1, -0.1],
          onStop: () => stoppedIds.push(exact),
        });
      }
      if (exact === 'usb-silent') {
        return makeMockStream({
          live: true,
          muted: false,
          samples: [0, 0, 0, 0],
          onStop: () => stoppedIds.push(exact),
        });
      }
      if (exact === 'usb-dc') {
        return makeMockStream({
          live: true,
          muted: false,
          samples: [0.5, 0.5, 0.5, 0.5],
          onStop: () => stoppedIds.push(exact),
        });
      }
      return makeMockStream({
        live: true,
        muted: false,
        samples: [0.005, -0.004, 0.008, -0.002],
        onStop: () => stoppedIds.push(exact),
      });
    });

    const result = await detectBestActiveMicrophone(devices, {
      getUserMedia,
      createAudioContext: () => ctx,
      sampleWindowMs: 25,
    });

    expect(result?.deviceId).toBe('usb-live');
    expect(result?.active).toBe(true);
    expect(result?.probedCount).toBe(4);
    expect(stoppedIds.sort()).toEqual([
      'laptop-muted',
      'usb-dc',
      'usb-live',
      'usb-silent',
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('falls back to the first live unmuted built-in mic when AudioContext remains suspended by autoplay', async () => {
    const devices = [
      makeDevice('laptop-1', 'Built-in Microphone', 'g1'),
      makeDevice('usb-1', 'USB Microphone', 'g2'),
    ];

    const stoppedIds: string[] = [];
    const { ctx, close } = makeMockAudioContext('suspended', 'suspended');

    const getUserMedia = vi.fn(async () =>
      makeMockStream({
        live: true,
        muted: false,
        samples: [0, 0, 0],
        onStop: () => stoppedIds.push('laptop-1'),
      }),
    );

    const result = await detectBestActiveMicrophone(devices, {
      getUserMedia,
      createAudioContext: () => ctx,
      sampleWindowMs: 25,
    });

    expect(result?.deviceId).toBe('laptop-1');
    expect(result?.active).toBe(false);
    expect(result?.probedCount).toBe(1);
    expect(stoppedIds).toEqual(['laptop-1']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('handles getUserMedia failures gracefully and picks the next working mic', async () => {
    const devices = [
      makeDevice('laptop-busy', 'Internal Microphone', 'g1'),
      makeDevice('usb-good', 'USB Headset Mic', 'g2'),
    ];

    const { ctx, close } = makeMockAudioContext('running');
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const exact =
        typeof constraints.audio === 'object' &&
        constraints.audio &&
        typeof constraints.audio.deviceId === 'object' &&
        constraints.audio.deviceId &&
        'exact' in constraints.audio.deviceId
          ? String(constraints.audio.deviceId.exact)
          : 'default';

      if (exact === 'laptop-busy') {
        throw new DOMException('Device busy', 'NotReadableError');
      }
      return makeMockStream({
        live: true,
        muted: false,
        samples: [0.01, -0.02, 0.015],
      });
    });

    const result = await detectBestActiveMicrophone(devices, {
      getUserMedia,
      createAudioContext: () => ctx,
      sampleWindowMs: 25,
    });

    expect(result?.deviceId).toBe('usb-good');
    expect(result?.active).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
