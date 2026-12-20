import { describe, expect, it } from 'vitest';
import type { TakePipSnapshot } from '../../combined/project';
import { DEFAULT_IMAGE_TRANSFORM } from '../types/images';
import { computeImageDrawGeometry, resolvePipSnapshotAtTime } from './imageRender';

describe('imageRender', () => {
  it('computes contain-fitted full-frame geometry including 90-deg rotation and crop', () => {
    const base = DEFAULT_IMAGE_TRANSFORM(1000, 2000); // portrait 1:2
    const rotated = {
      ...base,
      fitMode: 'full-frame' as const,
      rotationDeg: 90,
      crop: { x: 0.1, y: 0.2, w: 0.8, h: 0.5 },
    };
    const geom = computeImageDrawGeometry(rotated, 1000, 2000, 1920, 1080);

    expect(geom.sx).toBeCloseTo(100, 5);
    expect(geom.sy).toBeCloseTo(400, 5);
    expect(geom.sw).toBeCloseTo(800, 5);
    expect(geom.sh).toBeCloseTo(1000, 5);
    // Rotated by 90 deg: effective width on stage is drawH (<= 1920), height is drawW (<= 1080)
    expect(geom.drawW).toBeLessThanOrEqual(1080.01);
    expect(geom.drawH).toBeLessThanOrEqual(1920.01);
    expect(geom.cx).toBe(960);
    expect(geom.cy).toBe(540);
  });

  it('clamps custom-box coordinates and crop sizes safely', () => {
    const t = {
      ...DEFAULT_IMAGE_TRANSFORM(1600, 900),
      fitMode: 'custom-box' as const,
      boxRect: { x: -0.2, y: 0.8, w: 0.5, h: 0.5 },
      crop: { x: 0.9, y: 0.9, w: 0.01, h: 0.01 },
    };
    const geom = computeImageDrawGeometry(t, 1600, 900, 1280, 720);
    expect(geom.stageBox.x).toBe(0);
    expect(geom.stageBox.y).toBeCloseTo(0.5, 5);
    expect(geom.drawW).toBeCloseTo(640, 5);
    expect(geom.drawH).toBeCloseTo(360, 5);
    expect(geom.sw).toBeCloseTo(80, 5); // min crop 0.05 * 1600
    expect(geom.sh).toBeCloseTo(45, 5); // min crop 0.05 * 900
  });

  it('resolves latest PiP snapshot at or before timestamp', () => {
    const history: TakePipSnapshot[] = [
      {
        timeSec: 0,
        preset: 'bottom-right',
        freeformRect: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 },
        swapped: false,
        hasSecondary: true,
      },
      {
        timeSec: 5.5,
        preset: 'side-by-side',
        freeformRect: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 },
        swapped: true,
        hasSecondary: true,
      },
      {
        timeSec: 12,
        preset: 'main-only',
        freeformRect: { x: 0.6, y: 0.6, w: 0.3, h: 0.3 },
        swapped: false,
        hasSecondary: false,
      },
    ];
    expect(resolvePipSnapshotAtTime(undefined, 2)).toBeNull();
    expect(resolvePipSnapshotAtTime(history, 0)?.preset).toBe('bottom-right');
    expect(resolvePipSnapshotAtTime(history, 5.4)?.preset).toBe('bottom-right');
    expect(resolvePipSnapshotAtTime(history, 5.5)?.preset).toBe('side-by-side');
    expect(resolvePipSnapshotAtTime(history, 15)?.preset).toBe('main-only');
  });
});
