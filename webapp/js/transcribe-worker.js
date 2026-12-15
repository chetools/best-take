// Parakeet ONNX inference in a dedicated Web Worker (BT-5 Phase C).
// Before this change, inference ran on the page's main thread and
// blocked painting between 25 s windows. This module worker owns
// the ONNX Runtime session and the Parakeet model; the page-side
// adapter (transcribe.js) posts one window of 16 kHz mono PCM at
// a time and receives the raw chunks back. Glossary correction
// stays on the page side (corrections.js), so corrected text,
// parts and applied records are produced exactly as before.
//
// Protocol (plain objects):
//   page -> worker { type: 'load', id }
//   worker -> page { type: 'progress', id, progress }
//                  { type: 'loaded', id } | { type: 'error', id, message }
//   page -> worker { type: 'window', id, pcm: ArrayBuffer, windowStart }
//   worker -> page { type: 'window-done', id, rawChunks: [{text, timestamp}] }
//                  | { type: 'error', id, message }
//
// The vendored libraries are imported by relative path: a module
// worker does not see the page's import map, so the bare specifiers
// used by transcribe.js ('onnxruntime-web', 'parakeet.js') are
// resolved here to the same vendored files the import map names.

import * as ort from '../chemescribe-base/vendor/ort/ort.wasm.min.mjs';

ort.env.wasm.wasmPaths = new URL('../chemescribe-base/vendor/ort/', self.location.href).href;
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'warning';

let model = null;

self.onmessage = async (ev) => {
  const m = ev.data || {};
  try {
    if (m.type === 'load') {
      const { fromHub } = await import('../chemescribe-base/vendor/parakeet/src/index.js');
      model = await fromHub('parakeet-tdt-0.6b-v2', {
        backend: 'wasm',
        encoderQuant: 'int8',
        decoderQuant: 'int8',
        preprocessorBackend: 'js',
        cpuThreads: 1,
        progress: (progress) => self.postMessage({ type: 'progress', id: m.id, progress }),
      });
      self.postMessage({ type: 'loaded', id: m.id });
      return;
    }
    if (m.type === 'window') {
      if (!model) throw new Error('transcription model is not loaded');
      const pcm = new Float32Array(m.pcm);
      const result = await model.transcribeLongAudio(pcm, 16000, {
        returnTimestamps: true, timeOffset: m.windowStart,
      });
      const rawChunks = (Array.isArray(result.chunks) && result.chunks.length)
        ? result.chunks.map((c) => ({ text: c.text || '', timestamp: c.timestamp || null }))
        : (result.text ? [{ text: result.text, timestamp: [m.windowStart, m.windowStart] }] : []);
      self.postMessage({ type: 'window-done', id: m.id, rawChunks });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String((err && err.message) || err) });
  }
};
