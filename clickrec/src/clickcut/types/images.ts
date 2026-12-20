export type ImageBackground = 'white' | 'dark';
export type ImageFitMode = 'full-frame' | 'custom-box';

export interface ImageCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ImageBoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ImageTransform {
  fitMode: ImageFitMode;
  boxRect: ImageBoxRect;
  crop: ImageCropRect;
  rotationDeg: number;
  background: ImageBackground;
}

export const DEFAULT_IMAGE_DURATION_SEC = 5;
export const MIN_IMAGE_DURATION_SEC = 0.5;
export const MAX_IMAGE_DURATION_SEC = 3600;

export const MIN_IMAGE_CROP_SIZE = 0.05;
export const MIN_IMAGE_BOX_SIZE = 0.08;

export interface TakeImageOverlay {
  id: string;
  imageFilename: string;
  imageFile?: File;
  startSec: number;
  endSec: number;
  naturalWidth: number;
  naturalHeight: number;
  transform: ImageTransform;
}

export type SerializedTakeOverlay = Omit<TakeImageOverlay, 'imageFile'>;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function clampImageCropRect(crop: ImageCropRect): ImageCropRect {
  const w = clamp(crop.w, MIN_IMAGE_CROP_SIZE, 1);
  const h = clamp(crop.h, MIN_IMAGE_CROP_SIZE, 1);
  const x = clamp(crop.x, 0, Math.max(0, 1 - w));
  const y = clamp(crop.y, 0, Math.max(0, 1 - h));
  return { x, y, w, h };
}

export function clampImageBoxRect(rect: ImageBoxRect): ImageBoxRect {
  const w = clamp(rect.w, MIN_IMAGE_BOX_SIZE, 1);
  const h = clamp(rect.h, MIN_IMAGE_BOX_SIZE, 1);
  const x = clamp(rect.x, 0, Math.max(0, 1 - w));
  const y = clamp(rect.y, 0, Math.max(0, 1 - h));
  return { x, y, w, h };
}

export function normalizeRotationDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let norm = ((deg % 360) + 360) % 360;
  if (norm > 180) norm -= 360;
  return Math.round(norm * 10) / 10;
}

export function clampImageDurationSec(sec: number): number {
  if (!Number.isFinite(sec)) return DEFAULT_IMAGE_DURATION_SEC;
  return Math.round(clamp(sec, MIN_IMAGE_DURATION_SEC, MAX_IMAGE_DURATION_SEC) * 100) / 100;
}

export function defaultBoxRectForImage(naturalW: number, naturalH: number): ImageBoxRect {
  const stageAspect = 16 / 9;
  const imgAspect =
    Number.isFinite(naturalW) && Number.isFinite(naturalH) && naturalW > 0 && naturalH > 0
      ? naturalW / naturalH
      : stageAspect;

  let w = 0.6;
  let h = (w * stageAspect) / imgAspect;
  if (h > 0.82) {
    h = 0.82;
    w = (h * imgAspect) / stageAspect;
  }
  w = clamp(w, MIN_IMAGE_BOX_SIZE, 0.92);
  h = clamp(h, MIN_IMAGE_BOX_SIZE, 0.92);
  return {
    x: (1 - w) / 2,
    y: (1 - h) / 2,
    w,
    h,
  };
}

export function DEFAULT_IMAGE_TRANSFORM(naturalW: number, naturalH: number): ImageTransform {
  return {
    fitMode: 'full-frame',
    boxRect: defaultBoxRectForImage(naturalW, naturalH),
    crop: { x: 0, y: 0, w: 1, h: 1 },
    rotationDeg: 0,
    background: 'white',
  };
}
