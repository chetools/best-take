import { describe, expect, it } from 'vitest';
import { SourceStreamCache } from './sourceStreams';

function fakeStream(id: string): MediaStream {
  return { id } as unknown as MediaStream;
}

describe('SourceStreamCache', () => {
  it('keeps an independent stream per source kind', () => {
    const cache = new SourceStreamCache();
    const phone = fakeStream('phone');
    const local = fakeStream('local');
    cache.set('phone', phone);
    cache.set('local', local);
    expect(cache.get('phone')).toBe(phone);
    expect(cache.get('local')).toBe(local);
    expect(cache.has('local')).toBe(true);
  });

  it('switching selection never drops other cached streams', () => {
    const cache = new SourceStreamCache();
    const phone = fakeStream('phone');
    cache.set('phone', phone);
    // User toggles both sources off and on: the phone stream survives.
    expect(cache.streamForSelection('none')).toBeNull();
    expect(cache.streamForSelection('local')).toBeNull();
    expect(cache.streamForSelection('phone')).toBe(phone);
    expect(cache.has('phone')).toBe(true);
  });

  it('replaces a kind stream without touching the others, and clears on null', () => {
    const cache = new SourceStreamCache();
    const a = fakeStream('a');
    const b = fakeStream('b');
    const local = fakeStream('local');
    cache.set('phone', a);
    cache.set('local', local);
    cache.set('phone', b);
    expect(cache.get('phone')).toBe(b);
    expect(cache.get('local')).toBe(local);
    cache.set('phone', null);
    expect(cache.get('phone')).toBeNull();
    expect(cache.get('local')).toBe(local);
  });

  it('evicts streams whose video tracks have ended', () => {
    const cache = new SourceStreamCache();
    let readyState: MediaStreamTrackState = 'live';
    const liveStream = {
      id: 'cam',
      getVideoTracks: () => [{ readyState }],
    } as unknown as MediaStream;

    cache.set('local', liveStream);
    expect(cache.has('local')).toBe(true);
    expect(cache.get('local')).toBe(liveStream);

    readyState = 'ended';
    expect(cache.has('local')).toBe(false);
    expect(cache.get('local')).toBeNull();
  });
});
