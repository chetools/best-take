// Transcription adapter (plan step 4): the browser-only boundary around
// the copied ChemEScribe pipeline. BT-5 Phase C: Parakeet ONNX
// inference now runs in a dedicated Web Worker
// (transcribe-worker.js), so the page thread stays free to paint
// progress while a window is inferred. The worker returns raw
// chunks; glossary correction (correctWithLog) still runs here, so
// each chunk's corrected text, parts and applied records are
// produced exactly as before. If a Worker cannot be started, the
// adapter falls back to the original in-page inference path below.
// Browser only — not run by the Node tests (see README.md).

import * as ort from 'onnxruntime-web';
import { correctWithLog } from '../chemescribe-base/corrections.js';

ort.env.wasm.wasmPaths = new URL('./chemescribe-base/vendor/ort/', window.location.href).href;
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'warning';

export const FILE_WINDOW_S = 25;

// ---- Web Worker client -------------------------------------------------

let workerSeq = 0;

function workerCall(worker, message, transfer, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++workerSeq;
    const onMsg = (ev) => {
      const m = ev.data || {};
      if (m.id !== id) return;
      if (m.type === 'progress') { if (onProgress) onProgress(m.progress); return; }
      cleanup();
      if (m.type === 'error') reject(new Error(m.message || 'transcription worker error'));
      else resolve(m);
    };
    const onErr = (ev) => { cleanup(); reject(new Error(ev.message || 'transcription worker failed')); };
    const cleanup = () => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    worker.postMessage({ ...message, id }, transfer || []);
  });
}

async function loadModelInWorker(onProgress) {
  const worker = new Worker(new URL('./transcribe-worker.js', import.meta.url), { type: 'module' });
  await workerCall(worker, { type: 'load' }, [], onProgress);
  return { worker };
}

async function transcribePcmInWorker(handle, pcm, durationS, { onChunk, onWindow, startWindow = 0 } = {}) {
  const chunks = [];
  const nWindows = Math.max(1, Math.ceil(durationS / FILE_WINDOW_S));
  for (let w = Math.max(0, startWindow); w < nWindows; w++) {
    const wStart = w * FILE_WINDOW_S;
    const slice = pcm.subarray(
      Math.floor(wStart * 16000),
      Math.min(pcm.length, Math.ceil((wStart + FILE_WINDOW_S) * 16000)));
    if (!slice.length) break;
    const copy = Float32Array.from(slice);
    const res = await workerCall(handle.worker,
      { type: 'window', pcm: copy.buffer, windowStart: wStart }, [copy.buffer]);
    for (const chunk of res.rawChunks || []) {
      const item = correctedChunk(chunk, wStart);
      if (!item) continue;
      chunks.push(item);
      if (onChunk) onChunk(item, { done: item.end, total: durationS });
    }
    if (onWindow) onWindow(Math.min(durationS, wStart + FILE_WINDOW_S), durationS);
  }
  return chunks;
}

// ---- shared chunk shaping + in-page fallback ----------------------------

function correctedChunk(chunk, wStart) {
  const raw = (chunk.text || '').trim();
  if (!raw) return null;
  const corrected = correctWithLog(raw);
  const start = (Array.isArray(chunk.timestamp) && Number.isFinite(chunk.timestamp[0]))
    ? chunk.timestamp[0] : wStart;
  const end = (Array.isArray(chunk.timestamp) && Number.isFinite(chunk.timestamp[1]))
    ? chunk.timestamp[1] : start;
  return {
    start, end, raw,
    corrected: corrected.text,
    parts: corrected.parts,
    applied: corrected.applied,
  };
}

async function loadModelOnPage(onProgress) {
  const { fromHub } = await import('parakeet.js');
  return fromHub('parakeet-tdt-0.6b-v2', {
    backend: 'wasm',
    encoderQuant: 'int8',
    decoderQuant: 'int8',
    preprocessorBackend: 'js',
    cpuThreads: 1,
    progress: onProgress,
  });
}

async function transcribePcmOnPage(model, pcm, durationS, { onChunk, onWindow, startWindow = 0 } = {}) {
  const chunks = [];
  const nWindows = Math.max(1, Math.ceil(durationS / FILE_WINDOW_S));
  for (let w = Math.max(0, startWindow); w < nWindows; w++) {
    await new Promise((r) => setTimeout(r, 30));
    const wStart = w * FILE_WINDOW_S;
    const slice = pcm.subarray(
      Math.floor(wStart * 16000),
      Math.min(pcm.length, Math.ceil((wStart + FILE_WINDOW_S) * 16000)));
    if (!slice.length) break;
    const result = await model.transcribeLongAudio(slice, 16000, {
      returnTimestamps: true, timeOffset: wStart,
    });
    const rawChunks = (Array.isArray(result.chunks) && result.chunks.length)
      ? result.chunks
      : (result.text ? [{ text: result.text, timestamp: [wStart, wStart] }] : []);
    for (const chunk of rawChunks) {
      const item = correctedChunk(chunk, wStart);
      if (!item) continue;
      chunks.push(item);
      if (onChunk) onChunk(item, { done: item.end, total: durationS });
    }
    if (onWindow) onWindow(Math.min(durationS, wStart + FILE_WINDOW_S), durationS);
  }
  return chunks;
}

// ---- public API (unchanged signatures) ----------------------------------

export async function loadModel(onProgress) {
  try {
    return await loadModelInWorker(onProgress);
  } catch (err) {
    return loadModelOnPage(onProgress);
  }
}

// Transcribe 16 kHz mono PCM in windows. onChunk receives
// { start, end, raw, corrected, parts, applied } per chunk, in order;
// onWindow(doneSeconds, totalSeconds) reports progress after each window.
// startWindow (v2 cache resume): windows below this index are skipped.
export async function transcribePcm(model, pcm, durationS, opts = {}) {
  if (model && model.worker) return transcribePcmInWorker(model, pcm, durationS, opts);
  return transcribePcmOnPage(model, pcm, durationS, opts);
}
