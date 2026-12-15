// Proof of work as a chain woven through the transcription
// (webapp 2.9.0; Worker 2.10.0). This replaces the 2.8.0/2.9.0
// single-shot token, whose seed bound the finished transcript:
// every removal-list or picker edit changed that seed and
// restarted the search, so a student who edited late met a wait
// at Send. The token is eliminated entirely, not dual-accepted:
// Worker 2.10.0 treats a submission carrying the old token
// fields exactly like one carrying no proof (the teacher's
// decision of 2026-11-28), so nothing of the token remains in
// this module.
//
// The chain instead binds the transcription itself. As the
// transcription produces each chunk (piece), the page hashes the
// chunk's corrected (pre-scrub) text, and a solver finds one
// small proof per chunk, chained: link i's seed is
//
//   "chain:<audio_sha256>:<run_id>:<i>:<chunk_text_sha256>:<prev>"
//
// where <prev> is link (i-1)'s resulting digest in hex, or the
// genesis value below for link 0, and a link is a nonce whose
// SHA-256 over "<seed>:<nonce>" has at least the per-chunk
// difficulty in leading zero bits (the Worker serves the
// difficulty in its root response, as it served the old one).
//
// Two properties follow from the seed basis. First, the seeds
// use the pre-scrub chunk texts, so later removal-list and
// picker edits do NOT invalidate the chain: nothing restarts
// when the student edits, and there is no wait at Send beyond
// finishing any last links (each link's expected work is well
// under the time to transcribe one chunk). Second, there is no
// time bucket in the seeds: the old design needed one because a
// bare token could be stockpiled and replayed at leisure; a
// chain is bound to one transcription run (the run identifier
// is in every seed) and the Worker records the chain's final
// digest in the same spent-token store, so a chain is
// single-use — the run binding plus the spent record do the
// bucket's work.
//
// The per-chunk difficulty is constant, so the total price
// scales with the recording's length, like the transcription
// itself. Calibration (2026-11-28): the synchronous SHA-256
// below runs at 8.9e4 hashes/s in a worker on this project's
// sandbox VM over the ~243-byte chain input; 16 bits is an
// expected 2^16 hashes per link (~0.7 s at that rate), and a
// typical 40-minute recording (~96 chunks) totals ~2^22.6
// hashes — roughly the replaced token's 2^23.
//
// Nothing about this mechanism is named or explained on the
// page. Pure functions — Node-tested; the worker driver and the
// main-thread fallback live in chain.js.

import { sha256Bytes, leadingZeroBits } from './sha256sync.js';

// Fallback per-chunk difficulty, used only when the Worker's
// root response could not be read: the Worker's calibrated
// constant (Worker 2.10.0). The Worker is the authority; its
// response wins.
export const POW_CHAIN_FALLBACK_BITS = 16;

// The chain head's <prev>: a fixed genesis value, so link 0's
// seed has the same shape as every other link's.
export const CHAIN_GENESIS = '0'.repeat(64);

export function chainLinkSeed(audioSha256, runId, index, chunkTextSha256, prevDigestHex) {
  return `chain:${audioSha256}:${runId || ''}:${index}:${chunkTextSha256}:${prevDigestHex}`;
}

export function chainLinkDigest(audioSha256, runId, index, chunkTextSha256, prevDigestHex, nonce) {
  return sha256Bytes(
    `${chainLinkSeed(audioSha256, runId, index, chunkTextSha256, prevDigestHex)}:${nonce}`);
}

export function digestHex(digest) {
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function chainMeets(digest, bits) {
  return leadingZeroBits(digest) >= bits;
}

// One bounded slice of one link's search: try up to `budget`
// nonces starting at `start`. Returns { nonce, digestHex } when
// one meets the difficulty, else { next } — the nonce to resume
// from. The caller (worker driver or fallback) drives the loop.
export function chainSearchChunk(audioSha256, runId, index, chunkTextSha256, prevDigestHex, bits, start, budget) {
  for (let i = 0; i < budget; i++) {
    const nonce = start + i;
    const digest = chainLinkDigest(
      audioSha256, runId, index, chunkTextSha256, prevDigestHex, nonce);
    if (chainMeets(digest, bits)) {
      return { nonce: String(nonce), digestHex: digestHex(digest) };
    }
  }
  return { next: start + budget };
}

// ------------------------------------------------------------
// The binding link (2.9.5). The chunk links above bind the
// chain to the transcription run — its audio, its run
// identifier and its pre-scrub chunk texts — but not to the
// package the job is submitted under, nor to the transcript
// actually graded (the as-sent, scrubbed text), so a chain
// solved for one submission could be first spent on a job under
// a different package, or with a different graded transcript,
// provided the audio, run and chunk hashes matched. The binding
// link closes that gap WITHOUT touching the chunk links: it is
// one additional link, solved fresh at send time once the
// as-sent transcript is final, appended to the presented
// nonces (so the payload's nonces run one longer than the chunk
// count) and never written into the recording's stored chain —
// stored chains keep verifying exactly as before.
//
// Its seed is the chain-link seed construction with the link
// index set to the chunk count, the chunk-text hash replaced by
// the as-sent transcript's SHA-256, the previous digest set to
// the final chunk link's digest, and the resolved full package
// label appended as one more field:
//
//   "chain:<audio_sha256>:<run_id>:<count>:<transcript_sha256>:<final digest>:<pkg>"
//
// and, as for every link, the digest is the SHA-256 over
// "<seed>:<nonce>", at the chain's own difficulty. The Worker
// verifies it from the job body's own fields (pkg, the
// transcript it carries, and the chunk proof) before it spends
// the chain.
export function chainBindingSeed(audioSha256, runId, index, transcriptSha256, prevDigestHex, pkg) {
  return `${chainLinkSeed(audioSha256, runId, index, transcriptSha256, prevDigestHex)}:${pkg}`;
}

export function chainBindingDigest(audioSha256, runId, index, transcriptSha256, prevDigestHex, pkg, nonce) {
  return sha256Bytes(
    `${chainBindingSeed(audioSha256, runId, index, transcriptSha256, prevDigestHex, pkg)}:${nonce}`);
}

// One bounded slice of the binding link's search, mirroring
// chainSearchChunk.
export function chainSearchBinding(audioSha256, runId, index, transcriptSha256, prevDigestHex, pkg, bits, start, budget) {
  for (let i = 0; i < budget; i++) {
    const nonce = start + i;
    const digest = chainBindingDigest(
      audioSha256, runId, index, transcriptSha256, prevDigestHex, pkg, nonce);
    if (chainMeets(digest, bits)) {
      return { nonce: String(nonce), digestHex: digestHex(digest) };
    }
  }
  return { next: start + budget };
}
