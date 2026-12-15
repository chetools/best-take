import { describe, expect, it, vi } from 'vitest';
import {
  applyMicSelection,
  buildStreamAfterAudioInit,
} from './audioReadiness';

describe('applyMicSelection', () => {
  it('initialises the engine with the chosen device from a cold state', async () => {
    const ensureAudio = vi.fn(async () => true);
    const setMicDevice = vi.fn(async () => {});
    await applyMicSelection('mic-42', {
      isAudioReady: () => false,
      setMicDevice,
      ensureAudio,
      onSwitchError: () => {},
      onSwitchSuccess: () => {},
    });
    expect(ensureAudio).toHaveBeenCalledTimes(1);
    expect(ensureAudio).toHaveBeenCalledWith('mic-42');
    expect(setMicDevice).not.toHaveBeenCalled();
  });

  it('switches device live when the engine is already ready', async () => {
    const ensureAudio = vi.fn(async () => true);
    const setMicDevice = vi.fn(async () => {});
    const onSwitchSuccess = vi.fn();
    await applyMicSelection('mic-7', {
      isAudioReady: () => true,
      setMicDevice,
      ensureAudio,
      onSwitchError: () => {},
      onSwitchSuccess,
    });
    expect(setMicDevice).toHaveBeenCalledTimes(1);
    expect(setMicDevice).toHaveBeenCalledWith('mic-7');
    expect(ensureAudio).not.toHaveBeenCalled();
    expect(onSwitchSuccess).toHaveBeenCalledTimes(1);
  });

  it('reports a failed live switch through onSwitchError', async () => {
    const failure = new Error('device busy');
    const onSwitchError = vi.fn();
    await applyMicSelection('mic-7', {
      isAudioReady: () => true,
      setMicDevice: async () => {
        throw failure;
      },
      ensureAudio: async () => true,
      onSwitchError,
      onSwitchSuccess: () => {},
    });
    expect(onSwitchError).toHaveBeenCalledWith(failure);
  });

  it('does nothing for an empty device id', async () => {
    const ensureAudio = vi.fn(async () => true);
    const setMicDevice = vi.fn(async () => {});
    await applyMicSelection('', {
      isAudioReady: () => false,
      setMicDevice,
      ensureAudio,
      onSwitchError: () => {},
      onSwitchSuccess: () => {},
    });
    expect(ensureAudio).not.toHaveBeenCalled();
    expect(setMicDevice).not.toHaveBeenCalled();
  });
});

describe('buildStreamAfterAudioInit', () => {
  it('initialises audio before building the stream', async () => {
    const order: string[] = [];
    const stream = { kind: 'stream' } as unknown as MediaStream;
    const result = await buildStreamAfterAudioInit({
      ensureAudio: async (deviceId) => {
        order.push(`audio:${deviceId}`);
        return true;
      },
      micDeviceId: 'mic-42',
      buildStream: () => {
        order.push('stream');
        return stream;
      },
    });
    expect(result).toBe(stream);
    expect(order).toEqual(['audio:mic-42', 'stream']);
  });

  it('passes undefined for the default microphone', async () => {
    const ensureAudio = vi.fn(async () => true);
    await buildStreamAfterAudioInit({
      ensureAudio,
      micDeviceId: '',
      buildStream: () => ({}) as unknown as MediaStream,
    });
    expect(ensureAudio).toHaveBeenCalledWith(undefined);
  });

  it('builds no stream when audio initialisation fails', async () => {
    const buildStream = vi.fn(() => ({}) as unknown as MediaStream);
    const result = await buildStreamAfterAudioInit({
      ensureAudio: async () => false,
      micDeviceId: 'mic-42',
      buildStream,
    });
    expect(result).toBeNull();
    expect(buildStream).not.toHaveBeenCalled();
  });
});
