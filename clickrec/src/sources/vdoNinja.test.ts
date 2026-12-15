import { describe, expect, it } from 'vitest';
import {
  buildVdoDirectorUrl,
  findIriunCamera,
  generateVdoRoomId,
  isIriunCameraLabel,
} from './vdoNinja';

describe('generateVdoRoomId', () => {
  it('produces a clickrec- prefixed id', () => {
    expect(generateVdoRoomId()).toMatch(/^clickrec-[a-z2-9]{12}$/);
  });

  it('produces different ids on successive calls', () => {
    expect(generateVdoRoomId()).not.toBe(generateVdoRoomId());
  });
});

describe('buildVdoDirectorUrl', () => {
  it('builds the director link for the room', () => {
    expect(buildVdoDirectorUrl('clickrec-abc123')).toBe(
      'https://vdo.ninja/?director=clickrec-abc123',
    );
  });

  it('rejects an empty room id', () => {
    expect(() => buildVdoDirectorUrl('  ')).toThrow();
  });
});

describe('isIriunCameraLabel', () => {
  it('matches Iriun labels case-insensitively', () => {
    expect(isIriunCameraLabel('Iriun Webcam')).toBe(true);
    expect(isIriunCameraLabel('iriun webcam 2')).toBe(true);
    expect(isIriunCameraLabel('Full HD webcam (Iriun)')).toBe(true);
  });

  it('does not match other cameras or empty labels', () => {
    expect(isIriunCameraLabel('FaceTime HD Camera')).toBe(false);
    expect(isIriunCameraLabel('')).toBe(false);
    expect(isIriunCameraLabel(undefined)).toBe(false);
    expect(isIriunCameraLabel(null)).toBe(false);
  });
});

describe('findIriunCamera', () => {
  it('returns the index of the Iriun camera', () => {
    const cameras = [{ label: 'USB Camera' }, { label: 'Iriun Webcam' }];
    expect(findIriunCamera(cameras)).toBe(1);
  });

  it('returns -1 when no Iriun camera is present', () => {
    expect(findIriunCamera([{ label: 'USB Camera' }])).toBe(-1);
    expect(findIriunCamera([])).toBe(-1);
  });
});
