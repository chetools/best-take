// IndexedDB recordings cache (SPEC, Webapp section).
//
// Store `recordings` in database `hw-signing-v2`, keyed by
// audio_sha256, holding
//   { audio_sha256, model, glossary, wavBlob,
//     chunks: [{start_s, end_s, raw, corrected}],
//     duration_s, created_at, windows_done, complete }
// The wavBlob and windows_done/complete fields extend the SPEC's
// listed record shape: the blob is what lets a later visit rebuild
// the submission ZIP and re-download the WAV without the source
// file, and the progress fields are what chunk-level resume needs.
//
// Chunks are the pipeline's corrected (glossary-applied) text BEFORE
// scrubbing. Nothing identifying is added by the cache: the record
// holds the recording the student already has on this machine, under
// its fingerprint. Two fields join the record in 2.8.0:
// transcription_run_id (the current transcription run's identifier,
// sent with the job — see cachekey.js) and sent_sketches (the
// irreversible per-package sketches of transcripts sent from this
// recording, for the page-side near-duplicate check — see
// sketch.js). One more joins in 2.9.0: pow_chain, the partial
// proof-of-work chain ({ bits, nonces } — one nonce per chunk, in
// chunk order; see pow.js and chain.js), so an interrupted
// transcription resumes its chain where it stopped and a restored
// recording carries its completed chain. Deleting the record drops
// the chain with it. Nothing else is stored in IndexedDB.
//
// All database access is lazy (inside the functions), so importing
// this module outside a browser is harmless.

import { cacheHit, resetStaleRecord, recordingFirstWords, mintRunId, liveSketches, sketchesForWorker, extendSketchExpiryForJob, setCachedChunk } from './cachekey.js';

export const CACHE_DB_NAME = 'hw-signing-v2';
export const CACHE_STORE = 'recordings';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE, { keyPath: 'audio_sha256' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    const tx = db.transaction(CACHE_STORE, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
    const out = await fn(tx.objectStore(CACHE_STORE));
    await done;
    return out;
  } finally {
    db.close();
  }
}

// The record for a fingerprint, or null when absent or when the
// record was made by a different model or glossary version.
export async function cacheGet(audioSha256, model, glossary) {
  if (!audioSha256) return null;
  const record = await withStore('readonly', (store) =>
    requestToPromise(store.get(audioSha256)));
  return cacheHit(record, model, glossary) ? record : null;
}

// Create the record for a freshly fingerprinted recording, if none
// exists yet. An existing record (e.g. a partial run) is kept. The
// source file name is kept with the record (this machine only, like
// the chunks) so a saved recording can be recognised in the list and
// at ZIP time; it is metadata from the student's own file and is
// scrubbed again wherever it is displayed.
export async function cacheInit(audioSha256, { model, glossary, wavBlob, duration_s, source_name }) {
  await withStore('readwrite', async (store) => {
    const existing = await requestToPromise(store.get(audioSha256));
    if (existing) {
      // Stale-version record reset (2.6.15): a record made by an
      // older model or glossary version is reset to a fresh
      // transcript state under the current versions — see
      // resetStaleRecord in cachekey.js.
      const reset = resetStaleRecord(existing,
        { model, glossary, wavBlob, duration_s, source_name });
      if (reset) { store.put(reset); return; }
      // Refresh the WAV blob — the bytes are identical by fingerprint,
      // but a partial record may predate the blob being kept.
      let dirty = false;
      // A record from before 2.8.0 has no run identifier: mint
      // one for the run its chunks belong to.
      if (!existing.transcription_run_id) {
        existing.transcription_run_id = mintRunId();
        dirty = true;
      }
      if (!existing.wavBlob && wavBlob) { existing.wavBlob = wavBlob; dirty = true; }
      if (!existing.source_name && source_name) {
        existing.source_name = source_name;
        dirty = true;
      }
      if (dirty) store.put(existing);
      return;
    }
    store.put({
      audio_sha256: audioSha256,
      model,
      glossary,
      wavBlob: wavBlob || null,
      chunks: [],
      duration_s: duration_s || 0,
      source_name: source_name || '',
      created_at: new Date().toISOString(),
      windows_done: 0,
      complete: false,
      transcription_run_id: mintRunId(),
      sent_sketches: [],
      pow_chain: null,
    });
  });
}

// Store one completed chunk (pipeline item shape: {start, end,
// raw, corrected}) at its chunk index. The write is keyed by
// index (2.9.5, setCachedChunk in cachekey.js): chunks arrive in
// transcription order, and re-writing an index — a window run
// again after an interruption, or a whole run repeated —
// replaces that chunk instead of appending a second copy.
export async function cachePutChunk(audioSha256, index, item) {
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record) return;
    record.chunks = setCachedChunk(record.chunks, index, item);
    store.put(record);
  });
}

// Record that the first n transcription windows are done, so an
// interrupted run resumes at window n instead of starting over. A
// window that produced no chunk still counts as done.
export async function cacheWindowDone(audioSha256, windowsDone) {
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record) return;
    if (windowsDone > (record.windows_done || 0)) {
      record.windows_done = windowsDone;
      store.put(record);
    }
  });
}

// Record one solved chain link (2.9.0): the nonce for chunk
// `index`, under the difficulty the chain is being solved at.
// Links arrive in order; the stored form is { bits, nonces }
// with nonces aligned by chunk index. A link stored under a
// different difficulty than the record's is not expected (the
// record's chain restarts when its run does); if it happens,
// the chain restarts from this link rather than mixing
// difficulties in one stored chain.
export async function cachePutChainLink(audioSha256, index, nonce, bits) {
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record) return;
    let chain = record.pow_chain;
    if (!chain || chain.bits !== bits || !Array.isArray(chain.nonces)) {
      chain = { bits, nonces: [] };
      record.pow_chain = chain;
    }
    chain.nonces[index] = String(nonce);
    store.put(record);
  });
}

// Mark the transcription complete for this recording.
export async function cacheComplete(audioSha256) {
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record) return;
    record.complete = true;
    store.put(record);
  });
}

// Summaries for the recordings list UI, newest first: date,
// duration, size, progress state, the source file name and the
// transcript's opening words — the two things a student recognises
// a recording by. Both are pre-scrub; the list UI scrubs them with
// the student's current removal list before display.
export async function cacheList() {
  const all = await withStore('readonly', (store) =>
    requestToPromise(store.getAll()));
  return (all || [])
    .map((r) => ({
      audio_sha256: r.audio_sha256,
      model: r.model,
      glossary: r.glossary,
      duration_s: r.duration_s || 0,
      size_bytes: r.wavBlob ? r.wavBlob.size : 0,
      created_at: r.created_at || '',
      chunks: (r.chunks || []).length,
      complete: !!r.complete,
      source_name: r.source_name || '',
      first_words: recordingFirstWords(r.chunks),
    }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

// ------------------------------------------------------------
// Sent-transcript sketches (Component A, 2.8.0). A sketch is
// { pkg, count, words: { wordHash: occurrences }, expires_at } —
// the irreversible sketch of one as-sent transcript (see
// sketch.js), stored in the recording's record, never in
// localStorage. The expiry is the sending job's Worker expiry
// (7 days ungraded, 180 days once graded), extended when the job
// is later seen graded (cacheExtendSketchExpiry). Since 2.9.4 a
// sketch also carries the sending job's identity — job_id,
// created_at, and the retrieval code when the send created the
// job (a duplicate response creates none) — so a near-duplicate
// refusal can name and highlight that job's row in the list
// (entryForSentSketch in jobs.js). Sketches stored before 2.9.4
// carry none of these and match no entry. Since 2.9.5 a sketch
// also carries the Worker address the send went to, and the
// near-duplicate check considers only sketches recorded for the
// Worker in the current link (sketchesForWorker in cachekey.js):
// a send to one grading service never refused a first send to
// another. Sketches stored before 2.9.5 carry no Worker address
// and never match; they expire on their own horizons.

// Store the sketch of a transcript just sent for `pkg`.
export async function cacheAddSentSketch(audioSha256, { pkg, sketch, expires_at, job_id, retrieval_code, created_at, worker }) {
  if (!audioSha256 || !sketch) return;
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record) return;
    const live = liveSketches(record.sent_sketches);
    live.push({
      pkg, count: sketch.count, words: sketch.words, expires_at: expires_at || '',
      job_id: job_id || '', retrieval_code: retrieval_code || '',
      created_at: created_at || '', worker: worker || '',
    });
    record.sent_sketches = live;
    store.put(record);
  });
}

// The live sketches stored for `pkg` on this recording that were
// sent to `worker` — the only sketches a send to that Worker is
// checked against (2.9.5).
export async function cacheSentSketches(audioSha256, pkg, worker) {
  if (!audioSha256) return [];
  const record = await withStore('readonly', (store) =>
    requestToPromise(store.get(audioSha256)));
  if (!record) return [];
  return sketchesForWorker(record.sent_sketches, pkg, worker);
}

// Extend the expiry of the one sketch belonging to job `jobId`
// to `expiresAt` where that is later than what is stored —
// called when that job is seen graded, whose horizon (180 days)
// replaces the ungraded one (7 days). Before 2.9.5 every sketch
// for the recording and package was extended; now only the
// graded job's own sketch is (extendSketchExpiryForJob in
// cachekey.js).
export async function cacheExtendSketchExpiry(audioSha256, jobId, expiresAt) {
  if (!audioSha256 || !expiresAt) return;
  await withStore('readwrite', async (store) => {
    const record = await requestToPromise(store.get(audioSha256));
    if (!record || !Array.isArray(record.sent_sketches)) return;
    const { sketches, changed } =
      extendSketchExpiryForJob(record.sent_sketches, jobId, expiresAt);
    if (changed) {
      record.sent_sketches = sketches;
      store.put(record);
    }
  });
}

export async function cacheDelete(audioSha256) {
  await withStore('readwrite', (store) => {
    store.delete(audioSha256);
  });
}
