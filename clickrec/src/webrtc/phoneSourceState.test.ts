import { describe, expect, it } from 'vitest';
import type { PeerConnectionStatus } from '../types/clickrec';
import { isWebRtcPhoneLive, resolveWebRtcToggle } from './phoneSourceState';

function fakeStream(id = 'phone-stream'): MediaStream {
  return { id } as unknown as MediaStream;
}

describe('phoneSourceState', () => {
  it('treats connected state with a live cached stream as live', () => {
    const stream = fakeStream();
    expect(isWebRtcPhoneLive('connected', stream)).toBe(true);
    expect(isWebRtcPhoneLive('connected', null)).toBe(false);
    expect(isWebRtcPhoneLive('disconnected', stream)).toBe(false);
    expect(isWebRtcPhoneLive('idle', stream)).toBe(false);
  });

  it('reinstates a live phone stream when switching back from another source without opening QR', () => {
    const stream = fakeStream();
    for (const currentSource of ['vdo', 'iriun', 'local', 'none'] as const) {
      expect(
        resolveWebRtcToggle({
          turningOn: true,
          currentSource,
          connectionState: 'connected',
          cachedPhoneStream: stream,
        }),
      ).toEqual({
        nextSource: 'phone',
        attachStream: stream,
        openQrModal: false,
      });
    }
  });

  it('opens the QR modal when no phone stream is live', () => {
    const states: PeerConnectionStatus[] = ['idle', 'waiting', 'connecting', 'disconnected', 'error'];
    for (const connectionState of states) {
      expect(
        resolveWebRtcToggle({
          turningOn: true,
          currentSource: 'vdo',
          connectionState,
          cachedPhoneStream: fakeStream(),
        }),
      ).toEqual({
        nextSource: 'phone',
        attachStream: null,
        openQrModal: true,
      });
    }

    expect(
      resolveWebRtcToggle({
        turningOn: true,
        currentSource: 'none',
        connectionState: 'connected',
        cachedPhoneStream: null,
      }),
    ).toEqual({
      nextSource: 'phone',
      attachStream: null,
      openQrModal: true,
    });
  });

  it('hides the preview when toggling WebRTC off while leaving other sources untouched', () => {
    const stream = fakeStream();
    expect(
      resolveWebRtcToggle({
        turningOn: false,
        currentSource: 'phone',
        connectionState: 'connected',
        cachedPhoneStream: stream,
      }),
    ).toEqual({
      nextSource: 'none',
      attachStream: null,
      openQrModal: false,
    });

    expect(
      resolveWebRtcToggle({
        turningOn: false,
        currentSource: 'local',
        connectionState: 'connected',
        cachedPhoneStream: stream,
      }),
    ).toEqual({
      nextSource: 'local',
      attachStream: null,
      openQrModal: false,
    });
  });
});
