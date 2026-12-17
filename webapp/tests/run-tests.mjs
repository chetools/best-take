// Node tests for the HW Signing v2 webapp's pure-logic modules.
// Run: node tests/run-tests.mjs   (from the webapp folder)
// Browser-only parts (Web Audio decode, the Parakeet model run,
// IndexedDB, the YouTube IFrame player, push) are not exercised here;
// see README.md.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

import { parseConfig, buildConfigLink, normaliseWorkerBase, VERSION, isGoogleChrome } from '../js/config.js';
import { correctText, correctWithLog, resolveDocumentTranscript, PAIRS, RULES } from '../chemescribe-base/corrections.js';
import { sha256Hex } from '../js/hash.js';
import {
  parseScrubWords, scrubText, scrubChunks, scrubMetadata,
  canonicalTranscript, legacyCanonicalTranscript, formatDuration,
  entryAppearances, scrubTextSelective, scrubChunksSelective, PICKER_THRESHOLD,
  removalSegments, resolveDocumentChunks,
} from '../js/transcript.js';
import { sha256Bytes, leadingZeroBits } from '../js/sha256sync.js';
import {
  SCRUB_LIST_KEY, PICKER_SELECTIONS_KEY,
  loadScrubList, saveScrubList,
  loadPickerSelections, savePickerSelections, dropPickerSelections,
} from '../js/persist.js';
import {
  chainLinkSeed, chainLinkDigest, chainMeets, digestHex, CHAIN_GENESIS,
  POW_CHAIN_FALLBACK_BITS,
  chainBindingSeed, chainBindingDigest,
} from '../js/pow.js';
import {
  createChainState, chainAddChunk, chainTryAdoptNonce, chainSolvedCount,
  chainNextUnsolved, chainComplete, chainProof, chainFinalDigest,
  chainWhenComplete, solveChainOnMainThread, startChainSolver,
  solveChainBinding,
} from '../js/chain.js';
import { normaliseWords, buildSketch, buildWordCounts, addedWords, ADDED_WORDS_THRESHOLD, nearestSketch } from '../js/sketch.js';
import {
  VERSIONS, FINGERPRINT_FILE_NAME, assemblePackage, parsePackageVerification,
  chunksFromCanonical, formatTranscriptTimestamp,
} from '../js/package.js';
import { encodeWavPcm16, pcmFromWavBytes, wavDurationS, channelsToMono, createStreamResampler, decodeFileTo16kMono } from '../js/media.js';
import {
  isMp4FamilyFile, tier2BlockReason, webCodecsCodecString,
  decoderSpecificInfo, planesToChannels, demuxMp4Audio, decodeMp4WithWebCodecs,
} from '../js/media-mp4.js';
import { cacheKey, cacheHit, resetStaleRecord, toCachedChunk, fromCachedChunk, recordingFirstWords, mintRunId, liveSketches, setCachedChunk, sketchesForWorker, extendSketchExpiryForJob } from '../js/cachekey.js';
import { crc32, crc32Async, buildZipBytes, buildZipBytesAsync, ZIP_DOS_DATE, ZIP_DOS_TIME, submissionZipName } from '../js/zip.js';
import {
  RETRIEVAL_CODE_RE, parseYouTubeVideoId, canonicalWatchUrl,
  validateJobPayload, buildJobPayload,
  loadJobEntries, saveJobEntries, addJobEntry, removeJobEntry, pruneExpiredEntries,
  submitJob, fetchJobStatus, finalizeJob, fetchHomework,
  bundleChromaprintSha, verifyFingerprintContents,
  collapseSameJobEntries, entryForSentSketch,
  generateRetrievalToken, RECOVERY_TOKEN_LENGTH, entryPollable,
} from '../js/jobs.js';
import { encodeRawFingerprint, decodeRawFingerprint } from '../js/fingerprint.js';
import {
  createYouTubeApiLoader, previewErrorMessage,
  isValidYouTubeVideoId, canEmbedYouTubeIframe, buildYouTubeEmbedUrl, buildYouTubeThumbnailUrl, createYouTubeEmbedIframe,
  createReadyWatchdog,
  YT_API_URL, YT_API_TIMEOUT_MS, YT_PLAYER_READY_TIMEOUT_MS,
  PREVIEW_LOAD_MESSAGE, PREVIEW_EMBED_MESSAGE, PREVIEW_UNAVAILABLE_MESSAGE,
  PREVIEW_BROWSER_UNSUPPORTED_MESSAGE,
} from '../js/ytapi.js';

let passed = 0, failed = 0, skipped = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS', name);
  } catch (err) {
    failed += 1;
    console.log('FAIL', name, '—', err.message);
  }
}
function skip(name, why) {
  skipped += 1;
  console.log('SKIP', name, '—', why);
}

const nodeSha256 = (text) =>
  createHash('sha256').update(text, 'utf8').digest('hex');
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

/* ---------------- config ---------------- */

await test('config: parses a full teacher link, including ph', () => {
  const cfg = parseConfig('?w=https%3A%2F%2Fhw.example.workers.dev%2F&pkg=hw3+v2&ph=' + SHA_A + '&course=CHE%203025&asg=HW3');
  assert.equal(cfg.worker, 'https://hw.example.workers.dev');
  assert.equal(cfg.pkg, 'hw3 v2');
  assert.equal(cfg.ph, SHA_A);
  assert.equal(cfg.course, 'CHE 3025');
  assert.equal(cfg.asg, 'HW3');
  assert.equal(cfg.setup, false);
});

await test('config: missing parameters are null; setup flag read', () => {
  const cfg = parseConfig('?setup=1');
  assert.equal(cfg.worker, null);
  assert.equal(cfg.pkg, null);
  assert.equal(cfg.ph, null);
  assert.equal(cfg.setup, true);
});

await test('config: built link round-trips through parse, with ph', () => {
  const link = buildConfigLink('https://pages.example/grade/index.html', {
    worker: 'https://hw.example.workers.dev/', pkg: 'hw3 v2', ph: SHA_B,
    course: 'CHE 3025', asg: 'HW 3',
  });
  const cfg = parseConfig(new URL(link).search);
  assert.equal(cfg.worker, 'https://hw.example.workers.dev');
  assert.equal(cfg.pkg, 'hw3 v2');
  assert.equal(cfg.ph, SHA_B);
  assert.equal(cfg.course, 'CHE 3025');
  assert.equal(cfg.asg, 'HW 3');
  assert.equal(normaliseWorkerBase('https://x.dev///'), 'https://x.dev');
  assert.ok(!link.includes('pkgurl'), 'v2 links carry no pkgurl');
});

await test('config: worker address must be a plain https address (2.6.12)', () => {
  assert.equal(parseConfig('?w=http%3A%2F%2Fhw.example.workers.dev').worker, null);
  assert.equal(parseConfig('?w=http%3A%2F%2F127.0.0.1%3A8787').worker, 'http://127.0.0.1:8787');
  assert.equal(parseConfig('?w=https%3A%2F%2Fuser%3Apass%40hw.example.workers.dev').worker, null);
  assert.equal(normaliseWorkerBase('https://x.dev/?next=1'), null);
  assert.equal(normaliseWorkerBase('https://x.dev/#frag'), null);
  assert.equal(normaliseWorkerBase('not a url'), null);
  assert.equal(normaliseWorkerBase('https://x.dev/base///'), 'https://x.dev/base');
});

await test('config: Chrome gate admits Google Chrome only, as in ClickRec/ClickCut (2.9.10)', () => {
  const chromeWin = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  assert.equal(isGoogleChrome(chromeWin), true, 'desktop Chrome admitted');
  assert.equal(isGoogleChrome('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), true, 'macOS Chrome admitted');
  assert.equal(isGoogleChrome(chromeWin + ' Edg/131.0.0.0'), false, 'Edge excluded by its own token');
  assert.equal(isGoogleChrome(chromeWin + ' OPR/116.0.0.0'), false, 'Opera excluded by its own token');
  assert.equal(isGoogleChrome('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36'), false, 'Samsung Internet excluded by its own token');
  assert.equal(isGoogleChrome(chromeWin + ' YaBrowser/24.12.0.0'), false, 'Yandex Browser excluded by its own token');
  assert.equal(isGoogleChrome('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'), false, 'Firefox excluded');
  assert.equal(isGoogleChrome('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15'), false, 'Safari excluded');
  assert.equal(isGoogleChrome('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'), false, 'Chrome on iOS (CriOS) excluded');
  assert.equal(isGoogleChrome(''), false, 'empty user agent excluded');
  assert.equal(isGoogleChrome(undefined), false, 'missing user agent excluded');
});

await test('wiring: the capability gate is the first screen and start-up is gated (BT-3)', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('id="capabilityGate"'), 'gate section present in the page');
  assert.ok(index.includes('missing a feature this app needs'), 'gate states the missing-capability reason (BT-3)');
  assert.ok(index.indexOf('id="capabilityGate"') < index.indexOf('id="homeworkSection"'),
    'gate section stands before the app sections');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('detectCapabilities(window).ok'), 'main.js applies capability detection (BT-3)');
  assert.ok(main.includes('if (capsOk) setInterval(refreshJobs, 5000)'), 'jobs poll runs only when capabilities pass');
  assert.ok(main.includes('if (capsOk) loadHomework()'), 'homework fetch runs only when capabilities pass');
  assert.ok(main.includes('if (capsOk && cfg.worker)'), 'Worker-info fetch runs only when capabilities pass');
  assert.ok(main.includes('if (capsOk) {\n  renderConfig();'), 'boot renders and the model load run only when capabilities pass');
});

await test('job entries: polled only against their creating Worker (2.6.12)', () => {
  const prod = 'https://hw-grading.carloscomail.workers.dev';
  const other = 'https://attacker.example';
  assert.equal(entryPollable({ worker: prod }, prod), true);
  assert.equal(entryPollable({ worker: prod }, other), false);
  assert.equal(entryPollable({ worker: other }, prod), false);
  assert.equal(entryPollable({}, prod), true);   // legacy entry, production Worker
  assert.equal(entryPollable({}, other), false); // legacy entry, foreign Worker
  assert.equal(entryPollable({ worker: prod }, null), false);
});

await test('scrub: separator variants of a removal entry match (2.6.12)', () => {
  assert.equal(scrubText('my partner Ann Marie Lee helped', ['Ann-Marie Lee']).text,
    'my partner helped');
  assert.equal(scrubText('presented by Ann, Marie Lee today', ['Ann-Marie Lee']).text,
    'presented by today');
});

await test('package: grades are escaped like every other bundle field (2.6.12)', () => {
  const html = assemblePackage({
    youtubeLink: '', audioFileName: 'submission-audio.wav', durationS: 5,
    chunks: [{ start: 0, text: 'x' }],
    bundle: { completeness: '</span><script>alert(1)</script>', accuracy: 5,
      critique: 'ok', job_id: 'j', pkg: 'p v1', pkg_content_sha256: SHA_A,
      audio_sha256: SHA_B, transcript_sha256: SHA_C, critique_sha256: SHA_A,
      youtube_video_sha256: 'none', t: '2026-01-01T00:00:00.000Z', receipt: 'r' },
  });
  assert.ok(!html.includes('<script>alert(1)</script>'), 'grade payload not present verbatim');
  assert.ok(html.includes('&lt;script&gt;'), 'grade payload is escaped');
});

/* ---------------- scrub + canonical + checksum ---------------- */

const rawChunks = [
  { start: 0, raw: 'Hi I am Jordan Lee and this is my homework',
    corrected: 'Hi I am Jordan Lee and this is my homework' },
  { start: 25, raw: 'jordan lee explains the reflux ratio, with JORDAN watching',
    corrected: 'Jordan Lee explains the reflux ratio, with JORDAN watching' },
];

await test('scrub: every occurrence removed, any case, chunks and metadata', () => {
  const words = parseScrubWords('Jordan Lee\njordan');
  const sc = scrubChunks(rawChunks, words);
  assert.equal(sc[0].text, 'Hi I am and this is my homework');
  assert.ok(!/jordan/i.test(sc[0].text) && !/jordan/i.test(sc[1].text));
  assert.equal(scrubMetadata('jordan-lee-hw3.mp4', words), '-hw3.mp4'); // 2.6.12: separator variants match, so the full name goes
  assert.equal(scrubMetadata('Jordan Lee hw3.mp4', words), 'hw3.mp4');
});

await test('scrub: whole-word only; punctuation spacing repaired', () => {
  const { text } = scrubText('Annette and Ann went home , then left .', ['Ann']);
  assert.equal(text, 'Annette and went home, then left.');
});

await test('canonical: one chunk per line with its [mm:ss] marker, LF, no trailing spaces or newline', () => {
  const sc = scrubChunks(rawChunks, parseScrubWords('Jordan Lee, jordan'));
  const canon = canonicalTranscript(sc);
  assert.equal(canon,
    '[00:00] Hi I am and this is my homework\n[00:25] explains the reflux ratio, with watching');
  assert.ok(!canon.endsWith('\n'));
  assert.ok(!/ \n/.test(canon));
  // The pre-2.4.2 markerless form remains available for verifying
  // bundles graded before the markers were incorporated.
  assert.equal(legacyCanonicalTranscript(sc),
    'Hi I am and this is my homework\nexplains the reflux ratio, with watching');
});

await test('checksum: matches an independent Node recomputation', async () => {
  const sc = scrubChunks(rawChunks, parseScrubWords('Jordan Lee, jordan'));
  const canon = canonicalTranscript(sc);
  assert.equal(await sha256Hex(canon), nodeSha256(canon));
  assert.equal(await sha256Hex(new Uint8Array([1, 2, 3])), nodeSha256(Buffer.from([1, 2, 3])));
});

await test('duration format: seconds, SI symbol, one decimal', () => {
  assert.equal(formatDuration(754.04), '754.0 s');
  assert.equal(formatDuration(58), '58.0 s');
});

/* ---------------- WAV ---------------- */

await test('wav: header, size and duration agree', () => {
  const samples = new Float32Array(16000); // 1 s of silence
  const wav = encodeWavPcm16(samples);
  assert.equal(wav.length, 44 + 32000);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), 'WAVE');
  assert.equal(wavDurationS(wav), 1);
});

await test('wav: pcmFromWavBytes inverts encodeWavPcm16 within int16 quantisation (2.6.14)', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25, -0.125]);
  const back = pcmFromWavBytes(encodeWavPcm16(samples));
  assert.equal(back.length, samples.length);
  for (let i = 0; i < samples.length; i++) {
    assert.ok(Math.abs(back[i] - samples[i]) <= 1 / 32767,
      'sample ' + i + ' round-trips');
  }
  assert.equal(pcmFromWavBytes(new Uint8Array(10)).length, 0);
});

await test('cache reset: a stale-version record resets to a fresh transcript state (2.6.15)', () => {
  const stale = {
    audio_sha256: SHA_A, model: 'old-model', glossary: VERSIONS.glossary,
    wavBlob: 'old-blob', chunks: [{ start_s: 0, end_s: 25, raw: 'r', corrected: 'c' }],
    duration_s: 50, source_name: 'take.mp4', created_at: '2026-01-01T00:00:00Z',
    windows_done: 2, complete: true,
  };
  const reset = resetStaleRecord(stale, {
    model: VERSIONS.model, glossary: VERSIONS.glossary,
    wavBlob: null, duration_s: 0, source_name: '',
  });
  assert.equal(reset.model, VERSIONS.model);
  assert.equal(reset.glossary, VERSIONS.glossary);
  assert.deepEqual(reset.chunks, []);
  assert.equal(reset.windows_done, 0);
  assert.equal(reset.complete, false);
  assert.equal(reset.wavBlob, 'old-blob', 'WAV bytes are kept when none are supplied');
  assert.equal(reset.duration_s, 50);
  assert.equal(reset.source_name, 'take.mp4');
  assert.equal(reset.created_at, '2026-01-01T00:00:00Z');
  // A glossary-only change also resets, and fresh values win.
  const reset2 = resetStaleRecord(stale, {
    model: 'old-model', glossary: 'new-glossary',
    wavBlob: 'new-blob', duration_s: 60, source_name: 'take2.mp4',
  });
  assert.equal(reset2.glossary, 'new-glossary');
  assert.equal(reset2.wavBlob, 'new-blob');
  assert.equal(reset2.duration_s, 60);
  // A current record and an absent record need no reset.
  assert.equal(resetStaleRecord(
    { ...stale, model: VERSIONS.model }, {
      model: VERSIONS.model, glossary: VERSIONS.glossary,
      wavBlob: null, duration_s: 0, source_name: '',
    }), null);
  assert.equal(resetStaleRecord(null, {
    model: VERSIONS.model, glossary: VERSIONS.glossary,
    wavBlob: null, duration_s: 0, source_name: '',
  }), null);
});

await test('wiring: 2.6.15 scenario-campaign fixes are in place', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const cache = readFileSync(new URL('../js/cache.js', import.meta.url), 'utf8');
  assert.ok(!main.includes('row.after(box)'),
    'the error box is never relocated into a rebuilt container');
  assert.ok(main.includes("line.className = 'err errline'"),
    'an error copy is placed beside the control that was used');
  assert.ok(main.includes("ev.target.value = '';"),
    'the file input is cleared so the same file can be chosen again');
  assert.ok(main.includes('The link check is voided only once the restore is known'),
    'a refused restore keeps a standing link check');
  assert.ok(main.includes("'Recording and transcript restored from this computer"),
    'the restore status line names what was restored');
  assert.ok(main.includes('chunksFromCanonical(extras.transcript)'),
    'the fingerprint ZIP falls back to the graded transcript the Worker kept');
  assert.ok(!main.includes('storedSha'),
    'the Worker-supplied fallback transcript is not re-hashed (2.7.0)');
  assert.ok(main.includes('return { foreign: true };'),
    'an entry from another grading service is marked foreign, not failed');
  assert.ok(main.includes("'sent to a different grading service — not checked from this page'"),
    'a foreign entry\u2019s row says it is not checked from this page');
  assert.ok(cache.includes('resetStaleRecord(existing,'),
    'cacheInit resets stale-version records');
});

await test('wiring: restore leaves the recording transcribable, delete unloads the loaded recording, empty records are labelled not transcribed (2.6.14)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('pcm = pcmFromWavBytes(wavBytes);'),
    'adopting a stored record derives the samples from its WAV');
  assert.ok(main.includes('entry.audio_sha256 === audioSha'),
    'the delete handler checks whether the deleted record is the loaded one');
  assert.ok(main.includes("'Recording deleted from this computer.'"),
    'deleting the loaded recording says so in the media status');
  assert.ok(main.includes(": 'not transcribed'"),
    'a record with no pieces is labelled not transcribed');
});

/* ---------------- cache key rules ---------------- */

await test('cache key: fingerprint + model + glossary; nothing else enters', () => {
  const k1 = cacheKey(SHA_A, VERSIONS.model, VERSIONS.glossary);
  const k2 = cacheKey(SHA_A, VERSIONS.model, VERSIONS.glossary);
  assert.equal(k1, k2, 'deterministic');
  // Course, assignment and package are not parameters of the key, so
  // the same recording under another course's link yields the same
  // key by construction; a different fingerprint or version does not.
  assert.notEqual(cacheKey(SHA_B, VERSIONS.model, VERSIONS.glossary), k1);
  assert.notEqual(cacheKey(SHA_A, 'other-model', VERSIONS.glossary), k1);
  assert.notEqual(cacheKey(SHA_A, VERSIONS.model, 'other-glossary'), k1);
  assert.ok(k1.startsWith(SHA_A + '|'));
});

await test('cache hit: requires model AND glossary match', () => {
  const record = { audio_sha256: SHA_A, model: VERSIONS.model, glossary: VERSIONS.glossary };
  assert.equal(cacheHit(record, VERSIONS.model, VERSIONS.glossary), true);
  assert.equal(cacheHit(record, 'newer-model', VERSIONS.glossary), false);
  assert.equal(cacheHit(record, VERSIONS.model, 'newer-glossary'), false);
  assert.equal(cacheHit(null, VERSIONS.model, VERSIONS.glossary), false);
  assert.equal(cacheHit(undefined, VERSIONS.model, VERSIONS.glossary), false);
});

await test('cache chunks: stored shape is pre-scrub pipeline shape, round-trips', () => {
  const item = { start: 25, end: 49.5, raw: 'raw words', corrected: 'corrected words', parts: [], applied: [] };
  const cached = toCachedChunk(item);
  assert.deepEqual(cached, { start_s: 25, end_s: 49.5, raw: 'raw words', corrected: 'corrected words' });
  assert.deepEqual(fromCachedChunk(cached),
    { start: 25, end: 49.5, raw: 'raw words', corrected: 'corrected words' });
});

/* ---------------- ZIP ---------------- */

function unzipStored(bytes) {
  // Minimal reader for stored entries: walk local headers in order.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const entries = [];
  let pos = 0;
  while (pos + 4 <= bytes.length && view.getUint32(pos, true) === 0x04034b50) {
    const method = view.getUint16(pos + 8, true);
    const time = view.getUint16(pos + 10, true);
    const date = view.getUint16(pos + 12, true);
    const crc = view.getUint32(pos + 14, true);
    const size = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const name = dec.decode(bytes.slice(pos + 30, pos + 30 + nameLen));
    const dataStart = pos + 30 + nameLen + extraLen;
    const data = bytes.slice(dataStart, dataStart + size);
    entries.push({ name, data, method, time, date, crc });
    pos = dataStart + size;
  }
  return { entries, endPos: pos };
}

await test('zip: byte-deterministic across builds; fixed 1980 timestamp', () => {
  const entries = [
    { name: 'submission.html', data: new TextEncoder().encode('<html>hello</html>') },
    { name: 'submission-audio.wav', data: new Uint8Array([1, 2, 3, 4, 5]) },
  ];
  const a = buildZipBytes(entries);
  const b = buildZipBytes(entries.map((e) => ({ ...e, data: new Uint8Array(e.data) })));
  assert.deepEqual(a, b, 'same entries → identical bytes');
  assert.equal(ZIP_DOS_TIME, 0);
  assert.equal(ZIP_DOS_DATE, 33); // 1980-01-01
  const { entries: read } = unzipStored(a);
  for (const e of read) {
    assert.equal(e.time, 0);
    assert.equal(e.date, 33);
    assert.equal(e.method, 0, 'stored, no compression');
  }
});

await test('zip: round-trip — entries in order, contents and CRC intact', () => {
  const wav = encodeWavPcm16(new Float32Array(1600));
  const htmlBytes = new TextEncoder().encode('<!DOCTYPE html>\n<p>package</p>\n');
  const zip = buildZipBytes([
    { name: 'submission.html', data: htmlBytes },
    { name: 'submission-audio.wav', data: wav },
  ]);
  const { entries, endPos } = unzipStored(zip);
  assert.deepEqual(entries.map((e) => e.name), ['submission.html', 'submission-audio.wav']);
  assert.deepEqual(entries[0].data, htmlBytes);
  assert.deepEqual(entries[1].data, wav);
  assert.equal(entries[0].crc, crc32(htmlBytes));
  assert.equal(entries[1].crc, crc32(wav));
  // Central directory follows the local entries.
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(endPos, true), 0x02014b50);
  // CRC-32 of "123456789" is the standard check value.
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

await test('zip async: byte-identical to the synchronous build; progress ends at total', async () => {
  // An entry larger than the 4 MiB slice size, so slicing engages.
  const big = new Uint8Array(9 * 1024 * 1024 + 123);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xFF;
  const entries = [
    { name: 'submission.html', data: new TextEncoder().encode('<html>hello</html>') },
    { name: 'submission-audio.wav', data: big },
  ];
  const total = entries.reduce((s, e) => s + e.data.length, 0);
  const calls = [];
  const asyncZip = await buildZipBytesAsync(entries, (done, tot) => calls.push([done, tot]));
  assert.deepEqual(asyncZip, buildZipBytes(entries),
    'async build → bytes identical to the synchronous build');
  assert.ok(calls.length >= 3, 'progress reported across slices');
  for (const [done, tot] of calls) {
    assert.equal(tot, total);
    assert.ok(done <= total, 'progress never exceeds the total');
  }
  assert.deepEqual(calls[calls.length - 1], [total, total],
    'final progress call is exactly (total, total)');
  assert.equal(await crc32Async(big), crc32(big),
    'chunked CRC-32 equals the one-shot CRC-32');
});

await test('zip name: course, homework, total grade and YouTube check time', () => {
  // Dates are constructed locally so the expectation holds in any
  // timezone: the name uses local time.
  const name = submissionZipName({
    course: 'CHE 4061', asg: 'HW5', completeness: 4, accuracy: 3,
    youtubeCheckedAt: new Date(2026, 10, 10, 19, 5),
  });
  assert.equal(name, 'C4061H5-G7-Y1905-261110.zip');
});

await test('zip name: falls back to the grading time when no check time was kept', () => {
  const graded = new Date(2026, 10, 9, 8, 30);
  assert.equal(
    submissionZipName({ course: 'CHE3025', asg: 'HW 3', completeness: 5, accuracy: 5, youtubeCheckedAt: '', gradedAt: graded }),
    'C3025H3-G10-Y0830-261109.zip');
  assert.equal(
    submissionZipName({ course: 'CHE3025', asg: 'HW 3', completeness: 5, accuracy: 5, youtubeCheckedAt: 'not a date', gradedAt: graded }),
    'C3025H3-G10-Y0830-261109.zip');
});

await test('zip name: zero-padded time and date fields', () => {
  const name = submissionZipName({
    course: 'CHE 4061', asg: 'HW5', completeness: 4, accuracy: 3,
    youtubeCheckedAt: new Date(2026, 0, 5, 9, 3),
  });
  assert.equal(name, 'C4061H5-G7-Y0903-260105.zip');
});

await test('zip name: no data at all gives the plain fallback name', () => {
  assert.equal(submissionZipName({}), 'submission.zip');
  assert.equal(submissionZipName(), 'submission.zip');
});

/* ---------------- HTML package v2 ---------------- */

const bundle = {
  v: 2,
  job_id: 'job-2026-0001',
  audio_sha256: SHA_A,
  transcript_sha256: SHA_B,
  pkg: 'hw3 v2',
  pkg_content_sha256: SHA_C,
  completeness: 4,
  accuracy: 3,
  critique: 'The efficiency argument is incomplete.\nThe feed description is exact.',
  critique_sha256: 'd'.repeat(64),
  youtube_video_sha256: 'e'.repeat(64),
  t: '2026-11-09T10:00:00.000Z',
  receipt: 'grade-receipt-value',
};
const pkgInput = {
  youtubeLink: 'https://www.youtube.com/watch?v=abc123XYZ_-',
  audioFileName: 'submission-audio.wav',
  durationS: 4520.04,
  chunks: [
    { start: 0, text: 'Hello world this is the feed' },
    { start: 4520, text: 'later chunk about reflux' },
  ],
  bundle,
};
const html = assemblePackage(pkgInput);

await test('package v2: sections in order, grade spans, audit section empty', () => {
  const iSummary = html.indexOf('<section id="summary">');
  const iGrading = html.indexOf('<section id="grading">');
  const iVerif = html.indexOf('<section id="verification">');
  assert.ok(iSummary >= 0 && iGrading > iSummary && iVerif > iGrading);
  assert.ok(html.includes('<span data-grade="completeness">4</span>'));
  assert.ok(html.includes('<span data-grade="accuracy">3</span>'));
  assert.ok(html.includes('<section id="audit">'));
  const audit = html.slice(html.indexOf('<section id="audit">'), html.indexOf('<section id="verification">'));
  assert.ok(!audit.includes('<p>'), 'audit section empty');
});

await test('package v2: build/parse round-trip recovers every signed field', () => {
  const parsed = parsePackageVerification(html);
  const v = parsed.verification;
  assert.equal(v['Format version'], '2');
  assert.equal(v['Job'], 'job-2026-0001');
  assert.equal(v['Prompt package'], 'hw3 v2');
  assert.equal(v['Prompt package content SHA-256'], SHA_C);
  assert.equal(v['Webapp version'], 'hw-signing-webapp 2.9.10');
  assert.equal(v['Model version'], VERSIONS.model);
  assert.equal(v['Glossary version'], VERSIONS.glossary);
  assert.equal(v['YouTube link'], 'https://www.youtube.com/watch?v=abc123XYZ_-');
  assert.equal(v['Audio file'], 'submission-audio.wav');
  assert.equal(v['Audio duration'], '4520.0');
  assert.equal(v['Audio SHA-256'], SHA_A);
  assert.equal(v['Transcript SHA-256'], SHA_B);
  assert.equal(v['Completeness'], '4');
  assert.equal(v['Accuracy'], '3');
  assert.equal(v['Critique SHA-256'], 'd'.repeat(64));
  assert.equal(v['YouTube video SHA-256'], 'e'.repeat(64));
  assert.equal(v['Graded at'], '2026-11-09T10:00:00.000Z');
  assert.equal(v['Grade receipt'], 'grade-receipt-value');
  assert.equal(parsed.completeness, 4);
  assert.equal(parsed.accuracy, 3);
});

await test('package v2: no v1 receipt or session; transcript recovers canonically', () => {
  assert.ok(!html.includes('<dt>Receipt</dt>'), 'v1 Receipt label gone');
  assert.ok(!html.includes('<dt>Session</dt>'), 'v1 Session label gone');
  assert.ok(!html.includes('<dt>Signed at</dt>'), 'v1 Signed at label gone');
  const parsed = parsePackageVerification(html);
  assert.deepEqual(parsed.transcriptLines, [
    '[00:00] Hello world this is the feed',
    '[75:20] later chunk about reflux',
  ]);
  const recovered = parsed.transcriptLines.join('\n');
  assert.equal(recovered, canonicalTranscript(pkgInput.chunks.map(
    (c) => ({ start: c.start, text: c.text }))));
  const grading = html.slice(html.indexOf('<section id="grading">'), html.indexOf('<section id="verification">'));
  assert.ok(!grading.includes('<a '), 'no links inside the grading section');
  assert.ok(!html.includes('base64') && !html.includes('data:audio'));
  assert.ok(grading.includes('efficiency argument is incomplete'));
});

await test('package v2: practice bundle prints YouTube video SHA-256 as none', () => {
  const practice = assemblePackage({
    ...pkgInput, youtubeLink: '',
    bundle: { ...bundle, youtube_video_sha256: 'none' },
  });
  const parsed = parsePackageVerification(practice);
  assert.equal(parsed.verification['YouTube video SHA-256'], 'none');
});

await test('package: transcript timestamp format', () => {
  assert.equal(formatTranscriptTimestamp(0), '00:00');
  assert.equal(formatTranscriptTimestamp(65), '01:05');
  assert.equal(formatTranscriptTimestamp(4520), '75:20');
});

/* ---------------- YouTube ID parsing ---------------- */

await test('youtube id: all accepted forms parse; others rejected', () => {
  const id = 'abc123XYZ_-';
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/watch?v=' + id), id);
  assert.equal(parseYouTubeVideoId('https://youtu.be/' + id), id);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/shorts/' + id), id);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/live/' + id + '?x=1'), id);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/embed/' + id), id);
  assert.equal(parseYouTubeVideoId('https://m.youtube.com/watch?v=' + id + '&t=5'), id);
  // 2.6.16: a YouTube Studio edit address parses to the same ID, so
  // the row field can convert it to the canonical watch form.
  assert.equal(parseYouTubeVideoId('https://studio.youtube.com/video/' + id + '/edit'), id);
  assert.equal(parseYouTubeVideoId('https://studio.youtube.com/video/' + id), id);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/watch?v=short'), null);
  assert.equal(parseYouTubeVideoId('https://example.com/watch?v=' + id), null);
  assert.equal(parseYouTubeVideoId('not a url'), null);
  assert.equal(parseYouTubeVideoId(''), null);
  assert.equal(canonicalWatchUrl(id), 'https://www.youtube.com/watch?v=' + id);
});

await test('no binding: a legacy bundle carrying a video hash packages a different link (2.6.19)', () => {
  // A job finalised under Worker 2.7.3 carries the SHA-256 of
  // video A in its signed bundle. The page no longer consults
  // that hash: packaging with video B's link writes B's link and
  // no rejection arises. assemblePackage is the packaging step;
  // the wiring tests below prove no bundle-hash comparison
  // remains in the page flow.
  const videoA = 'boundVideo1';
  const videoB = 'def456UVWxy';
  const bundle = {
    v: 2, job_id: 'job-legacy1', audio_sha256: SHA_A,
    transcript_sha256: SHA_B, pkg: 'test v1', pkg_content_sha256: SHA_C,
    completeness: 5, accuracy: 4, critique: '1. A critique point.',
    critique_sha256: SHA_C,
    youtube_video_sha256: nodeSha256(videoA),
    t: '2026-11-26T15:00:00.000Z', receipt: 'receipt-legacy',
  };
  const html = assemblePackage({
    youtubeLink: canonicalWatchUrl(videoB),
    audioFileName: 'submission-audio.wav', durationS: 12.5,
    chunks: [{ start: 0, text: 'alpha bravo' }],
    bundle,
  });
  const parsed = parsePackageVerification(html);
  assert.equal(parsed.verification['YouTube link'], canonicalWatchUrl(videoB),
    'the ZIP carries the row link (video B), not the legacy bound video A');
  assert.ok(!html.includes('Not the video bound to this job'),
    'no bound-video rejection text is packaged');
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  assert.ok(!jobs.includes('bundleBoundVideoSha'),
    'jobs.js no longer exposes a bound-video helper');
});
await test('retrieval code: rule matches the Worker', () => {
  assert.ok(!RETRIEVAL_CODE_RE.test('7'));
  assert.ok(!RETRIEVAL_CODE_RE.test('abc123'));
  assert.ok(!RETRIEVAL_CODE_RE.test('abcd123'));
  assert.ok(RETRIEVAL_CODE_RE.test('abcd1234'));
  assert.ok(RETRIEVAL_CODE_RE.test('x'.repeat(128)));
  assert.ok(!RETRIEVAL_CODE_RE.test(''));
  assert.ok(!RETRIEVAL_CODE_RE.test('a b'));
  assert.ok(!RETRIEVAL_CODE_RE.test('code-1234'));
  assert.ok(!RETRIEVAL_CODE_RE.test('x'.repeat(129)));
});

await test('recovery token: generated tokens satisfy the code rule and differ', () => {
  assert.equal(RECOVERY_TOKEN_LENGTH, 24);
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const t = generateRetrievalToken();
    assert.equal(t.length, RECOVERY_TOKEN_LENGTH);
    assert.ok(RETRIEVAL_CODE_RE.test(t), 'token passes the Worker code rule');
    seen.add(t);
  }
  assert.equal(seen.size, 200, 'no repeats in 200 tokens');
});

await test('recovery token: byte mapping is uniform, with rejection of bytes >= 248', () => {
  // Byte b maps to alphabet[b % 62]: 0 -> 'A', 25 -> 'Z',
  // 26 -> 'a', 51 -> 'z', 52 -> '0', 61 -> '9', 62 -> 'A'.
  const fixed = (seq) => (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = i < seq.length ? seq[i] : 0;
    return out;
  };
  const t = generateRetrievalToken(fixed([0, 25, 26, 51, 52, 61, 62]));
  assert.equal(t.slice(0, 7), 'AZaz09A');
  assert.equal(t.length, RECOVERY_TOKEN_LENGTH);
  // A source that first offers only rejected bytes still completes.
  let calls = 0;
  const rejecting = (n) => {
    calls += 1;
    return new Uint8Array(n).fill(calls === 1 ? 255 : 0);
  };
  assert.equal(generateRetrievalToken(rejecting), 'A'.repeat(RECOVERY_TOKEN_LENGTH));
});

await test('wiring: the page generates the job token internally; the student never sees or enters a code (2.6.11)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(main.includes('retrievalCode: generateRetrievalToken()'),
    'the submit payload carries a freshly generated token');
  assert.ok(!main.includes('showRecoveryCode') && !index.includes('recoveryLine'),
    'no send-time code display remains');
  assert.ok(!index.includes('id="manualCode"') && !main.includes('manualBtn'),
    'no manual code entry remains');
  assert.ok(!index.includes('Retrieving on a different browser'),
    'the different-browser retrieval section is gone');
  assert.ok(!index.includes('recovery'),
    'the page never mentions a recovery code');
  assert.ok(!main.includes("$('retrievalCode')"),
    'no page code reads a code input');
  assert.ok(!index.includes('id="retrievalCode"'),
    'step 6 has no retrieval code input');
});

await test('wiring: no check on paste; the click check carries the cell reasons (2.6.18)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('runRowCheck'), 'no row check runs while the student types');
  assert.ok(!main.includes('That is not a YouTube link this page can read.'),
    'the old on-paste unreadable-link message is gone');
  assert.ok(main.includes('Set it to Unlisted or Public and check again.'),
    'a private or missing video has its own cell reason, from the click check');
  assert.ok(main.includes('Could not complete the check. Try again.'),
    'a failed click check has its own cell reason');
  assert.ok(main.includes('await requestYouTubeCheck(cfg.worker, canonicalWatchUrl(videoId))'),
    'the reachability check runs at the Generate ZIP click');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('id="ytLink"') && !index.includes('id="finLink"'),
    'no step-6 or panel link field remains');
});

/* ---------------- job payload ---------------- */

const jobState = {
  pkg: 'hw3 v2',
  pkgContentSha256: SHA_C,
  transcript: 'the scrubbed transcript',
  audioSha256: SHA_A,
  transcriptSha256: SHA_B,
  versions: VERSIONS,
  retrievalCode: 'code1234',
};

await test('job payload: builds and validates; no kind and no youtube fields sent (2.7.0)', () => {
  const body = buildJobPayload(jobState);
  assert.equal(validateJobPayload(body).ok, true);
  assert.ok(!('kind' in body), 'the payload carries no kind');
  assert.ok(!('youtube_token' in body) && !('youtube_video_id' in body) &&
    !('youtube_checked_at' in body));
  assert.ok(!('push_subscription' in body));
  assert.ok(!('retrieval_name' in body));
  assert.deepEqual(body.versions, VERSIONS);
  // Even state still carrying kind/youtube values sends none of them.
  const laden = buildJobPayload({
    ...jobState, kind: 'final', youtubeToken: 'tok',
    youtubeVideoId: 'abc123XYZ_-', youtubeCheckedAt: '2026-11-09T10:00:00.000Z',
  });
  assert.ok(!('kind' in laden) && !('youtube_token' in laden) &&
    !('youtube_video_id' in laden) && !('youtube_checked_at' in laden));
  assert.equal(validateJobPayload(laden).ok, true);
  // Validation no longer consults kind at all.
  assert.equal(validateJobPayload({ ...body, kind: 'graded' }).ok, true);
});

await test('job payload: bad fields rejected', () => {
  const base = buildJobPayload(jobState);
  assert.equal(validateJobPayload({ ...base, pkg_content_sha256: 'zz' }).ok, false);
  assert.equal(validateJobPayload({ ...base, transcript: '   ' }).ok, false);
  assert.equal(validateJobPayload({ ...base, transcript: 'x'.repeat(200001) }).ok, false);
  assert.equal(validateJobPayload({ ...base, audio_sha256: 'a'.repeat(63) }).ok, false);
  assert.equal(validateJobPayload({ ...base, retrieval_code: '' }).ok, false);
  assert.equal(validateJobPayload({ ...base, retrieval_code: '7' }).ok, false);
  assert.equal(validateJobPayload({ ...base, retrieval_code: 'abc' }).ok, false);
  assert.equal(validateJobPayload({ ...base, retrieval_code: 'code1234' }).ok, true);
  assert.equal(validateJobPayload({ ...base, retrieval_code: 'a b' }).ok, false);
  assert.equal(validateJobPayload({ ...base, retrieval_code: 'code-1234' }).ok, false);
  assert.equal(validateJobPayload({ ...base, versions: { webapp: 'x' } }).ok, false);
});

await test('job calls: submit posts to /jobs; status maps 403 to forbidden', async () => {
  const seen = [];
  const mockSubmit = async (url, opts) => {
    seen.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 201, json: async () => ({ job_id: 'j1', created_at: 't0', expires_at: 't1' }) };
  };
  const out = await submitJob('https://g.example.workers.dev/', buildJobPayload(jobState), mockSubmit);
  assert.equal(out.job_id, 'j1');
  assert.equal(seen[0].url, 'https://g.example.workers.dev/jobs');
  const mock403 = async () => ({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) });
  const st = await fetchJobStatus('https://g.example.workers.dev',
    { pkg: 'hw3 v2', retrieval_code: 'wrong' }, mock403);
  assert.equal(st.status, 'forbidden');
  assert.equal(st.data, null);
});

await test('job calls: finalize sends NO youtube fields; an already-final 409 is success (2.6.19)', async () => {
  const seen = [];
  const mockOk = async (url, opts) => {
    seen.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, receipt: 'r1' }) };
  };
  // Even a payload still carrying youtube fields must not send
  // them: finalize marks the job final and binds nothing.
  const payload = { pkg: 'hw3 v2', retrieval_code: 'code1234' };
  payload['youtube' + '_token'] = 'tok';
  payload.youtube_video_id = 'abc123XYZ_-';
  payload.youtube_checked_at = '2026-11-09T10:00:00.000Z';
  const out = await finalizeJob('https://g.example.workers.dev', payload, mockOk);
  assert.equal(out.ok, true);
  assert.equal(seen[0].url, 'https://g.example.workers.dev/jobs/finalize');
  assert.deepEqual(Object.keys(seen[0].body).sort(), ['pkg', 'retrieval_code'],
    'the finalize body is exactly pkg + retrieval_code');
  assert.ok(!('youtube_token' in seen[0].body) &&
    !('youtube_video_id' in seen[0].body) &&
    !('youtube_checked_at' in seen[0].body), 'no youtube fields are sent');
  // 2.8.0: finalize is idempotent at the Worker (2.9.0 removed
  // the one-final rule), so there is no "already final" success
  // response to recognise: a repeat finalize returns the ordinary
  // ok (mockOk above covers it), and any error response — a 409
  // included — throws with the Worker's message.
  const mock409 = async () => ({ ok: false, status: 409, json: async () => ({ error: 'job already final' }) });
  await assert.rejects(() => finalizeJob('https://g.example.workers.dev', payload, mock409),
    /job already final/);
});

/* ---------------- Chromaprint base64 + duplicate responses (2.6.0) ---------------- */

await test('fingerprint base64: raw items round-trip, little-endian', () => {
  const items = new Uint32Array([0, 1, 0x12345678, 0xffffffff, 0x00000080]);
  const encoded = encodeRawFingerprint(items);
  assert.deepEqual(decodeRawFingerprint(encoded), items);
  // Independent check: the bytes are little-endian uint32.
  const rawBytes = Buffer.from(encoded, 'base64');
  assert.equal(rawBytes.length, 20);
  assert.equal(rawBytes.readUInt32LE(8), 0x12345678);
  assert.equal(rawBytes.readUInt32LE(12), 0xffffffff);
  // A single item encodes with padding.
  assert.equal(encodeRawFingerprint(new Uint32Array([1])), 'AQAAAA==');
  assert.deepEqual(decodeRawFingerprint('AQAAAA=='), new Uint32Array([1]));
});

await test('fingerprint base64: invalid input decodes to null', () => {
  assert.equal(decodeRawFingerprint(''), null);
  assert.equal(decodeRawFingerprint(null), null);
  assert.equal(decodeRawFingerprint('AQ=='), null); // one byte: not whole uint32 items
  assert.equal(decodeRawFingerprint('####'), null);
  assert.equal(decodeRawFingerprint('AQAA'), null); // 3 bytes: not divisible by 4
  assert.equal(decodeRawFingerprint('AQAAAA==AQAA'), null); // padding mid-string
  assert.equal(encodeRawFingerprint(new Uint32Array([])), '');
});

await test('job payload: chromaprint included when present, omitted when null', () => {
  const fp = encodeRawFingerprint(new Uint32Array([1, 2, 3]));
  const withFp = buildJobPayload({ ...jobState, chromaprint: fp });
  assert.equal(withFp.chromaprint, fp);
  assert.equal(validateJobPayload(withFp).ok, true);
  const withoutFp = buildJobPayload({ ...jobState, chromaprint: null });
  assert.ok(!('chromaprint' in withoutFp));
  const unset = buildJobPayload(jobState);
  assert.ok(!('chromaprint' in unset));
  assert.equal(validateJobPayload(unset).ok, true);
});

const readyDupBundle = {
  v: 2, job_id: 'job-old', audio_sha256: SHA_A, transcript_sha256: SHA_B,
  pkg: 'hw3 v2', pkg_content_sha256: SHA_C, completeness: 4, accuracy: 3,
  critique: 'Good.', critique_sha256: SHA_C, youtube_video_sha256: 'e'.repeat(64),
  t: '2026-11-10T10:00:00.000Z', receipt: 'r-old',
};
const practiceDupBundle = { ...readyDupBundle, youtube_video_sha256: 'none' };

await test('job calls: submit returns a duplicate response instead of throwing', async () => {
  const queued = async () => ({
    ok: true, status: 200, json: async () => ({
      duplicate: true, job_id: 'job-old', created_at: 't0', expires_at: 't1',
      pkg: 'hw3 v2', status: 'queued', queue_ahead: 2,
    }),
  });
  const out = await submitJob('https://g.example.workers.dev', buildJobPayload(jobState), queued);
  assert.equal(out.duplicate, true);
  assert.equal(out.job_id, 'job-old');
  assert.equal(out.queue_ahead, 2);
  const ready = async () => ({
    ok: true, status: 200, json: async () => ({
      duplicate: true, job_id: 'job-old', created_at: 't0', expires_at: 't1',
      pkg: 'hw3 v2', status: 'ready', result: readyDupBundle,
    }),
  });
  const outReady = await submitJob('https://g.example.workers.dev', buildJobPayload(jobState), ready);
  assert.equal(outReady.status, 'ready');
  assert.deepEqual(outReady.result, readyDupBundle);
});

await test('duplicate responses (2.9.0): no entry is built — the Worker creates no alias', () => {
  // The pre-2.8.0 duplicateJobEntry expected an alias_created
  // field the Worker has not sent since 2.8.0; webapp 2.8.0
  // removes it, and the submit path stores nothing for a
  // duplicate (the status line carries the state instead).
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  assert.ok(!jobs.includes('export function duplicateJobEntry'),
    'duplicateJobEntry is removed from jobs.js');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('duplicateJobEntry'),
    'main.js no longer references duplicateJobEntry');
  assert.ok(main.includes('Already sent — this exact version'),
    'the duplicate branch answers in plain language in the status line');
});

/* ---------------- one row per underlying job (2.5.3) ---------------- */

const collapseEntry = (code, over = {}) => ({
  pkg: 'hw3 v2', course: 'CHE3025', asg: 'HW3', retrieval_code: code,
  finalised: true, youtube_link: '', youtube_title: '', youtube_checked_at: '',
  created_at: '2026-11-10T00:00:00.000Z', expires_at: 't1', ...over,
});

await test('collapse: three codes for one job keep one entry — the one carrying the link', () => {
  const items = [
    { entry: collapseEntry('codeaaa1'), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2', {
        youtube_link: 'https://www.youtube.com/watch?v=abc123XYZ_-',
        youtube_title: 'T', youtube_checked_at: '2026-11-10T09:00:00.000Z',
        created_at: '2026-11-10T01:00:00.000Z' }), jobId: 'job-1' },
    { entry: collapseEntry('codeccc3', { created_at: '2026-11-10T02:00:00.000Z' }), jobId: 'job-1' },
  ];
  const kept = collapseSameJobEntries(items);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].entry.retrieval_code, 'codebbb2');
  assert.equal(kept[0].entry.job_id, 'job-1');
  assert.equal(kept[0].entry.youtube_link, 'https://www.youtube.com/watch?v=abc123XYZ_-');
});

await test('collapse: link fields merge onto the survivor from a dropped entry', () => {
  // The linked entry wins on score even though it is not
  // finalised; the dropped entry is the finalised one, so the
  // survivor must gain finalised true from it (and keeps its link).
  const items = [
    { entry: collapseEntry('codeaaa1'), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2', { finalised: false,
        youtube_link: 'https://www.youtube.com/watch?v=abc123XYZ_-',
        youtube_title: 'T', youtube_checked_at: '2026-11-10T09:00:00.000Z',
        created_at: '2026-11-10T01:00:00.000Z' }), jobId: 'job-1' },
  ];
  const kept = collapseSameJobEntries(items);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].entry.youtube_link, 'https://www.youtube.com/watch?v=abc123XYZ_-');
  assert.equal(kept[0].entry.youtube_title, 'T');
  assert.equal(kept[0].entry.finalised, true);
});

await test('collapse: distinct jobs and unknown-job entries are all kept', () => {
  const items = [
    { entry: collapseEntry('codeaaa1'), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2'), jobId: 'job-2' },
    { entry: collapseEntry('codeccc3'), jobId: null },
    { entry: collapseEntry('codeddd4'), jobId: null },
  ];
  const kept = collapseSameJobEntries(items);
  assert.equal(kept.length, 4);
  // A lone entry with a known job gains job_id for later visits.
  assert.equal(kept[0].entry.job_id, 'job-1');
  assert.equal(kept[1].entry.job_id, 'job-2');
});

await test('wiring: one ZIP button per job — collapse in render, review replaces the button', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('collapseSameJobEntries(live)'),
    'renderJobsOnce collapses same-job entries before rendering');
  assert.ok(main.includes('job_id: res.job_id'),
    'a newly sent job entry carries its job_id');
  assert.ok(main.includes('if (parseYouTubeVideoId(rowLinkDraft(entry)))'),
    'the Generate ZIP button is rendered while the field holds a readable link (2.6.18)');
  assert.ok(!main.includes('zipReviews') && !main.includes('Close review'),
    'no ZIP review panel remains (2.7.0)');
  assert.ok(!main.includes('manualBtn') && !main.includes('clearManualRowIfListed'),
    'no manual-retrieval row exists to duplicate a listed job (2.6.11)');
});

await test('wiring: fingerprint computed after normalisation; duplicate handled in the submit path', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("import { computeFingerprint } from './fingerprint.js'"),
    'main imports the fingerprint module');
  assert.ok(main.includes('refreshFingerprint()'), 'fingerprint computed after normalisation');
  assert.ok(main.includes('chromaprint,'), 'payload carries the fingerprint');
  assert.ok(main.includes('if (res.duplicate)'), 'submit branches on a duplicate response');
  assert.ok(main.includes('duplicateStatusText(res)'), 'grade/queue state shown in the status line for a duplicate');
  assert.ok(!main.includes('kindFromResultBundle'),
    'no bundle-derived kind correction remains (2.7.0)');
  // No 'dedup' text anywhere in the page wiring (the one former
  // occurrence was the duration-stats comment, removed in 2.6.18
  // with the duration reporting itself).
  const dedupLines = main.split('\n').filter((l) => /dedup/i.test(l));
  assert.deepEqual(dedupLines.map((l) => l.trim()), []);
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  assert.ok(jobs.includes('if (data && data.duplicate) return data;'),
    'submitJob returns a duplicate response instead of throwing');
});

await test('wiring: ZIP verification uses the link kept with the entry, from its row (2.6.16)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("const link = entry.youtube_link || '';"),
    'both ZIP verifications read the entry link only — no page-level field remains');
  assert.ok(!main.includes("$('ytLink')"), 'no step-6 link field is read anywhere');
  assert.ok(main.includes('Keep a re-entered YouTube link with the job'),
    're-entered link is kept with the stored entry');
  assert.ok(main.includes('pending ? pending.videoId : parseYouTubeVideoId(link)'),
    'with a checked video pending the packaged video is the one the click checked');
  assert.ok(!main.includes('bundleBoundVideoSha'),
    'no bundle bound-video comparison remains anywhere in the page (2.6.19)');
  assert.ok(!main.includes('youtube_video_sha256'),
    'the page flow never consults the bundle video hash (2.6.19)');
});
await test('wiring: conversion panel and step-6 link field removed; finalise runs from the row (2.6.16)', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('id="finPanel"'), 'conversion panel removed');
  assert.ok(!index.includes('id="finJobSel"'), 'graded-job picker removed');
  assert.ok(!index.includes('id="ytLink"'), 'step 6 link field removed');
  assert.ok(!index.includes('kindPractice'), 'no practice radio');
  assert.ok(!index.includes('kindFinal'), 'no final radio');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('finalizeJob('), 'page calls finalize');
  assert.ok(main.includes('await finalizeJob(cfg.worker, {'),
    'the review confirm finalises the job (2.6.19)');
  assert.ok(!main.includes('review.pending.mode') && !main.includes('pending.mode'),
    'no bind/supersede mode remains in the review flow (2.6.19)');
  assert.ok(!main.includes('youtube_token') && !main.includes('youtube_video_id'),
    'the page sends no youtube fields at finalize (2.6.19)');
  assert.ok(main.includes('await packageSubmissionZip(entry, liveBundle, btn, fail, pending);'),
    'Generate ZIP runs the check, finalises, re-fetches, packages and downloads in one click (2.7.0)');
  assert.ok(!main.includes('refreshFinPanel'), 'no conversion panel refresh remains');
  assert.ok(!main.includes('finCheck'), 'no conversion-panel check state remains');
  assert.ok(!main.includes('kind:'), 'sending sends no kind at all (2.7.0)');
});
/* ---------------- localStorage job entries ---------------- */

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

await test('job entries: add replaces same code, remove works, expiry prunes', () => {
  const store = fakeStorage();
  const e1 = {
    pkg: 'hw3 v2', course: 'CHE3025', asg: 'HW3',
    retrieval_code: 'code1234', finalised: false, youtube_link: '',
    created_at: '2026-11-09T10:00:00.000Z', expires_at: '2026-11-11T10:00:00.000Z',
  };
  addJobEntry(e1, store);
  addJobEntry({ ...e1, finalised: true }, store); // same (pkg, code) → replaced
  let entries = loadJobEntries(store);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].finalised, true);
  addJobEntry({ ...e1, retrieval_code: 'other42' }, store);
  assert.equal(loadJobEntries(store).length, 2);
  removeJobEntry('hw3 v2', 'other42', store);
  entries = loadJobEntries(store);
  assert.equal(entries.length, 1);
  const now = Date.parse('2026-11-10T10:00:00.000Z');
  assert.equal(pruneExpiredEntries(entries, now).length, 1);
  assert.equal(pruneExpiredEntries(entries, Date.parse('2026-11-12T10:00:00.000Z')).length, 0);
  // Corrupt storage reads as an empty list.
  store.setItem('hw-signing.jobs.v2', '{oops');
  assert.deepEqual(loadJobEntries(store), []);
});

await test('job entries: an old entry with kind final loads as finalised (2.7.0 compat)', () => {
  const store = fakeStorage();
  store.setItem('hw-signing.jobs.v2', JSON.stringify([
    { pkg: 'hw3 v2', retrieval_code: 'oldfinal1', kind: 'final' },
    { pkg: 'hw3 v2', retrieval_code: 'oldprac12', kind: 'practice' },
    { pkg: 'hw3 v2', retrieval_code: 'newentry1', finalised: true },
  ]));
  const entries = loadJobEntries(store);
  assert.equal(entries[0].finalised, true, "kind 'final' reads as finalised");
  assert.equal(entries[1].finalised, false);
  assert.equal(entries[2].finalised, true);
  assert.ok(!('kind' in entries[0]), 'the loaded entry carries no kind');
});

/* ---------------- early YouTube link entry (2.9.1) ----------------
 * The waiting row's rule, exercised at the storage seam the row
 * itself uses: the row parses what the student types with
 * parseYouTubeVideoId (the same parsing the Generate ZIP flow
 * starts from) and, for a readable address, keeps the canonical
 * watch form with the entry through the jobs store
 * (persistRowLink in main.js is a load/modify/save over these
 * functions); for anything else it keeps nothing.
 */

await test('early link (2.9.1): a link kept while the job waits survives a reload, and is the link read when the grade arrives', () => {
  const store = fakeStorage();
  addJobEntry({
    worker: 'https://hw.example.workers.dev', pkg: 'hw3 v2',
    course: 'CHE 3025', asg: 'HW3', retrieval_code: 'code1234',
    job_id: 'job-1', finalised: false,
    youtube_link: '', youtube_title: '', youtube_checked_at: '',
    created_at: '2026-11-28T10:00:00.000Z',
    expires_at: '2026-12-05T10:00:00.000Z',
  }, store);
  // While the job waits, the student pastes a short address: it
  // parses, and the canonical watch form is kept with the entry.
  const id = parseYouTubeVideoId('https://youtu.be/abc123XYZ_-');
  assert.equal(id, 'abc123XYZ_-');
  const entries = loadJobEntries(store);
  entries[0].youtube_link = canonicalWatchUrl(id);
  saveJobEntries(entries, store);
  // A reload (a fresh load from the same store) keeps the link
  // standing with the entry.
  const back = loadJobEntries(store);
  assert.equal(back.length, 1);
  assert.equal(back[0].youtube_link,
    'https://www.youtube.com/watch?v=abc123XYZ_-');
  // The status now reports ready: the row's standing link — the
  // draft, else the kept entry link — is this link, and the
  // Generate ZIP flow parses it to the same video.
  assert.equal(parseYouTubeVideoId(back[0].youtube_link), 'abc123XYZ_-');
});

await test('early link (2.9.1): an address that does not read as a YouTube link is not storable as one', () => {
  // The parse the waiting row applies as the student types: each
  // of these reads as no video, so the row keeps nothing for it.
  for (const bad of [
    'https://example.com/watch?v=abc123XYZ_-',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/',
    'not a link',
    '',
  ]) {
    assert.equal(parseYouTubeVideoId(bad), null, JSON.stringify(bad));
  }
  // Every form the finalise path accepts is accepted early too.
  for (const good of [
    'https://www.youtube.com/watch?v=abc123XYZ_-',
    'https://youtu.be/abc123XYZ_-',
    'https://www.youtube.com/shorts/abc123XYZ_-',
    'https://studio.youtube.com/video/abc123XYZ_-/edit',
  ]) {
    assert.equal(parseYouTubeVideoId(good), 'abc123XYZ_-', good);
  }
});

/* ---------------- push removal + service-worker tombstone (2.7.0) ---------------- */

await test('push: js/push.js is deleted and sw.js is a tombstone', () => {
  assert.equal(existsSync(new URL('../js/push.js', import.meta.url)), false,
    'push.js is gone');
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.ok(sw.includes("addEventListener('install'"), 'tombstone handles install');
  assert.ok(sw.includes('skipWaiting()'), 'tombstone skips waiting on install');
  assert.ok(sw.includes("addEventListener('activate'"), 'tombstone handles activate');
  assert.ok(sw.includes('caches.delete'), 'tombstone deletes all caches on activate');
  assert.ok(sw.includes('self.registration.unregister()'),
    'tombstone unregisters itself on activate');
  assert.ok(!sw.includes("addEventListener('fetch'"), 'tombstone has no fetch handler');
  assert.ok(!sw.includes("addEventListener('push'"), 'tombstone has no push handler');
});

/* ---------------- wiring guards ---------------- */

await test('wiring: identifier confirmation gates the job submit button', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('const linked = !!(cfg.worker && cfg.pkg && cfg.ph);') &&
            main.includes('const base = linked && transcriptionComplete;'),
    'submit gating needs the package and a finished transcription');
  assert.ok(main.includes("cacheGet(audioSha, VERSIONS.model, VERSIONS.glossary)"),
    'cache is checked after fingerprinting');
  assert.ok(main.includes('transcript restored from this computer') ||
            main.includes('Transcript restored from this computer'),
    'cache hit is announced');
});

await test('wiring: errors are shown beside the control that was used', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('function showError(message, err, anchor)'),
    'showError takes the control whose action failed');
  assert.ok(main.includes("shown.scrollIntoView({ block: 'nearest' })"),
    'the error is scrolled into view where it lands');
  for (const a of ["$('loadBtn')", "$('mediaFile')", 'restoreBtn',
                   "$('runBtn')", "$('submitJobBtn')",
                   'generateZipForRow(entry, bundle, zipBtn)']) {
    assert.ok(main.includes(a), 'anchored error call site: ' + a);
  }
});

await test('wiring: the section-7 critique keeps its line breaks', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("crit.style.whiteSpace = 'pre-line'"),
    'numbered critique points appear on separate lines in the job list');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('<title>Best Take — graded feedback on practice recordings for Canvas submission</title>'),
    'page title is the current one');
  assert.ok(!index.includes('The recording never leaves this page'),
    'the intro paragraph under the title is removed (2.9.0, teacher’s direction)');
});

await test('wiring: the model loads automatically on page open (2.6.4)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('startModelLoad();'),
    'page init starts the model load without a click');
});

await test('wiring: no model section; the load is a progress bar, then nothing (2.6.20)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('The transcription model'),
    'the model section heading is gone');
  assert.ok(!index.includes('loads by itself') && !index.includes('670 MB'),
    'no text about the model, its size or its storage remains');
  assert.ok(index.includes('id="loadProg"'),
    'the loading progress bar remains');
  assert.ok(!main.includes('Model loaded.'),
    'a finished load leaves no line behind');
  assert.ok(main.includes("$('loadBtn').textContent = 'Retry';"),
    'a failed load offers a retry beside the failure line');
  assert.ok(main.includes("'Model did not load. Check the connection and try again.'"),
    'a failed load states one line beside the retry');
  assert.ok(index.includes('<h2>1. The recording file</h2>')
    && index.includes('<h2>5. Your grading jobs</h2>'),
    'the remaining sections are renumbered 1 to 5');
  // The one cross-reference to the removal step ("after your
  // removals in step 2") stood in the intro paragraph deleted
  // in 2.9.0; the absence assertion in the chain-era wiring
  // below covers the paragraph, so no cross-reference remains
  // to point anywhere.
  assert.ok(!index.includes('Possible identifiers') && !index.includes('suspectsBox'),
    'the possible-identifiers section is gone (2.8.1)');
});

await test('wiring: the page carries no unnecessary explanations (2.6.20)', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!index.includes('keep the\n  recording file') && !index.includes('you need it for the Canvas submission ZIP'),
    'the intro no longer claims the recording file is needed for the ZIP');
  assert.ok(!index.includes('Sending takes no YouTube link'),
    'the sending section has no explanatory paragraph');
  assert.ok(!index.includes('An ungraded job is kept for 7 days'),
    'the jobs section has no retention preamble');
  assert.ok(!index.includes('how much of the question your explanation'),
    'the jobs section has no completeness/accuracy preamble');
  assert.ok(!index.includes('Runs 25 s at a time'),
    'the transcription chunking note is gone');
  assert.ok(!index.includes('never\n  transcribed twice') && !index.includes('never transcribed twice'),
    'the recordings cache note is gone');
  assert.ok(!main.includes('kept for 180 days'),
    'the send confirmation no longer restates retention');
});

await test('wiring: no separate download button for the extracted audio', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!index.includes('audioDl') && !main.includes('audioDl'),
    'the extracted audio is kept automatically and goes into the ZIP; no manual download');
});

await test('wiring: page and worker carry the v2 version strings', () => {
  assert.equal(VERSION, '2.9.10');
  assert.equal(VERSIONS.webapp, 'hw-signing-webapp 2.9.10');
  const pkg = readFileSync(new URL('../js/package.js', import.meta.url), 'utf8');
  assert.ok(pkg.includes("'hw-signing-webapp ' + VERSION"),
    'package.js derives its webapp version from the one VERSION constant');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('id="suPh"'), 'setup form has the ph field');
  assert.ok(index.includes('id="jobsBox"'), 'jobs list section present');
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.ok(sw.includes('self.registration.unregister()'),
    'service worker is the 2.7.0 tombstone');
  assert.ok(!sw.includes("addEventListener('push'"), 'service worker handles no push');
});

await test('wiring: status expiry is stored back into the job entry (2.4.1)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('entry.expires_at = res.data.expires_at'),
    'renderJobs keeps the stored expiry in step with the Worker');
  assert.ok(!main.includes('pruneExpiredEntries(loadJobEntries()'),
    'renderJobs must not prune on the stored expiry before asking the Worker: ' +
    'a pre-2.4.1 entry carries creation + 48 h while its job may still be live');
  assert.ok(main.includes("res.status === 'expired'"),
    'renderJobs drops an entry when the Worker reports the job expired');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('id="recoveryLine"'),
    'no recovery-code line remains in step 6 (2.6.11)');
});

await test('wiring: jobs refresh never rebuilds the list under the student (2.4.5)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('Promise.all(entries.map'),
    'statuses are fetched in parallel, before the list is touched');
  assert.ok(main.includes('renderJobsPromise'),
    'renders are serialised: callers share one in-flight render');
  assert.ok(!main.includes('zipReviews'),
    'no ZIP review state remains to pause the poll (2.7.0)');
  assert.ok(main.includes('zipBusy'),
    'the 5-second poll pauses while a ZIP verification or download runs');
  assert.ok(!main.includes('holder.textContent'),
    'no row is rendered twice (stale state, then fresh state) any more');
  assert.ok(main.includes('renderedFp === lastJobsFingerprint'),
    'a poll whose fetched states match the rendered states skips the rebuild (2.7.0)');
  assert.ok(!main.includes('renderJobRow(box, entry'),
    'no second (manual) row is rendered outside the jobs list (2.6.11)');
});

await test('wiring: ZIP steps show live status and a completion line (2.4.6)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(main.includes('buildZipAsync'),
    'the ZIP is built by the sliced async builder, not the blocking one');
  assert.ok(!main.includes('buildZip('),
    'no call site still uses the synchronous ZIP builder');
  assert.ok(main.includes("document.createElement('progress')"),
    'a native progress element is created for the ZIP steps');
  assert.ok(main.includes('Verifying the fingerprint against the signed grade record'),
    'the verification step announces itself beside the ZIP button');
  assert.ok(main.includes('Building the submission ZIP… '),
    'the build step reports its percentage beside the download button');
  assert.ok(main.includes('status.box.remove()'),
    'the progress element is removed when a step completes');
  assert.ok(main.includes("$('zipDone')") && html.includes('id="zipDone"'),
    'a completion line element sits above the jobs list and is filled in');
  assert.ok(main.includes('has been downloaded. Upload that file to Canvas.'),
    'the completion line names the downloaded file and the next action');
});

/* ---------------- duration bands + bundle verification (2.4.0) ---------------- */

await test('duration: the length comparison is removed (2.6.18)', () => {
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!jobs.includes('classifyDuration'), 'jobs.js no longer classifies durations');
  assert.ok(!jobs.includes('reportDurationStat'), 'jobs.js no longer reports duration statistics');
  assert.ok(!main.includes('classifyDuration') && !main.includes('reportDurationOnce'),
    'the page never compares or reports lengths');
});

await test('bundle verification: the WAV-form verifier is gone with the WAV form (2.7.0)', () => {
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  assert.ok(!jobs.includes('verifyBundleContents'),
    'jobs.js no longer verifies WAV-form bundle contents');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('verifySubmissionParts'),
    'the page has no WAV packaging path');
});

await test('first words: opening words of the corrected chunks, whitespace collapsed', () => {
  const cached = [
    { start_s: 0, end_s: 25, raw: 'x', corrected: '  The reflux ratio   is defined as' },
    { start_s: 25, end_s: 50, raw: 'y', corrected: 'the ratio of liquid returned to product' },
  ];
  assert.equal(recordingFirstWords(cached),
    'The reflux ratio is defined as the ratio of liquid returned to');
  assert.equal(recordingFirstWords(cached, 4), 'The reflux ratio is');
  assert.equal(recordingFirstWords([]), '');
  assert.equal(recordingFirstWords(null), '');
});

await test('wiring: preview elements present; the check sits at the click, inside the review (2.6.18)', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('id="ytPreviewArea"'), 'index has the fixed preview area');
  assert.ok(index.includes('Hover a YouTube link to play it here'),
    'the preview area carries its idle placeholder text');
  for (const id of ['ytConfirmRow', 'ytConfirmChk',
    'finConfirmRow', 'finConfirmChk', 'ytCheckBtn', 'finCheckBtn']) {
    assert.ok(!index.includes('id="' + id + '"'),
      'index no longer has ' + id);
  }
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('Link checks out'), 'no passed-check cell message remains');
  assert.ok(main.includes('previewPlayer.destroy()'),
    'clearing the player destroys it — the window actually clears');
  assert.ok(main.includes('previewOnLinkCommit(key, nowParsed);'),
    'editing the playing row’s link to a new video updates the player to it (2.6.20)');
  assert.ok(main.includes('previewMaybeClear(key, null)'),
    'editing the playing row’s link to nothing readable clears the player with it');
  assert.ok(main.includes('previewMaybeClear(key, null)'),
    'clearing the playing row’s link clears the player with it');
  assert.ok(!main.includes('Download submission ZIP'),
    'no review confirm button remains (2.7.0)');
  assert.ok(!main.includes('Bind this video'),
    'no bind label remains (2.6.19)');
  assert.ok(!/supersede/i.test(main.replace('superseded by a newer recording', '')),
    'no supersede path or text remains in the page flow (2.6.19)');
  assert.ok(main.includes('rowCheckedInfo.set(key, {'),
    'at check pass the row records the video title and opening words (2.7.0)');
  assert.ok(main.includes("opening ? ' \\u00b7 starts \\u201c' + opening"),
    'the row cell shows the transcript opening words after a passed check');
  assert.ok(!main.includes(': chunks;'), 'no fallback to the on-page transcript at ZIP time');
  assert.ok(main.includes('verifyFingerprintContents'), 'the fingerprint is verified against the signed hash');
});
await test('media tier 2: MP4-family detection by name and by MIME type', () => {
  assert.equal(isMp4FamilyFile({ name: 'WIN_20261119_Pro.mp4', type: '' }), true);
  assert.equal(isMp4FamilyFile({ name: 'clip.MOV', type: '' }), true);
  assert.equal(isMp4FamilyFile({ name: 'voice.m4a', type: '' }), true);
  assert.equal(isMp4FamilyFile({ name: 'noext', type: 'video/mp4' }), true);
  assert.equal(isMp4FamilyFile({ name: 'movie.webm', type: 'video/webm' }), false);
  assert.equal(isMp4FamilyFile({ name: 'song.mp3', type: 'audio/mpeg' }), false);
  assert.equal(isMp4FamilyFile({ name: 'notes.txt', type: '' }), false);
  assert.equal(isMp4FamilyFile(null), false);
});

await test('media tier 2: gating skips cleanly when WebCodecs is absent or the file is not MP4-family', () => {
  const full = { AudioDecoder: function () {}, EncodedAudioChunk: function () {} };
  const mp4 = { name: 'a.mp4', type: '' };
  assert.equal(tier2BlockReason(full, mp4), null);
  // Safari before 26 / Firefox Android shape: no AudioDecoder at all.
  assert.match(tier2BlockReason({}, mp4), /AudioDecoder/);
  assert.match(tier2BlockReason({ AudioDecoder: function () {} }, mp4), /EncodedAudioChunk/);
  assert.match(tier2BlockReason(full, { name: 'a.webm', type: 'video/webm' }), /not an MP4/);
  assert.match(tier2BlockReason(null, mp4), /AudioDecoder/);
});

await test('media tier 2: WebCodecs codec strings from mp4box track codecs', () => {
  assert.equal(webCodecsCodecString('mp4a.40.2'), 'mp4a.40.2');
  assert.equal(webCodecsCodecString('mp4a.40.29'), 'mp4a.40.29');
  assert.equal(webCodecsCodecString('Opus'), 'opus');
  assert.equal(webCodecsCodecString('opus'), 'opus');
  assert.equal(webCodecsCodecString('ac-3'), 'ac-3');
  assert.equal(webCodecsCodecString('ec-3'), 'ec-3');
});

await test('media tier 2: decoder-specific info found anywhere in the ESD tree', () => {
  const dsi = new Uint8Array([0x11, 0x90]);
  const tree = [
    { tag: 3, descs: [{ tag: 4, descs: [{ tag: 5, data: dsi }, { tag: 6 }] }] },
  ];
  assert.equal(decoderSpecificInfo(tree), dsi);
  assert.equal(decoderSpecificInfo([{ tag: 3, descs: [{ tag: 4 }] }]), null);
  assert.equal(decoderSpecificInfo([]), null);
  assert.equal(decoderSpecificInfo(null), null);
});

await test('media tier 2: decoded planes convert to per-channel float arrays', () => {
  const planar = planesToChannels({
    format: 'f32-planar', frames: 3, channels: 2,
    planes: [new Float32Array([1, 2, 3]), new Float32Array([4, 5, 6])],
  });
  assert.deepEqual([...planar[0]], [1, 2, 3]);
  assert.deepEqual([...planar[1]], [4, 5, 6]);
  const interleaved = planesToChannels({
    format: 'f32', frames: 2, channels: 2,
    planes: [new Float32Array([1, 4, 2, 5])],
  });
  assert.deepEqual([...interleaved[0]], [1, 2]);
  assert.deepEqual([...interleaved[1]], [4, 5]);
  const s16 = planesToChannels({
    format: 's16', frames: 2, channels: 1,
    planes: [new Int16Array([16384, -32768])],
  });
  assert.deepEqual([...s16[0]], [0.5, -1]);
  const s16p = planesToChannels({
    format: 's16-planar', frames: 2, channels: 2,
    planes: [new Int16Array([0, 32767]), new Int16Array([-32768, 16384])],
  });
  assert.equal(s16p[1][0], -1);
  assert.throws(() => planesToChannels({
    format: 'u8', frames: 1, channels: 1, planes: [new Uint8Array([0])],
  }), /unsupported decoded audio format/);
});

await test('media: channelsToMono takes the per-frame mean', () => {
  const mono = channelsToMono([
    new Float32Array([1, -1, 0.5]), new Float32Array([0, 1, -0.5]),
  ]);
  assert.deepEqual([...mono], [0.5, 0, 0]);
  assert.deepEqual([...channelsToMono([new Float32Array([2, 4])])], [2, 4]);
  assert.equal(channelsToMono([]).length, 0);
});

await test('media tier 2: streaming resampler is exact at the native rate and decimates by the rate ratio', () => {
  const identity = createStreamResampler(16000);
  const src = new Float32Array([0.25, -0.5, 0.75, 1]);
  const joined = [...identity.push(src), ...identity.finish()];
  assert.deepEqual(joined, [...src]);
  const third = createStreamResampler(48000);
  const ramp = new Float32Array(9000);
  for (let i = 0; i < ramp.length; i++) ramp[i] = i / 9000;
  const out = [...third.push(ramp), ...third.finish()];
  assert.equal(out.length, 3000);
  // Interior points of a ramp are reproduced (the first and last few
  // output samples carry the kernel's edge transient, as any
  // resampler's do).
  assert.ok(Math.abs(out[1000] - 3000 / 9000) < 1e-3);
  assert.ok(Math.abs(out[2000] - 6000 / 9000) < 1e-3);
  // A constant signal resamples to exactly itself, edges included.
  const dcResampler = createStreamResampler(48000);
  const dc = [...dcResampler.push(new Float32Array(4800).fill(0.7)), ...dcResampler.finish()];
  assert.equal(dc.length, 1600);
  for (const v of dc) assert.ok(Math.abs(v - 0.7) < 1e-6);
});

await test('media tier 2: streaming resampler filters above the output band instead of aliasing it', () => {
  const sine = (freq) => {
    const n = 24000;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / 48000);
    const rs = createStreamResampler(48000);
    const o = [...rs.push(x), ...rs.finish()];
    const mid = o.slice(200, o.length - 200);
    return Math.sqrt(mid.reduce((s, v) => s + v * v, 0) / mid.length);
  };
  // In-band 4 kHz passes at full amplitude (RMS of a unit sine).
  assert.ok(Math.abs(sine(4000) - Math.SQRT1_2) < 0.01);
  // 12 kHz and 10 kHz are above the 8 kHz output band: filtered out,
  // not folded back into the band.
  assert.ok(sine(12000) < 0.01);
  assert.ok(sine(10000) < 0.02);
});

await test('media tier 2: streaming resampler output does not depend on chunk sizes', () => {
  const n = 10007; // prime length, non-integer ratio at 44.1 kHz
  const src = new Float32Array(n);
  let seed = 42;
  for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) % 2147483648; src[i] = seed / 2147483648 - 0.5; }
  const oneShotResampler = createStreamResampler(44100);
  const oneShot = [...oneShotResampler.push(src), ...oneShotResampler.finish()];
  const chunkedResampler = createStreamResampler(44100);
  const chunked = [];
  for (let at = 0; at < n;) {
    const take = [1, 7, 1024, 333][chunked.length % 4] || 1;
    chunked.push(...chunkedResampler.push(src.subarray(at, at + take)));
    at += take;
  }
  chunked.push(...chunkedResampler.finish());
  assert.equal(chunked.length, oneShot.length);
  assert.equal(oneShot.length, Math.ceil(n * 16000 / 44100));
  for (let i = 0; i < oneShot.length; i++) {
    assert.ok(Math.abs(chunked[i] - oneShot[i]) < 1e-6, 'sample ' + i + ' differs across chunkings');
  }
  // Interior spot check: an output landing exactly on input sample
  // 2205 of a ramp reproduces that sample's value.
  const at441 = createStreamResampler(44100);
  const ramp = new Float32Array(4410);
  for (let i = 0; i < ramp.length; i++) ramp[i] = i;
  const rampOut = [...at441.push(ramp), ...at441.finish()];
  assert.ok(Math.abs(rampOut[800] - 2205) < 0.5);
});

await test('media tier 2: demux rejects a non-MP4 buffer and accepts the module in Node', async () => {
  await assert.rejects(
    () => demuxMp4Audio(new TextEncoder().encode('not an mp4 file at all').buffer),
    /.+/);
  assert.equal(typeof demuxMp4Audio, 'function');
});

function fixtureBuffer(name) {
  const bytes = readFileSync(new URL('./fixtures/' + name, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

await test('media tier 2: demux of real MP4 fixtures (flat and fragmented)', async () => {
  for (const name of ['tone-flat.mp4', 'tone-fragmented.mp4']) {
    const d = await demuxMp4Audio(fixtureBuffer(name));
    assert.equal(d.codec, 'mp4a.40.2', name);
    assert.equal(d.sampleRate, 22050, name);
    assert.equal(d.channels, 1, name);
    assert.ok(d.description && d.description.length >= 2, name + ': AAC description present');
    assert.ok(d.samples.length >= 10, name + ': samples extracted');
    for (let i = 1; i < d.samples.length; i++) {
      assert.ok(d.samples[i].timestampUs > d.samples[i - 1].timestampUs, name + ': timestamps increase');
    }
    const last = d.samples[d.samples.length - 1];
    const endS = (last.timestampUs + last.durationUs) / 1e6;
    assert.ok(endS > 0.45 && endS < 0.6, name + ': ends near 0.5 s (got ' + endS + ')');
  }
});

// A WebCodecs stand-in: records its configuration and chunks, and
// answers each decode with one planar AudioData of a constant value.
function installFakeWebCodecs({ supported = true, framesPerChunk = 1024, value = 0.25, stall = false } = {}) {
  const saved = {
    AudioDecoder: globalThis.AudioDecoder,
    EncodedAudioChunk: globalThis.EncodedAudioChunk,
  };
  const seen = { configs: [], chunks: [], constructed: 0 };
  class FakeAudioData {
    constructor(timestamp) {
      this.format = 'f32-planar';
      this.numberOfChannels = 1;
      this.numberOfFrames = framesPerChunk;
      this.sampleRate = 22050;
      this.timestamp = timestamp;
    }
    allocationSize() { return framesPerChunk * 4; }
    copyTo(arr) { arr.fill(value); }
    close() {}
  }
  class FakeEncodedAudioChunk {
    constructor(init) { Object.assign(this, init); seen.chunks.push(init); }
  }
  class FakeAudioDecoder {
    static async isConfigSupported(config) {
      seen.configs.push(config);
      return supported ? { supported: true, config } : { supported: false };
    }
    constructor(callbacks) { this.callbacks = callbacks; seen.constructed += 1; seen.decoder = this; }
    get decodeQueueSize() { return stall ? 200 : 0; }
    configure() {}
    decode(chunk) { if (!stall) this.callbacks.output(new FakeAudioData(chunk.timestamp)); }
    async flush() {}
    close() {}
  }
  globalThis.AudioDecoder = FakeAudioDecoder;
  globalThis.EncodedAudioChunk = FakeEncodedAudioChunk;
  return {
    seen,
    restore() {
      if (saved.AudioDecoder === undefined) delete globalThis.AudioDecoder;
      else globalThis.AudioDecoder = saved.AudioDecoder;
      if (saved.EncodedAudioChunk === undefined) delete globalThis.EncodedAudioChunk;
      else globalThis.EncodedAudioChunk = saved.EncodedAudioChunk;
    },
  };
}

await test('media tier 2: decode streams demuxed samples through WebCodecs in order', async () => {
  const fake = installFakeWebCodecs();
  try {
    const chunks = [];
    const frames = await decodeMp4WithWebCodecs(fixtureBuffer('tone-fragmented.mp4'),
      (channelArrays, sampleRate, timestampUs) => chunks.push({ channelArrays, sampleRate, timestampUs }));
    const demuxed = await demuxMp4Audio(fixtureBuffer('tone-fragmented.mp4'));
    assert.equal(fake.seen.configs.length, 1);
    assert.equal(fake.seen.configs[0].codec, 'mp4a.40.2');
    assert.equal(fake.seen.configs[0].sampleRate, 22050);
    assert.ok(fake.seen.configs[0].description instanceof Uint8Array);
    assert.equal(fake.seen.chunks.length, demuxed.samples.length);
    assert.equal(fake.seen.chunks[0].timestamp, demuxed.samples[0].timestampUs);
    assert.equal(chunks.length, demuxed.samples.length);
    assert.equal(frames, demuxed.samples.length * 1024);
    for (let i = 1; i < chunks.length; i++) {
      assert.ok(chunks[i].timestampUs > chunks[i - 1].timestampUs, 'output in presentation order');
    }
    assert.equal(chunks[0].channelArrays[0][0], 0.25);
  } finally { fake.restore(); }
});

await test('media tier 2: unsupported codec config rejects before any decode', async () => {
  const fake = installFakeWebCodecs({ supported: false });
  try {
    await assert.rejects(
      () => decodeMp4WithWebCodecs(fixtureBuffer('tone-flat.mp4'), () => {}),
      /cannot decode codec mp4a\.40\.2/);
    assert.equal(fake.seen.chunks.length, 0);
  } finally { fake.restore(); }
});

await test('media tier 2: a decoder error during the backpressure wait settles the decode', async () => {
  const fake = installFakeWebCodecs({ stall: true });
  try {
    const promise = decodeMp4WithWebCodecs(fixtureBuffer('tone-flat.mp4'), () => {});
    // The stalled decoder never outputs, so the feed loop parks in
    // the backpressure wait; an error there must wake it and reject,
    // never leave the promise unsettled.
    await new Promise((r) => setTimeout(r, 20));
    fake.seen.decoder.callbacks.error(new Error('async boom'));
    await assert.rejects(promise, /async boom/);
  } finally { fake.restore(); }
});

await test('media tier 2 routing: native failure falls back, and only for MP4 files in WebCodecs browsers', async () => {
  const nativeErr = new Error('native boom');
  const savedCtx = globalThis.AudioContext;
  globalThis.AudioContext = class {
    async decodeAudioData() { throw nativeErr; }
    async close() {}
  };
  const fileOf = (name, buf) => ({ name, type: '', arrayBuffer: async () => buf.slice(0) });
  const fake = installFakeWebCodecs();
  try {
    // MP4 + WebCodecs present: tier 2 runs, callback fires, PCM returns.
    let tier2Calls = 0;
    const pcm = await decodeFileTo16kMono(
      fileOf('take.mp4', fixtureBuffer('tone-flat.mp4')), () => { tier2Calls += 1; });
    assert.equal(tier2Calls, 1);
    assert.ok(pcm instanceof Float32Array && pcm.length > 3000);
    for (const v of pcm) assert.ok(Math.abs(v - 0.25) < 0.05, 'constant input resamples to itself');
    // WebM: gate blocks tier 2; the identical native error propagates.
    await assert.rejects(
      () => decodeFileTo16kMono(fileOf('take.webm', fixtureBuffer('tone-flat.mp4'))),
      (err) => err === nativeErr);
    // No AudioDecoder (Safari < 26 shape): same unchanged failure.
    delete globalThis.AudioDecoder;
    await assert.rejects(
      () => decodeFileTo16kMono(fileOf('take.mp4', fixtureBuffer('tone-flat.mp4'))),
      (err) => err === nativeErr);
  } finally {
    fake.restore();
    if (savedCtx === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = savedCtx;
  }
});

await test('wiring: version indicator under the title is fed by VERSIONS.webapp (2.5.1)', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('id="appVersion"'), 'index has the version indicator element');
  const titleAt = index.indexOf('</h1>');
  const indicatorAt = index.indexOf('id="appVersion"');
  assert.ok(indicatorAt > titleAt && indicatorAt < index.indexOf('id="cfgLine"'),
    'indicator sits under the title, above the configuration line');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("$('appVersion').textContent = VERSIONS.webapp"),
    'indicator text is the package version string, set at page load');
});

await test('wiring: tier-2 gate loads no mp4box, and the page names the fallback beside the control (2.5.0)', () => {
  const pure = readFileSync(new URL('../js/media-mp4-pure.js', import.meta.url), 'utf8');
  assert.ok(!/^\s*import\s/m.test(pure), 'the gate module has no import statements, so gating never loads mp4box');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('extracted another way'), 'status names the fallback while it runs');
  assert.ok(main.includes('That file could not be decoded.'), 'final failure text unchanged');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('media-mp4'), 'tier 2 is not loaded on the normal path');
});

/* ---------------- fingerprint-form submissions (2.6.0) ---------------- */

// A fingerprint fixture: items, their base64 (as the status
// response carries them), the raw bytes, and the signed SHA-256.
const fpItemsFixture = new Uint32Array([0, 1, 0x12345678, 0xffffffff, 42, 7]);
const fpB64 = encodeRawFingerprint(fpItemsFixture);
const fpDecoded = decodeRawFingerprint(fpB64);
const fpBytes = new Uint8Array(
  fpDecoded.buffer, fpDecoded.byteOffset, fpDecoded.byteLength);
const FP_SHA = await sha256Hex(fpBytes);

await test('package v2: fingerprint form adds the Chromaprint SHA-256 line and names the fingerprint file', () => {
  const fpHtml = assemblePackage({ ...pkgInput, fingerprintSha256: FP_SHA });
  const v = parsePackageVerification(fpHtml).verification;
  assert.equal(v['Chromaprint SHA-256'], FP_SHA);
  assert.equal(v['Audio file'], 'submission-fingerprint.bin');
  assert.equal(v['Audio file'], FINGERPRINT_FILE_NAME);
  const iAudio = fpHtml.indexOf('<dt>Audio SHA-256</dt>');
  const iFp = fpHtml.indexOf('<dt>Chromaprint SHA-256</dt>');
  const iTr = fpHtml.indexOf('<dt>Transcript SHA-256</dt>');
  assert.ok(iAudio >= 0 && iFp > iAudio && iTr > iFp,
    'the line sits immediately after Audio SHA-256');
  // Everything else is identical to the WAV-form assembly: removing
  // the one added line and restoring the file name recovers it.
  const stripped = fpHtml
    .replace('<dt>Chromaprint SHA-256</dt><dd>' + FP_SHA + '</dd>\n', '')
    .replace('<dt>Audio file</dt><dd>' + FINGERPRINT_FILE_NAME + '</dd>',
      '<dt>Audio file</dt><dd>submission-audio.wav</dd>');
  assert.equal(stripped, html);
});

await test('package v2: no fingerprint hash, "none", or a malformed value leaves the assembly unchanged', () => {
  assert.equal(assemblePackage(pkgInput), html);
  assert.equal(assemblePackage({ ...pkgInput, fingerprintSha256: 'none' }), html);
  assert.equal(assemblePackage({ ...pkgInput, fingerprintSha256: 'zz' }), html);
  assert.ok(!('Chromaprint SHA-256' in parsePackageVerification(html).verification));
});

await test('chunksFromCanonical: round-trips canonicalTranscript output', () => {
  const chunks = [
    { start: 0, text: 'Hello world this is the feed' },
    { start: 25.7, text: 'a later chunk' },
    { start: 4520, text: 'much later chunk about reflux' },
  ];
  const canon = canonicalTranscript(chunks);
  const parsed = chunksFromCanonical(canon);
  assert.deepEqual(parsed, [
    { start: 0, text: 'Hello world this is the feed' },
    { start: 25, text: 'a later chunk' },
    { start: 4520, text: 'much later chunk about reflux' },
  ]);
  assert.equal(canonicalTranscript(parsed), canon);
  // A line with no marker is kept, at start 0 — never dropped.
  assert.deepEqual(chunksFromCanonical('no marker on this line'),
    [{ start: 0, text: 'no marker on this line' }]);
  assert.deepEqual(chunksFromCanonical(''), []);
});

await test('fingerprint form decision: a real signed sha takes the fingerprint form; "none" and pre-2.7.0 bundles do not', () => {
  assert.equal(bundleChromaprintSha({ chromaprint_sha256: FP_SHA }), FP_SHA);
  assert.equal(bundleChromaprintSha({ chromaprint_sha256: 'none' }), null);
  assert.equal(bundleChromaprintSha({ ...bundle }), null,
    'a pre-2.7.0 bundle has no chromaprint_sha256 field');
  assert.equal(bundleChromaprintSha({ chromaprint_sha256: 'A'.repeat(64) }), null,
    'uppercase is not the hex form the Worker signs');
  assert.equal(bundleChromaprintSha(null), null);
});

await test('fingerprint verification: exact contents pass; a tampered fingerprint fails by name', async () => {
  const fpBundle = {
    chromaprint_sha256: FP_SHA, transcript_sha256: SHA_B,
    critique_sha256: SHA_C,
  };
  const good = {
    fingerprintSha256: FP_SHA, transcriptSha256: SHA_B,
    critiqueSha256: SHA_C,
  };
  assert.deepEqual(verifyFingerprintContents(fpBundle, good), []);
  // The tamper the page refuses on: bytes that do not hash to the
  // signed chromaprint_sha256.
  const tampered = new Uint8Array(fpBytes);
  tampered[0] ^= 0xff;
  const tamperedSha = await sha256Hex(tampered);
  assert.notEqual(tamperedSha, FP_SHA);
  assert.deepEqual(
    verifyFingerprintContents(fpBundle, { ...good, fingerprintSha256: tamperedSha }),
    ['fingerprint']);
  // Since 2.7.0 the transcript and critique are not re-hashed:
  // only the fingerprint hash is verified before packaging.
  assert.deepEqual(
    verifyFingerprintContents(fpBundle, { ...good, transcriptSha256: SHA_A }),
    []);
  assert.deepEqual(
    verifyFingerprintContents(fpBundle, { ...good, critiqueSha256: SHA_A }),
    []);
  assert.deepEqual(verifyFingerprintContents(null, good), ['fingerprint']);
});

await test('fingerprint ZIP: entries are exactly the HTML and the fingerprint bin; the bin hashes to the signed sha', async () => {
  const fpHtml = assemblePackage({
    ...pkgInput, audioFileName: FINGERPRINT_FILE_NAME,
    fingerprintSha256: FP_SHA,
  });
  const zip = buildZipBytes([
    { name: 'submission.html', data: new TextEncoder().encode(fpHtml) },
    { name: FINGERPRINT_FILE_NAME, data: fpBytes },
  ]);
  const { entries } = unzipStored(zip);
  assert.deepEqual(entries.map((e) => e.name),
    ['submission.html', 'submission-fingerprint.bin']);
  assert.deepEqual(entries[1].data, fpBytes);
  assert.equal(await sha256Hex(entries[1].data), FP_SHA);
  assert.ok(!entries.some((e) => e.name.endsWith('.wav')), 'no WAV entry');
});

await test('fresh computer: a retrieved job builds the fingerprint ZIP from the Worker transcript and fingerprint', async () => {
  const videoId = 'abc123XYZ_-';
  const chunks = [
    { start: 0, text: 'Hello world this is the feed' },
    { start: 25, text: 'explains the reflux ratio' },
  ];
  const canon = canonicalTranscript(chunks);
  const retrievedBundle = {
    ...bundle,
    transcript_sha256: await sha256Hex(canon),
    critique_sha256: await sha256Hex(bundle.critique),
    youtube_video_sha256: await sha256Hex(videoId),
    chromaprint_sha256: FP_SHA,
  };
  assert.equal(bundleChromaprintSha(retrievedBundle), FP_SHA,
    'the retrieved bundle takes the fingerprint form');
  // No local entry and no local audio: the transcript comes from
  // the status response's text, parsed back into chunks, and its
  // canonical hash must equal the signed one.
  const parsedChunks = chunksFromCanonical(canon);
  assert.equal(await sha256Hex(canonicalTranscript(parsedChunks)),
    retrievedBundle.transcript_sha256);
  // The fingerprint bytes decode from the status response's base64
  // and hash to the signed chromaprint_sha256.
  const items = decodeRawFingerprint(fpB64);
  const bytes = new Uint8Array(items.buffer, items.byteOffset, items.byteLength);
  assert.equal(await sha256Hex(bytes), retrievedBundle.chromaprint_sha256);
  assert.deepEqual(verifyFingerprintContents(retrievedBundle, {
    fingerprintSha256: await sha256Hex(bytes),
    transcriptSha256: await sha256Hex(canonicalTranscript(parsedChunks)),
    critiqueSha256: await sha256Hex(retrievedBundle.critique),
  }), []);
  // The link is package data, not a checked binding (2.6.19,
  // 2.7.0): the page parses the supplied link for its video ID
  // and packages that link; no video-hash comparison is made.
  const suppliedId = parseYouTubeVideoId('https://youtu.be/' + videoId);
  assert.equal(suppliedId, videoId);
  // Duration with no local record: fingerprint items × 0.124 s.
  assert.ok(Math.abs(items.length * 0.124 - 0.744) < 1e-9);
  // The package built from the parsed chunks carries the signed
  // lines and the retrieved transcript, line for line.
  const fpHtml = assemblePackage({
    youtubeLink: canonicalWatchUrl(videoId),
    audioFileName: FINGERPRINT_FILE_NAME,
    durationS: items.length * 0.124,
    chunks: parsedChunks,
    bundle: retrievedBundle,
    fingerprintSha256: retrievedBundle.chromaprint_sha256,
  });
  const parsed = parsePackageVerification(fpHtml);
  assert.equal(parsed.verification['Chromaprint SHA-256'], FP_SHA);
  assert.equal(parsed.verification['Audio file'], 'submission-fingerprint.bin');
  assert.equal(parsed.verification['Audio duration'], '0.7');
  assert.deepEqual(parsed.transcriptLines, canon.split('\n'));
  const zip = buildZipBytes([
    { name: 'submission.html', data: new TextEncoder().encode(fpHtml) },
    { name: FINGERPRINT_FILE_NAME, data: bytes },
  ]);
  assert.deepEqual(unzipStored(zip).entries.map((e) => e.name),
    ['submission.html', 'submission-fingerprint.bin']);
});

await test('wiring: cross-assignment guard on the row Generate ZIP button (2.6.2, 2.6.16)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("if (bundle && entry.pkg !== cfg.pkg)"),
    'a job of another assignment gets no Generate ZIP button on this page');
  assert.ok(main.includes('open its assignment\u2019s link in Canvas'),
    'the guarded row says where its ZIP is built');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('Turn a graded job into your Canvas submission'),
    'the conversion panel heading is gone with the panel');
  assert.ok(main.includes('To build this job\u2019s submission ZIP'),
    'the guarded row itself states the guard (the section preamble went in the 2.6.20 diet)');
});
await test('wiring: writing corrections from the 2026-11-26 audit (2.6.2)', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const jobs = readFileSync(new URL('../js/jobs.js', import.meta.url), 'utf8');
  const pkg = readFileSync(new URL('../js/package.js', import.meta.url), 'utf8');
  assert.ok(!html.includes('carries its recording fingerprint')
    && !main.includes('carries the recording\u2019s fingerprint'),
    'no "carries" for "has" in the retrieval texts');
  assert.ok(!html.includes('Retrieving on a different browser'),
    'the different-browser retrieval section is gone (2.6.11)');
  assert.ok(!html.includes('the same three bands'), 'no unresolvable "bands" reference');
  assert.ok(main.includes('Open this page from the link your teacher put in Canvas'),
    'the link-check message names the Canvas link');
  assert.ok(!jobs.includes('grading Worker answered') && !jobs.includes('no grading Worker'),
    'student errors name the grading service, not the Worker');
  assert.ok(!pkg.includes('Audio duration is a plain number'),
    'the stray duration sentence is gone from the submission file');
  assert.ok(pkg.includes('<dt>Audio duration unit</dt><dd>seconds (s)</dd>'),
    'the duration unit is a labelled entry');
  assert.ok(!html.includes('its fingerprint goes into the submission ZIP'),
    'the step-2 fingerprint sentence went with the 2.6.20 text diet');
  assert.ok(!html.includes('for a job sent with a checked link, with the recording'),
    'the opening paragraph does not tie the fingerprint form to a checked link (2.6.3)');
  assert.ok(main.includes('Verifying the fingerprint against the signed grade record'),
    'the ZIP progress line names the fingerprint verification (2.7.0)');
});

await test('wiring: jobs render as a table; no recovery-code control on the row (2.6.16)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(main.includes("table.className = 'jobstable'"),
    'the jobs list builds a table');
  assert.ok(main.includes("for (const h of ['Job', 'Grades', 'YouTube link', 'Actions'])"),
    'the table carries the four approved columns');
  assert.ok(index.includes('.jobstable'), 'the table styles are in the page');
  assert.ok(index.includes('@media (max-width: 620px)'),
    'the table stacks on phone widths');
  assert.ok(!main.includes('Copy recovery code') && !main.includes('codeBtn'),
    'the row carries no recovery-code control (2.6.11)');
  assert.ok(main.includes("forgetBtn.textContent = 'Remove from this browser'"),
    'Remove sits in the row’s Actions cell');
});
await test('wiring: the 5-second poll is not blocked by focus in the jobs list (2.6.6)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const poll = main.slice(main.indexOf('async function refreshJobs'),
    main.indexOf('setInterval(refreshJobs'));
  assert.ok(!poll.includes('activeElement'),
    'refreshJobs does not skip a poll because focus sits inside the jobs list');
  assert.ok(main.includes('row.dataset.jobKey = key;'),
    'each job row carries its job key for focus restoration');
  assert.ok(main.includes("ae.dataset.act && box.contains(ae)"),
    'the render notes the focused control before the swap');
  assert.ok(main.includes('target.focus({ preventScroll: true })'),
    'the render restores focus to the matching control in the rebuilt row');
  assert.ok(main.includes('expandedJobs.has(key)'),
    'an open details panel stays open across a refresh rebuild');
  const download = main.slice(main.indexOf('async function packageSubmissionZip'),
    main.indexOf('function makeZipButton'));
  assert.ok(!download.includes('removeJobEntry'),
    'downloading a submission ZIP keeps the job row, so the ZIP can be downloaded again');
  assert.ok(download.includes('you can download '),
    'the Done line tells the student the ZIP can be downloaded again');
});

await test('wiring: no step-5 confirmation box; stuck rows say the service cannot be reached (2.6.9)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('id="confirmChk"') && !main.includes('confirmChk'),
    'the step-5 confirmation checkbox is gone from page and code');
  assert.ok(!main.includes('transcriptionComplete && confirmed'),
    'Send no longer waits on a confirmation flag');
  assert.ok(main.includes('statusFailures.set(key, (statusFailures.get(key) || 0) + 1)'),
    'failed status fetches are counted per job');
  assert.ok(main.includes('(statusFailures.get(key) || 0) >= 3'),
    'the cannot-reach state needs three failed rounds');
  assert.ok(main.includes('can\u2019t reach the grading service \u2014 retrying'),
    'the row states the failure instead of sitting at checking\u2026');
});

await test('wiring: the Generate ZIP button follows readability; nothing is checked on paste (2.6.18)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('if (parseYouTubeVideoId(rowLinkDraft(entry)))'),
    'the button renders while the field holds a readable link');
  assert.ok(main.includes('function makeZipButton(entry, bundle)'),
    'one maker builds the button for renders and in-place toggles alike');
  assert.ok(!main.includes('runRowCheck') && !main.includes('rowChecks'),
    'no standing row check state remains');
  assert.ok(!main.includes('ytConfirmChk') && !main.includes('finConfirmChk'),
    'no confirmation checkbox is read anywhere');
});

await test('wiring: section 7 redesign — table rows, details row, compact review (2.6.7, 2.6.16)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const rowFn = main.slice(main.indexOf('function renderJobRow'),
    main.indexOf('// Rendering is serialised'));
  assert.ok(rowFn.includes("labelSpan.textContent = label + ' · ' + statusText"),
    'the row label is the course/assignment label plus the status — no kind, no link wording');
  assert.ok(!main.includes("? 'Final' : 'Practice'"),
    'no Practice/Final label anywhere in the page (2.6.16)');
  assert.ok(main.includes("'Show details'") && main.includes("'Hide details'"),
    'one toggle opens and closes the job’s details row');
  assert.ok(rowFn.includes('actions.append(forgetBtn)'),
    'Remove lives in the Actions cell (2.6.16)');
  assert.ok(!main.includes('Checks: recording'),
    'no ZIP review panel remains to state the checks (2.7.0)');
  assert.ok(main.includes('rowCheckedInfo'),
    'the identity the review showed — video title and transcript opening — lives in the row (2.7.0)');
  assert.ok(html.includes('.jobstable .jobgrades'),
    'the grades sit in the table’s Grades column');
  assert.ok(rowFn.includes("'Necessary for ZIP generation'") ||
    main.includes("'Necessary for ZIP generation'"),
    'a row with no readable link carries the one succinct line');
  assert.ok(!main.includes('Add a YouTube link to download the ZIP.'),
    'the older caption wording is gone');
  assert.ok(main.includes("zipBtn.textContent = 'Generate ZIP'"),
    'a readable link produces the Generate ZIP button');
  assert.ok(main.includes("clearBtn.textContent = '×'"),
    'a populated field carries the × clear control (built by buildLinkField since 2.9.1)');
});
await test('wiring: no recovery-code control anywhere on the page (2.6.11)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('Copy recovery code') && !main.includes('Show recovery code'),
    'no job row carries a recovery-code button');
  assert.ok(main.includes('entry.retrieval_code'),
    'the entry\u2019s stored token is still used internally, for polling and the ZIP');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('picked at the time'),
    'the retrieval note no longer mentions student-picked codes');
  assert.ok(!html.includes('shows it once'),
    'no page text still claims the code is shown only once');
  assert.ok(!main.includes('it is not shown again'),
    'the send-time line no longer claims the code is never shown again');
});

await test('wiring: no add-link button; the row field is the link route (2.6.16)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('addlink'), 'no per-row add-link button remains');
  assert.ok(!main.includes('make this your submission'),
    'the conversion wording is gone');
  assert.ok(main.includes("input.dataset.act = 'ytlink'"),
    'each ready row carries its own link field');
  assert.ok(main.includes('previewLoad(id, true, key);') && main.includes('}, 400);'),
    'dwelling on a populated link cell plays its video in the preview area');
  assert.ok(main.includes('if (!document.contains(input)) return;'),
    'the hover timer re-validates, so a cleared or rebuilt row cannot resurrect its video (2.6.20)');
  assert.ok(main.includes('previewPlayer.mute()') || main.includes('ev.target.mute()'),
    'the preview is muted before it plays — no audible autoplay');
});
await test('wiring: a link added or replaced in a row plays at once (2.6.20)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('function previewOnLinkCommit(key, videoId)'),
    'one helper takes the viewing area over for a committed link');
  assert.ok(main.includes('previewOnLinkCommit(key, nowParsed);'),
    'the field commit path plays the new video without a hover');
  assert.ok(main.includes('previewOnLinkCommit(key, checkedId);'),
    'the Generate ZIP check path also takes the player over, with the returned video ID');
  assert.ok(main.includes('nowParsed !== prevParsed'),
    'the takeover fires on a change of video, not on every keystroke');
});

/* ---------------- YouTube API load + preview failures (2.9.2) ---------------- */

// A fake loader environment: the test drives the ready
// callback, the script error and the clock by hand.
function fakeYtEnv() {
  const timers = new Map();
  let nextId = 1;
  const env = {
    ytValue: undefined,
    readyFn: null,
    scriptCalls: [],
    lastTimerMs: null,
    yt() { return env.ytValue; },
    onReady(fn) { env.readyFn = fn; },
    addScript(src, onerror) { env.scriptCalls.push({ src, onerror }); },
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, fn); env.lastTimerMs = ms; return id; },
    clearTimeout(id) { timers.delete(id); },
    fireTimers() { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); },
    timerCount() { return timers.size; },
    becomeReady(yt) { env.ytValue = yt; if (env.readyFn) env.readyFn(); },
  };
  return env;
}
const FAKE_YT = { Player: function () {} };

await test('ytapi (2.9.2): a script that never becomes ready times out, and the next attempt retries from scratch', async () => {
  const env = fakeYtEnv();
  const load = createYouTubeApiLoader(env);
  const first = load();
  assert.equal(env.scriptCalls.length, 1, 'the first attempt appends the script');
  assert.equal(env.scriptCalls[0].src, YT_API_URL);
  assert.equal(env.lastTimerMs, YT_API_TIMEOUT_MS, 'the load carries the stated timeout');
  assert.equal(YT_API_TIMEOUT_MS, 10_000, 'the timeout is 10 s');
  const watched = assert.rejects(first, /could not be loaded/);
  env.fireTimers();   // the timeout fires; the API never announced itself
  await watched;
  const second = load();
  assert.equal(env.scriptCalls.length, 2,
    'the failed load is forgotten — the retry appends the script again');
  env.becomeReady(FAKE_YT);
  assert.equal(await second, FAKE_YT, 'the retry succeeds once the API arrives');
});

await test('ytapi (2.9.2): a script error rejects, and the next attempt retries from scratch', async () => {
  const env = fakeYtEnv();
  const load = createYouTubeApiLoader(env);
  const first = load();
  const watched = assert.rejects(first, /could not be loaded/);
  env.scriptCalls[0].onerror();
  await watched;
  assert.equal(env.timerCount(), 0, 'the timeout is cleared with the failure');
  const second = load();
  assert.equal(env.scriptCalls.length, 2,
    'the errored load is forgotten — the retry appends the script again');
  env.becomeReady(FAKE_YT);
  assert.equal(await second, FAKE_YT, 'the retry succeeds once the API arrives');
});

await test('ytapi (2.9.2): concurrent loads share one script; an already-loaded API resolves at once', async () => {
  const env = fakeYtEnv();
  const load = createYouTubeApiLoader(env);
  const a = load();
  const b = load();
  assert.equal(a, b, 'one in-flight load is shared');
  assert.equal(env.scriptCalls.length, 1, 'the script is appended once');
  env.becomeReady(FAKE_YT);
  assert.equal(await a, FAKE_YT);
  assert.equal(await load(), FAKE_YT, 'a loaded API resolves without a new script');
  assert.equal(env.scriptCalls.length, 1);
});

await test('ytapi (2.9.2): player error numbers map to the plain preview lines', () => {
  assert.equal(previewErrorMessage(101), PREVIEW_EMBED_MESSAGE,
    '101 is the embed refusal');
  assert.equal(previewErrorMessage(150), PREVIEW_EMBED_MESSAGE,
    '150 is the embed refusal');
  assert.equal(previewErrorMessage(100), PREVIEW_UNAVAILABLE_MESSAGE,
    '100 is a video not found or private');
  assert.equal(previewErrorMessage(2), PREVIEW_LOAD_MESSAGE,
    'any other error falls back to the could-not-be-loaded line');
  assert.equal(previewErrorMessage(undefined), PREVIEW_LOAD_MESSAGE,
    'a missing error number falls back to the could-not-be-loaded line');
  for (const line of [PREVIEW_LOAD_MESSAGE, PREVIEW_EMBED_MESSAGE, PREVIEW_UNAVAILABLE_MESSAGE]) {
    assert.ok(line.includes('opens the video on YouTube') || line.includes('opens it on YouTube'),
      'each line points at the link in the table: ' + line);
  }
});

await test('wiring (2.9.2): preview failures surface as plain lines in the area', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes("from './ytapi.js'"),
    'main.js takes the API loader from ytapi.js');
  assert.ok(main.includes('const loadYouTubeApi = createYouTubeApiLoader();'),
    'the page loader is the ytapi loader');
  assert.ok(!main.includes('ytApiPromise'),
    'the old cached-forever promise is gone');
  assert.ok(main.includes('previewShowMessage(PREVIEW_LOAD_MESSAGE)'),
    'an API load failure puts the could-not-be-loaded line in the preview area');
  assert.ok(main.includes('onError: (ev) => previewOnPlayerError(ev)'),
    'the player is created with an error handler');
  assert.ok(main.includes('previewErrorMessage(ev && ev.data)'),
    'the handler maps the player error number to its line');
  assert.ok(main.includes('previewClear();') && main.includes('previewShowMessage(message)'),
    'the handler clears the player before showing the line, so another row can still load');
  assert.ok(main.includes('previewShowIdle()'),
    'clearing the area restores the idle line, never a stale failure line');
});

/* ---------------- COEP-safe YouTube preview iframe (2.9.8) ---------------- */

await test('ytapi (2.9.8): canEmbedYouTubeIframe classifies Chromium, Safari, and Firefox under COEP', () => {
  // Safari / non-isolated context: embed works normally without credentialless.
  assert.deepEqual(
    canEmbedYouTubeIframe({ crossOriginIsolated: false, iframeCredentiallessSupported: false }),
    { supported: true, credentialless: false },
    'non-isolated browsers embed normally without credentialless');
  // Chromium under COOP/COEP: embed requires <iframe credentialless>.
  assert.deepEqual(
    canEmbedYouTubeIframe({ crossOriginIsolated: true, iframeCredentiallessSupported: true }),
    { supported: true, credentialless: true },
    'cross-origin isolated Chromium requires credentialless iframe');
  // Firefox under COEP: crossOriginIsolated is true but iframe.credentialless is absent.
  assert.deepEqual(
    canEmbedYouTubeIframe({ crossOriginIsolated: true, iframeCredentiallessSupported: false }),
    { supported: false, credentialless: false },
    'isolated browser without iframe credentialless must fall back cleanly');
  assert.ok(PREVIEW_BROWSER_UNSUPPORTED_MESSAGE.includes('YouTube'),
    'unsupported-browser message points the student to the YouTube link');
});

await test('ytapi (2.9.8): buildYouTubeEmbedUrl validates IDs and builds JS-API embed URLs', () => {
  const urlPlay = buildYouTubeEmbedUrl('iHba1F4S7dQ', {
    play: true, origin: 'https://best-take.pages.dev',
  });
  const parsed = new URL(urlPlay);
  assert.equal(parsed.origin, 'https://www.youtube.com');
  assert.equal(parsed.pathname, '/embed/iHba1F4S7dQ');
  assert.equal(parsed.searchParams.get('enablejsapi'), '1');
  assert.equal(parsed.searchParams.get('autoplay'), '1');
  assert.equal(parsed.searchParams.get('mute'), '1');
  assert.equal(parsed.searchParams.get('playsinline'), '1');
  assert.equal(parsed.searchParams.get('origin'), 'https://best-take.pages.dev');

  const urlCue = buildYouTubeEmbedUrl('iHba1F4S7dQ', { play: false, origin: 'null' });
  const parsedCue = new URL(urlCue);
  assert.equal(parsedCue.searchParams.get('autoplay'), '0');
  assert.equal(parsedCue.searchParams.get('origin'), null,
    'non-http(s) origin is omitted instead of sending origin=null');

  for (const bad of ['', 'short', '../evil12345', 'iHba1F4S7dQ?x=1', null, undefined]) {
    assert.throws(() => buildYouTubeEmbedUrl(bad, { play: true }),
      'invalid videoId is rejected fail-closed: ' + String(bad));
  }
});

await test('ytapi (2.9.8): createYouTubeEmbedIframe sets credentialless strictly before src', () => {
  function makeMockDoc() {
    const ops = [];
    const attrs = new Map();
    let _src = '';
    let _cred = false;
    const el = {
      id: '', width: '', height: '', title: '', allow: '', referrerPolicy: '',
      set credentialless(v) { _cred = Boolean(v); ops.push('prop:credentialless=' + _cred); },
      get credentialless() { return _cred; },
      set src(v) { _src = String(v); ops.push('prop:src'); },
      get src() { return _src; },
      setAttribute(k, v) { attrs.set(k, String(v)); ops.push('attr:' + k); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    };
    return {
      ops,
      el,
      doc: { createElement(tag) { assert.equal(tag, 'iframe'); return el; } },
    };
  }

  const iso = makeMockDoc();
  const iframe = createYouTubeEmbedIframe('iHba1F4S7dQ', {
    play: true,
    origin: 'https://best-take.pages.dev',
    credentialless: true,
    doc: iso.doc,
  });
  assert.equal(iframe.id, 'ytPreviewPlayer');
  assert.equal(iframe.credentialless, true);
  assert.equal(iframe.getAttribute('credentialless'), '');
  assert.equal(iframe.referrerPolicy, 'strict-origin-when-cross-origin');
  assert.ok(iframe.allow.includes('autoplay'));
  const credPropIdx = iso.ops.indexOf('prop:credentialless=true');
  const credAttrIdx = iso.ops.indexOf('attr:credentialless');
  const srcIdx = iso.ops.indexOf('prop:src');
  assert.ok(credPropIdx !== -1 && credAttrIdx !== -1 && srcIdx !== -1);
  assert.ok(credPropIdx < srcIdx && credAttrIdx < srcIdx,
    'credentialless must be set before src so Chromium initiates a credentialless navigation');

  const nonIso = makeMockDoc();
  const plain = createYouTubeEmbedIframe('iHba1F4S7dQ', {
    play: false,
    origin: 'https://best-take.pages.dev',
    credentialless: false,
    doc: nonIso.doc,
  });
  assert.equal(plain.credentialless, false);
  assert.equal(plain.getAttribute('credentialless'), null);
});

await test('ytapi (2.9.8): ready watchdog catches silent iframe blocks and cancels cleanly', () => {
  const env = fakeYtEnv();
  const watchdog = createReadyWatchdog(env);
  let timeouts = 0;

  // Fires if onReady never arrives.
  watchdog.start(() => { timeouts += 1; });
  assert.equal(env.lastTimerMs, YT_PLAYER_READY_TIMEOUT_MS);
  assert.equal(env.timerCount(), 1);
  env.fireTimers();
  assert.equal(timeouts, 1, 'watchdog fires when iframe never signals ready');

  // Cancelled when onReady arrives in time.
  watchdog.start(() => { timeouts += 1; });
  watchdog.cancel();
  assert.equal(env.timerCount(), 0);
  env.fireTimers();
  assert.equal(timeouts, 1, 'cancelled watchdog does not fire');

  // Re-arming replaces any prior timer without leaking.
  watchdog.start(() => { timeouts += 10; });
  watchdog.start(() => { timeouts += 100; });
  assert.equal(env.timerCount(), 1, 're-arming leaves only one active timer');
  env.fireTimers();
  assert.equal(timeouts, 101, 'only the latest watchdog callback fires');
});

await test('wiring (2.9.8): COEP headers preserved and preview mounts credentialless iframe with watchdog', () => {
  const headers = readFileSync(new URL('../_headers', import.meta.url), 'utf8');
  assert.ok(headers.includes('Cross-Origin-Opener-Policy: same-origin'),
    '_headers keeps COOP: same-origin for SharedArrayBuffer');
  assert.ok(headers.includes('Cross-Origin-Embedder-Policy: credentialless'),
    '_headers keeps COEP: credentialless for multi-threaded Parakeet WASM');

  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('canEmbedYouTubeIframe('),
    'main.js checks iframe embedding capability under COEP');
  assert.ok(main.includes('createYouTubeEmbedIframe('),
    'main.js pre-creates the YouTube embed iframe with credentialless');
  assert.ok(main.includes('new YT.Player(iframe,'),
    'main.js attaches YT.Player to the pre-created credentialless iframe');
  assert.ok(main.includes('previewReadyWatchdog'),
    'main.js arms a ready watchdog so silent COEP/network iframe blocks never stall');
  assert.ok(main.includes('previewPending'),
    'main.js queues pre-ready video switches instead of calling mute/loadVideoById before onReady');
  assert.ok(main.includes('if (!isValidYouTubeVideoId(videoId)) return;'),
    'main.js validates videoId fail-closed before any async call or player reuse');
  assert.ok(main.includes('if (!previewPlayer || (ev && ev.target && ev.target !== previewPlayer)) return;'),
    'previewOnPlayerError ignores late errors after previewClear() or from superseded players');
  assert.ok(main.includes('previewWantPlay'),
    'previewPause() cancels pre-ready autoplay intent before onReady fires');
  assert.equal(isValidYouTubeVideoId('iHba1F4S7dQ'), true);
  assert.equal(isValidYouTubeVideoId('../bad'), false);
});

await test('ytapi & hardening (2.9.9): 3-tier thumbnail fallback, explicit headers, and browser canary wiring', () => {
  assert.equal(buildYouTubeThumbnailUrl('iHba1F4S7dQ'),
    'https://i.ytimg.com/vi/iHba1F4S7dQ/hqdefault.jpg');
  assert.throws(() => buildYouTubeThumbnailUrl('../evil12345'),
    'thumbnail builder rejects malformed video IDs fail-closed');

  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes("img-src 'self' data: blob: https://i.ytimg.com;"),
    'CSP img-src allows static YouTube thumbnails for Tier 2 fallback');
  assert.ok(index.includes('id="ytPreviewFallback"'),
    'index.html includes the Tier 2 clickable thumbnail fallback container');

  const headers = readFileSync(new URL('../_headers', import.meta.url), 'utf8');
  assert.ok(headers.includes('Referrer-Policy: strict-origin-when-cross-origin'),
    '_headers pins Referrer-Policy against YouTube Error 153');
  assert.ok(headers.includes('Permissions-Policy: camera=(), microphone=()'),
    '_headers locks camera/mic off on the submission page');
  assert.ok(headers.includes('/record/*') && headers.includes('Permissions-Policy: camera=(self), microphone=(self)'),
    '_headers explicitly enables camera/mic on /record/* for BestTake Record');

  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('function previewShowFallback('),
    'main.js implements Tier 2 clickable thumbnail fallback with Tier 3 img.onerror degradation');
  assert.ok(main.includes("res.status === 'check_unavailable'"),
    'main.js distinguishes transient YouTube check outages from private/missing videos');

  const canary = readFileSync(new URL('../../integration/browser-canary.mjs', import.meta.url), 'utf8');
  assert.ok(canary.includes('securitypolicyviolation') && canary.includes('window.crossOriginIsolated'),
    'real-browser Playwright canary asserts COOP/COEP isolation and zero CSP/COEP violations');
});

await test('wiring (2.9.3): a waiting row previews like a ready row', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('const wireCellPreview = (input) => {'),
    'one helper wires hover play for a link cell');
  assert.equal(main.split('wireCellPreview(input);').length - 1, 2,
    'both the waiting branch and the ready branch wire it');
  assert.equal(main.split("tdYt.addEventListener('mouseenter'").length - 1, 1,
    'the hover listener exists once, inside the shared helper');
  const waiting = main.slice(main.indexOf('} else if (!bundle) {'),
    main.indexOf('  } else {', main.indexOf('} else if (!bundle) {')));
  assert.ok(waiting.includes('wireCellPreview(input);'),
    'the waiting branch wires hover play');
  assert.ok(waiting.includes('previewOnLinkCommit(key, id);'),
    'a readable link entered while the job waits plays at once');
  assert.ok(waiting.includes('previewMaybeClear(key, null);'),
    'an edit into an unreadable value, and the clear button, clear a preview this row loaded');
});

await test('wiring (2.9.3): the recording chooser is page-owned', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('id="mediaFile"') && index.includes('hidden>'),
    'the real file input is hidden');
  assert.ok(index.includes('<button id="mediaChooseBtn">Choose file</button>'),
    'a page-owned button opens the chooser');
  assert.ok(index.includes('id="mediaFileName">No file chosen</span>'),
    'a page-owned label starts at No file chosen');
  assert.ok(!index.includes('id="mediaStatus">No file chosen.'),
    'the status line no longer carries the misleading label');
  assert.ok(main.includes("$('mediaChooseBtn').addEventListener('click', () => $('mediaFile').click());"),
    'the button drives the real input, whose clear-on-change behaviour stays');
  assert.ok(main.includes('function paintFileChooser()'),
    'one painter carries the chooser state');
  assert.ok(main.includes("'Choose a different file'"),
    'a loaded recording changes the button');
  assert.ok(main.includes('scrubMetadata(sourceName, scrubWords())'),
    'the label shows the name scrubbed the way the source line displays it');
  const meta = main.slice(main.indexOf('function setAudioMeta()'),
    main.indexOf('function setAudioMeta()') + 200);
  assert.ok(meta.includes('paintFileChooser();'),
    'setAudioMeta repaints the chooser, so load, restore and delete all carry the state');
  assert.ok(main.split("sourceName = '';").length - 1 >= 2,
    'the change reset and the loaded-recording delete both clear the source name');
});

await test('wiring: fingerprint-form ZIP path is wired into the review and download steps (2.6.0)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('bundleChromaprintSha(bundle)'),
    'the signed bundle decides the ZIP form at verification time');
  assert.ok(main.includes('verifyFingerprintParts(entry, bundle, anchor, onError, pending)'),
    'the fingerprint verification step is the branch taken for that form');
  assert.ok(main.includes('verifyFingerprintContents(bundle, {'),
    'fingerprint contents are checked against the signed hashes');
  assert.ok(main.includes('decodeRawFingerprint(extras.chromaprint)'),
    'fingerprint bytes are decoded from the status response');
  assert.ok(main.includes('chunksFromCanonical(extras.transcript)'),
    'the retrieved transcript is parsed back into chunks');
  assert.ok(main.includes('res.data.transcript') && main.includes('res.data.chromaprint'),
    'the status response transcript and chromaprint are surfaced per job');
  assert.ok(main.includes('items.length * 0.124'),
    'the packaged duration falls back to the fingerprint length');
  assert.ok(main.includes('name: FINGERPRINT_FILE_NAME'),
    'the ZIP fingerprint entry carries the fingerprint file name');
  assert.ok(main.includes('fingerprintSha256: liveBundle.chromaprint_sha256'),
    'the HTML assembly is told the signed fingerprint hash');
});

/* ---------------- 2.7.0 simplification ---------------- */

await test('wiring: a fingerprint failure blocks the send, beside the Send control (2.7.0)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const submit = main.slice(main.indexOf("$('submitJobBtn').addEventListener"),
    main.indexOf('// --- Retrieval: jobs list'));
  assert.ok(submit.includes('if (!chromaprint)'),
    'the send checks that a fingerprint was computed');
  assert.ok(submit.includes('This recording could not be fingerprinted'),
    'the blocking error states the fingerprint failure');
  assert.ok(submit.indexOf('if (!chromaprint)') < submit.indexOf('buildJobPayload({'),
    'the block runs before the payload is built');
  assert.ok(submit.includes("showError('Sending for grading failed: ' + err.message, err, $('submitJobBtn'))"),
    'the error is shown beside the Send control');
});

await test('wiring: no identifier scan remains; cache list renders from memory (2.8.1)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!main.includes('renderSuspects') && !main.includes('findSuspects')
    && !main.includes('keepSuspects'),
    'the suspected-identifier scan, its rendering and its refresh flag are gone');
  assert.ok(!index.includes('suspectsBox') && !index.includes('Possible identifiers'),
    'the possible-identifiers section markup is gone');
  const scrub = main.slice(main.indexOf("$('scrubField').addEventListener"),
    main.indexOf('// --- Transcription'));
  assert.ok(scrub.includes('refreshDerived();'),
    'typing in the scrub field re-derives the scrubbed views');
  assert.ok(scrub.includes('renderCacheRows(cacheListMemory)'),
    'typing re-renders the recordings list from the in-memory list');
  assert.ok(!scrub.includes('renderCacheList()'),
    'typing does not re-read IndexedDB');
});

await test('wiring: Generate ZIP is one click — check, finalise, re-fetch, package (2.7.0)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const flow = main.slice(main.indexOf('async function generateZipForRow'),
    main.indexOf('// Record that this browser finalised'));
  const iCheck = flow.indexOf('requestYouTubeCheck(');
  const iFin = flow.indexOf('await finalizeJob(cfg.worker, {');
  const iFetch = flow.indexOf('await fetchJobStatus(cfg.worker, {');
  const iPkg = flow.indexOf('await packageSubmissionZip(');
  assert.ok(iCheck >= 0 && iFin > iCheck && iFetch > iFin && iPkg > iFetch,
    'the click runs check → finalize → re-fetch → package in order');
  assert.ok(flow.includes('markEntryFinalised(entry);'),
    'a successful finalize sets the entry finalised flag');
  assert.ok(flow.includes('canonicalWatchUrl(checkedId)') &&
    flow.includes('const checkedId = res.video_id || videoId;'),
    'the canonical watch address is built from the video ID the Worker returned');
  assert.ok(main.includes('checked ? checked.videoId : parsed'),
    'the row open link uses the returned video ID once a check has run');
  assert.ok(!main.includes('zipReviews') && !main.includes('review panel is open'),
    'no review panel state or poll suspension remains');
});

await test('wiring: the poll compares rendered states before rebuilding (2.7.0)', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('function jobsRenderFingerprint(survivors)'),
    'a per-entry status/grades fingerprint is computed for rendering');
  assert.ok(main.includes("b.completeness, b.accuracy, b.critique || '', b.receipt || ''"),
    'the fingerprint covers the rendered grades and critique');
  assert.ok(main.includes('if (renderedFp === lastJobsFingerprint)'),
    'matching states skip the table rebuild, so there is no focus churn');
});

/* ---------------- 2.8.0/2.9.0: run id, sketch, picker, chain, ZIP source ---------------- */

await test('version: webapp is 2.9.5', () => {
  assert.equal(VERSION, '2.9.10');
  assert.equal(VERSIONS.webapp, 'hw-signing-webapp 2.9.10');
});

await test('homework: fetchHomework returns only the homework text and posts pkg + hash', async () => {
  let seen = null;
  const fetchFn = async (url, opts) => {
    seen = { url, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ pkg: 'hw1 v1', homework: 'Explain the thing.' }) };
  };
  const hw = await fetchHomework('https://worker.example', 'hw1 v1', 'a'.repeat(64), fetchFn);
  assert.equal(hw, 'Explain the thing.');
  assert.equal(seen.url, 'https://worker.example/package/homework');
  assert.deepEqual(seen.body, { pkg: 'hw1 v1', pkg_content_sha256: 'a'.repeat(64) });
  const failFn = async () => ({ ok: false, status: 409, json: async () => ({ error: 'package version is closed' }) });
  await assert.rejects(() => fetchHomework('https://worker.example', 'hw1 v1', 'a'.repeat(64), failFn),
    /closed/);
});

await test('homework: page wiring shows the homework section at the top as text only', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(index.includes('id="homeworkSection"'), 'homework section present');
  assert.ok(index.indexOf('id="homeworkSection"') < index.indexOf('id="setupSection"'),
    'homework section sits above the setup and recording sections');
  assert.ok(main.includes('loadHomework()'), 'page loads the homework on open');
  assert.ok(main.includes('para.textContent = block'),
    'homework text is inserted as text, never as markup');
  assert.ok(!main.includes('homeworkBox.innerHTML'), 'homework box is never filled with HTML');
});

await test('sha256sync: published vectors and agreement with node crypto', () => {
  const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hex(sha256Bytes('')),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(hex(sha256Bytes('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(hex(sha256Bytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  assert.equal(hex(sha256Bytes('a'.repeat(1000000))),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
  for (const s of ['café 🔥', 'seed:12345', 'x'.repeat(4097)]) {
    assert.equal(hex(sha256Bytes(s)), nodeSha256(s));
  }
  assert.equal(leadingZeroBits(new Uint8Array([0, 0, 0x0f, 9])), 20);
  assert.equal(leadingZeroBits(new Uint8Array([0x80])), 0);
  assert.equal(leadingZeroBits(new Uint8Array([0, 0])), 16);
});

/* ---------------- the chain (2.9.0) ---------------- */
// The 2.8.x single-shot token has no tests here: the form is
// eliminated on both sides (Worker 2.10.0 treats its fields as
// no proof — covered by the Worker suite), and pow.js carries
// nothing of it.

// An independent recomputation of a whole chain from its
// proof, written directly over node:crypto — the same check
// the Worker's verifier performs, derived from the design
// rather than from chain.js.
function verifyChainIndependent(audio, runId, bits, proof) {
  let prev = CHAIN_GENESIS;
  for (let i = 0; i < proof.count; i++) {
    const seed = 'chain:' + audio + ':' + runId + ':' + i + ':' +
      proof.chunk_hashes[i] + ':' + prev;
    const hex = createHash('sha256')
      .update(seed + ':' + proof.nonces[i], 'utf8').digest('hex');
    const bytes = Buffer.from(hex, 'hex');
    let zeros = 0;
    for (const b of bytes) {
      if (b === 0) { zeros += 8; continue; }
      zeros += Math.clz32(b) - 24; break;
    }
    if (zeros < bits) return false;
    prev = hex;
  }
  return true;
}

const CHAIN_BITS_TEST = 8;
const chainChunks = (texts) => texts.map((t) => nodeSha256(t));

await test('chain: seed format and genesis', () => {
  assert.equal(CHAIN_GENESIS, '0'.repeat(64));
  assert.equal(
    chainLinkSeed(SHA_A, 'run-1', 3, SHA_B, CHAIN_GENESIS),
    'chain:' + SHA_A + ':run-1:3:' + SHA_B + ':' + CHAIN_GENESIS);
  assert.equal(POW_CHAIN_FALLBACK_BITS, 16,
    'the page fallback matches the Worker constant (16 bits)');
});

await test('chain: construction over synthetic chunks, verified independently', async () => {
  const hashes = chainChunks(['first chunk text', 'second chunk text', 'third chunk text']);
  const state = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  const solved = [];
  const driver = startChainSolver(state, {
    createWorker: null, // force the main-thread fallback
    onLink: (index, nonce) => solved.push([index, nonce]),
  });
  hashes.forEach((h, i) => driver.feed(i, h));
  const proof = await chainWhenComplete(state, hashes.length, 10);
  driver.stop();
  assert.ok(proof, 'the chain completes');
  assert.equal(proof.count, 3);
  assert.deepEqual(proof.chunk_hashes, hashes);
  assert.deepEqual(solved.map(([i]) => i), [0, 1, 2],
    'links are reported in order');
  assert.ok(verifyChainIndependent(SHA_A, 'run-1', CHAIN_BITS_TEST, proof),
    'the proof verifies under an independent recomputation');
  assert.ok(chainComplete(state));
  assert.equal(chainFinalDigest(state), state.digests[2]);
});

await test('chain: a nonce that does not verify is refused, and adoption stops there', async () => {
  const hashes = chainChunks(['alpha chunk', 'beta chunk']);
  const state = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  chainAddChunk(state, 0, hashes[0]);
  chainAddChunk(state, 1, hashes[1]);
  // Find a nonce for link 0 that does NOT meet the difficulty.
  let bad = 0;
  while (chainMeets(chainLinkDigest(SHA_A, 'run-1', 0, hashes[0], CHAIN_GENESIS, bad), CHAIN_BITS_TEST)) bad++;
  assert.equal(chainTryAdoptNonce(state, 0, String(bad)), false);
  assert.equal(chainSolvedCount(state), 0);
  // Out of order is refused too: link 1 cannot stand first.
  assert.equal(chainTryAdoptNonce(state, 1, '0'), false);
});

await test('chain: the seed basis is the pre-scrub text — scrub edits change nothing', async () => {
  // The chain is fed the corrected (pre-scrub) chunk texts, as
  // main.js feeds it; a removal applied afterwards is a display
  // and send-text change only. The hashes the chain carries are
  // computed before any scrubbing and are never recomputed.
  const chunksIn = [
    { start: 0, raw: 'Lee opens the talk', corrected: 'Lee opens the talk' },
    { start: 25, raw: 'Lee closes it', corrected: 'Lee closes it' },
  ];
  const hashes = chunksIn.map((c) => nodeSha256(c.corrected));
  const state = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  const driver = startChainSolver(state, { createWorker: null, onLink: () => {} });
  hashes.forEach((h, i) => driver.feed(i, h));
  const proof = await chainWhenComplete(state, 2, 10);
  driver.stop();
  const scrubbedOut = scrubChunks(chunksIn, ['Lee']);
  assert.ok(!scrubbedOut[0].text.includes('Lee'), 'the scrub still applies to the sent text');
  assert.deepEqual(chainProof(state), proof,
    'the completed chain is untouched by the scrub');
  assert.ok(verifyChainIndependent(SHA_A, 'run-1', CHAIN_BITS_TEST, proof));
});

await test('chain: resume continues a stored partial chain', async () => {
  const hashes = chainChunks(['chunk one', 'chunk two', 'chunk three', 'chunk four']);
  // First session: solve the first two links, keep the nonces.
  const first = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  const d1 = startChainSolver(first, { createWorker: null, onLink: () => {} });
  hashes.forEach((h, i) => d1.feed(i, h));
  while (chainSolvedCount(first) < 2) {
    await new Promise((r) => setTimeout(r, 5));
  }
  d1.stop();
  const storedNonces = [...first.nonces];
  assert.equal(storedNonces.length >= 2, true);
  // Second session: a fresh state adopts the stored prefix and
  // solves only the rest.
  const second = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  hashes.forEach((h, i) => chainAddChunk(second, i, h));
  let adopting = true;
  for (let i = 0; i < storedNonces.length; i++) {
    if (adopting && storedNonces[i] != null) {
      adopting = chainTryAdoptNonce(second, i, storedNonces[i]);
    }
  }
  assert.equal(chainSolvedCount(second), storedNonces.length,
    'the stored prefix is adopted whole');
  assert.deepEqual(second.nonces.slice(0, storedNonces.length), storedNonces,
    'the adopted nonces are the stored ones — the chain continues, not restarts');
  const d2 = startChainSolver(second, { createWorker: null, onLink: () => {} });
  hashes.forEach((h, i) => { if (i >= storedNonces.length) d2.feed(i, h); });
  const proof = await chainWhenComplete(second, hashes.length, 10);
  d2.stop();
  assert.ok(verifyChainIndependent(SHA_A, 'run-1', CHAIN_BITS_TEST, proof),
    'the resumed chain verifies end to end');
});

await test('chain: a stored nonce under a raised difficulty is not adopted', async () => {
  const hashes = chainChunks(['only chunk']);
  const easy = createChainState(SHA_A, 'run-1', 4);
  chainAddChunk(easy, 0, hashes[0]);
  await solveChainOnMainThread(easy, () => false);
  assert.equal(chainSolvedCount(easy), 1);
  // The same nonce, re-adopted at a much higher difficulty,
  // verifies only if its digest happens to meet it; search for
  // an easy nonce that does not meet 20 bits (almost all).
  let nonce = easy.nonces[0];
  if (chainMeets(chainLinkDigest(SHA_A, 'run-1', 0, hashes[0], CHAIN_GENESIS, nonce), 20)) {
    // Astronomically unlikely fallback: solve fresh at 4 bits
    // until one fails 20 bits.
    for (let k = 0; k < 50; k++) {
      const s = createChainState(SHA_A, 'run-1', 4);
      chainAddChunk(s, 0, hashes[0]);
      await solveChainOnMainThread(s, () => false);
      if (!chainMeets(chainLinkDigest(SHA_A, 'run-1', 0, hashes[0], CHAIN_GENESIS, s.nonces[0]), 20)) {
        nonce = s.nonces[0]; break;
      }
    }
  }
  const hard = createChainState(SHA_A, 'run-1', 20);
  chainAddChunk(hard, 0, hashes[0]);
  assert.equal(chainTryAdoptNonce(hard, 0, nonce), false,
    'adoption re-checks the difficulty the chain now runs at');
});

await test('chain: the worker protocol — links arrive in order through a fake worker', async () => {
  // A fake worker that speaks chain-worker.js's protocol over
  // the real primitives: init stores the identity, chunk
  // messages queue, solved messages advance its chain, and it
  // posts each link as it solves it.
  const { chainSearchChunk } = await import('../js/pow.js');
  class FakeWorker {
    constructor() { this.next = 0; this.prev = CHAIN_GENESIS; this.queue = []; }
    postMessage(m) {
      if (m.type === 'init') { Object.assign(this, { a: m.audioSha256, r: m.runId, b: m.bits }); return; }
      if (m.type === 'solved') {
        if (m.index === this.next) { this.prev = m.digestHex; this.next++; this.pump(); }
        return;
      }
      if (m.type === 'chunk') { this.queue.push(m); this.queue.sort((x, y) => x.index - y.index); this.pump(); }
    }
    pump() {
      setTimeout(() => {
        while (this.queue.length && this.queue[0].index === this.next) {
          const c = this.queue.shift();
          const r = chainSearchChunk(this.a, this.r, c.index, c.chunkTextSha256, this.prev, this.b, 0, 1 << 22);
          this.prev = digestHex(chainLinkDigest(this.a, this.r, c.index, c.chunkTextSha256, this.prev, r.nonce));
          this.next++;
          this.onmessage({ data: { type: 'link', index: c.index, nonce: r.nonce, digestHex: this.prev } });
        }
      }, 0);
    }
    terminate() {}
  }
  const hashes = chainChunks(['worker chunk one', 'worker chunk two']);
  const state = createChainState(SHA_B, 'run-9', CHAIN_BITS_TEST);
  const driver = startChainSolver(state, {
    createWorker: () => new FakeWorker(), onLink: () => {},
  });
  hashes.forEach((h, i) => driver.feed(i, h));
  const proof = await chainWhenComplete(state, 2, 10);
  driver.stop();
  assert.ok(verifyChainIndependent(SHA_B, 'run-9', CHAIN_BITS_TEST, proof),
    'worker-solved links adopt through the checked path and verify');
});

await test('chain: send flow — chainWhenComplete resolves only when the last link lands', async () => {
  const hashes = chainChunks(['send chunk']);
  const state = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  let resolved = false;
  const waiting = chainWhenComplete(state, 1, 10).then((p) => { resolved = true; return p; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(resolved, false, 'an unsolved chain does not resolve the wait');
  const driver = startChainSolver(state, { createWorker: null, onLink: () => {} });
  driver.feed(0, hashes[0]);
  const proof = await waiting;
  driver.stop();
  assert.ok(resolved && proof && proof.count === 1);
});

await test('sketch: normalisation strips markers and punctuation, keeps counts', async () => {
  assert.deepEqual(normaliseWords('[00:00] Hello, World! [01:25] hello again.'),
    ['hello', 'world', 'hello', 'again']);
  const idHash = async (w) => w; // injectable hash: the word itself
  const sketch = await buildSketch('the cat sat on the mat', idHash);
  assert.equal(sketch.count, 6);
  assert.equal(sketch.words.the, 2);
  assert.equal(sketch.words.cat, 1);
});

await test('sketch: added words are gross — removals never offset additions', async () => {
  const idHash = async (w) => w;
  const base = 'one two three four five six seven eight nine ten';
  const sketch = await buildSketch(base, idHash);
  const countsOf = (t) => buildWordCounts(t, idHash);
  assert.equal(addedWords(await countsOf(base), sketch), 0,
    'the identical transcript adds nothing');
  assert.equal(addedWords(await countsOf(base + ' extra'), sketch), 1);
  assert.equal(addedWords(await countsOf('one two three'), sketch), 0,
    'a pure deletion adds nothing');
  assert.equal(addedWords(await countsOf('one two three brand new words here now today'), sketch), 6,
    'deletions do not offset the six added words');
  const seven = await countsOf(base + ' a b c d e f g');
  assert.equal(addedWords(seven, sketch), 7);
  assert.ok(addedWords(seven, sketch) < ADDED_WORDS_THRESHOLD,
    'seven added words is under the refusal threshold');
  const eight = await countsOf(base + ' a b c d e f g h');
  assert.ok(addedWords(eight, sketch) >= ADDED_WORDS_THRESHOLD,
    'eight added words reaches the refusal threshold');
  const rep = await countsOf(base.replace('ten', 'nine nine nine'));
  assert.equal(addedWords(rep, sketch), 3,
    'repeated words count with multiplicity (nine goes from one to four)');
});

await test('sketch (2.9.4): nearestSketch returns the sketch with the fewest added words', async () => {
  const idHash = (w) => w;
  const countsOf = async (t) => buildWordCounts(t, idHash);
  const far = await buildSketch('alpha bravo charlie delta echo foxtrot', idHash);
  const near = await buildSketch('one two three four five six seven eight nine ten', idHash);
  const m = nearestSketch(await countsOf('one two three four five six seven eight nine ten plus'), [far, near]);
  assert.equal(m.sketch, near, 'the nearer sketch wins, not merely the first under threshold');
  assert.equal(m.added, 1);
  assert.equal(nearestSketch(await countsOf('x'), []), null, 'no sketches reads as no match');
});

await test('jobs (2.9.4): entryForSentSketch finds the matched job entry', () => {
  const entries = [
    { pkg: 'hw v1', retrieval_code: 'code-a', job_id: 'job-a', created_at: '2026-11-20T10:00:00Z' },
    { pkg: 'hw v1', retrieval_code: 'code-b', job_id: 'job-b', created_at: '2026-11-21T10:00:00Z' },
    { pkg: 'other v1', retrieval_code: 'code-c', job_id: 'job-b', created_at: '2026-11-22T10:00:00Z' },
  ];
  assert.equal(entryForSentSketch(entries,
    { pkg: 'hw v1', retrieval_code: 'code-b', job_id: 'job-a' }), entries[1],
    'a retrieval-code match wins over a job_id match');
  assert.equal(entryForSentSketch(entries,
    { pkg: 'hw v1', retrieval_code: '', job_id: 'job-a' }), entries[0],
    'a duplicate-response sketch (job_id only) finds its job');
  assert.equal(entryForSentSketch(entries,
    { pkg: 'hw v1', retrieval_code: '', job_id: '' }), null,
    'a pre-2.9.4 sketch with no identity matches nothing');
  assert.equal(entryForSentSketch(entries,
    { pkg: 'hw v1', retrieval_code: 'gone', job_id: 'gone' }), null,
    'an entry no longer in the list matches nothing');
  assert.equal(entryForSentSketch(entries, null), null);
});

await test('wiring (2.9.4): refusal names and highlights the matched job', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const cache = readFileSync(new URL('../js/cache.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(main.includes('nearestSketch(counts, sketches)'),
    'the send path keeps the matched sketch');
  assert.ok(main.includes('entryForSentSketch(loadJobEntries(), match.sketch)'),
    'the refusal looks up the matched job entry');
  assert.ok(main.includes("highlightedJobKey = jobKey(entry.pkg, entry.retrieval_code)"),
    'the matched job is marked for highlighting');
  assert.ok(main.includes("' jobmatch'"), 'job rows render the highlight class');
  assert.ok(main.includes("const hl = highlightedJobKey || '';"),
    'the render fingerprint includes the highlight, so the poll rebuild skip cannot suppress it');
  assert.ok(main.includes("retrieval_code: res.duplicate ? '' : payload.retrieval_code"),
    'a duplicate response stores no retrieval code with the sketch');
  assert.ok(cache.includes("job_id: job_id || '', retrieval_code: retrieval_code || ''"),
    'the stored sketch carries the job identity');
  assert.ok(index.includes('tr.jobmatch td'), 'the highlight style is in the page');
});

await test('picker: appearances counted with the removal matching; selective removal removes only the chosen', () => {
  const chunks = [
    { start: 0, end: 25, raw: 'Lee one Lee two', corrected: 'Lee one Lee two' },
    { start: 25, end: 50, raw: 'Lee three Lee four Lee five', corrected: 'Lee three Lee four Lee five' },
    { start: 50, end: 75, raw: 'Lee six Lee seven', corrected: 'Lee six Lee seven' },
  ];
  const apps = entryAppearances(chunks, 'Lee');
  assert.equal(apps.length, 7);
  assert.ok(apps.length > PICKER_THRESHOLD, 'seven appearances trigger the picker');
  assert.equal(apps[0].ordinal, 0);
  assert.equal(apps[6].ordinal, 6);
  assert.ok(apps[3].phrase.includes('Lee'));
  // Remove ordinals 0 and 6 only: five remain, in place.
  const out = scrubChunksSelective(chunks, 'Lee', new Set([0, 6]));
  const joined = out.map((c) => c.text).join(' ');
  assert.equal((joined.match(/Lee/g) || []).length, 5);
  assert.ok(out[0].text.startsWith('one'), 'the first appearance is gone from chunk 1');
  assert.equal(out[2].text, 'Lee six seven',
    'in chunk 3 only the chosen appearance (the name before “seven”) is removed; the neighbouring words stay');
  // The raw side follows the same local positions.
  assert.equal((out.map((c) => c.raw).join(' ').match(/Lee/g) || []).length, 5);
  // No selection removes nothing; the ordinary scrub removes all.
  assert.equal(scrubTextSelective('Lee and Lee', 'Lee', new Set()).removed, 0);
  assert.equal(scrubChunks(chunks, ['Lee'])[0].text.includes('Lee'), false);
  // Separator variants count as appearances too.
  const variant = [{ start: 0, end: 25, raw: 'Ann Marie Lee spoke', corrected: 'Ann Marie Lee spoke' }];
  assert.equal(entryAppearances(variant, 'Ann-Marie Lee').length, 1);
});

// The composition main.js scrubbed() performs (2.8.1 regression
// coverage): entries over the picker threshold go through
// scrubChunksSelective first — default selection: the first
// appearance only — and the ordinary entries then go through
// scrubChunks over the selective pass's output.
function composeScrub(chunks, words, selections) {
  const selective = new Map();
  for (const w of words) {
    const apps = entryAppearances(chunks, w);
    if (apps.length > PICKER_THRESHOLD) selective.set(w, apps);
  }
  let stage = chunks;
  for (const [w] of selective) {
    stage = scrubChunksSelective(stage, w,
      (selections && selections.get(w)) || new Set([0]));
  }
  return scrubChunks(stage, words.filter((w) => !selective.has(w)));
}

const leeChunks = [
  { start: 0, raw: 'Lee one Lee two', corrected: 'Lee one Lee two' },
  { start: 25, raw: 'Lee three Lee four Lee five', corrected: 'Lee three Lee four Lee five' },
  { start: 50, raw: 'Lee six Lee seven Smith', corrected: 'Lee six Lee seven Smith' },
];

await test('composition (2.8.1): selective entry plus ordinary entry — both applied, text survives', () => {
  const out = composeScrub(leeChunks, ['Lee', 'Smith']);
  assert.ok(out.every((c) => c.text.length > 0),
    'no chunk renders blank: ' + JSON.stringify(out.map((c) => c.text)));
  const joined = out.map((c) => c.text).join(' ');
  assert.equal((joined.match(/Lee/g) || []).length, 6,
    'only the first of seven appearances of the selective entry is removed by default');
  assert.ok(!joined.includes('Smith'), 'the ordinary entry is removed in full');
  assert.equal(out[0].text, 'one Lee two');
});

await test('composition (2.8.1): selective entry alone — chosen appearances removed, text survives', () => {
  const out = composeScrub(leeChunks, ['Lee'], new Map([['Lee', new Set([0, 6])]]));
  assert.ok(out.every((c) => c.text.length > 0),
    'no chunk renders blank: ' + JSON.stringify(out.map((c) => c.text)));
  const joined = out.map((c) => c.text).join(' ');
  assert.equal((joined.match(/Lee/g) || []).length, 5,
    'the five unchosen appearances remain');
  assert.equal(out[2].text, 'Lee six seven Smith',
    'in chunk 3 only the chosen appearance is removed');
});

await test('composition (2.8.1): the canonical transcript of the composed result carries markers and text', () => {
  const canon = canonicalTranscript(composeScrub(leeChunks, ['Lee', 'Smith']));
  assert.equal(canon,
    '[00:00] one Lee two\n' +
    '[00:25] Lee three Lee four Lee five\n' +
    '[00:50] Lee six Lee seven');
});

await test('picker threshold (2.8.1): one appearance is removed in full; two appearances go through the picker', () => {
  assert.equal(PICKER_THRESHOLD, 1);
  const once = [{ start: 0, raw: 'Lee spoke once', corrected: 'Lee spoke once' }];
  assert.equal(entryAppearances(once, 'Lee').length, 1);
  const outOnce = composeScrub(once, ['Lee']);
  assert.ok(!outOnce[0].text.includes('Lee'),
    'a single appearance is removed in full — there is only the one');
  const twice = [{ start: 0, raw: 'Lee spoke and Lee left', corrected: 'Lee spoke and Lee left' }];
  assert.equal(entryAppearances(twice, 'Lee').length, 2);
  const outTwice = composeScrub(twice, ['Lee']);
  assert.equal(outTwice[0].text, 'spoke and Lee left',
    'with two appearances the picker applies and the default removes only the first');
});

await test('picker (2.9.1): the phrase locates the appearance exactly, for the highlight', () => {
  const chunks = [
    { start: 0, raw: 'Hi, my name is Alex Morgan and this is my explanation', corrected: 'Hi, my name is Alex Morgan and this is my explanation' },
    { start: 25, raw: 'Alex Morgan, signing off now', corrected: 'Alex Morgan, signing off now' },
  ];
  const apps = entryAppearances(chunks, 'Alex Morgan');
  assert.equal(apps.length, 2);
  for (const a of apps) {
    assert.equal(
      a.phrase.slice(a.phraseMatchStart,
        a.phraseMatchStart + a.phraseMatchLength),
      'Alex Morgan', 'the located span is the appearance itself');
  }
  // An appearance at the very start of a chunk: nothing is
  // trimmed into it, and the phrase still starts with it.
  assert.equal(apps[1].phraseMatchStart, 0);
  assert.ok(apps[1].phrase.startsWith('Alex Morgan'));
  // A separator variant: the entry "Ann-Marie Lee" matched
  // against "Ann, Marie Lee" — the located text is the text as
  // it stands in the transcript.
  const variant = [{ start: 0, raw: 'Ann, Marie Lee spoke', corrected: 'Ann, Marie Lee spoke' }];
  const va = entryAppearances(variant, 'Ann-Marie Lee');
  assert.equal(va.length, 1);
  assert.equal(
    va[0].phrase.slice(va[0].phraseMatchStart,
      va[0].phraseMatchStart + va[0].phraseMatchLength),
    'Ann, Marie Lee');
});

await test('highlight (2.9.1): segments mark exactly what the composed scrub removes', () => {
  const chunks = [
    { start: 0, raw: 'Hi, my name is Alex Morgan and this is my explanation of the ejector.', corrected: 'Hi, my name is Alex Morgan and this is my explanation of the ejector.' },
    { start: 25, raw: 'The steam expands in the nozzle. Alex Morgan, signing off.', corrected: 'The steam expands in the nozzle. Alex Morgan, signing off.' },
  ];
  const before = JSON.stringify(chunks);
  const per = removalSegments(chunks,
    new Map([['Alex Morgan', new Set([0])]]), ['ejector']);
  assert.equal(JSON.stringify(chunks), before, 'the chunks are not mutated');
  // The segments concatenate to the corrected text, chunk by
  // chunk: the highlight is a layer over the text, not a change
  // to it.
  assert.equal(
    per.map((c) => c.segments.map((s) => s.text).join('')).join('\n'),
    chunks.map((c) => c.corrected).join('\n'));
  // The removed segments are exactly the substrings the scrub
  // removes for this state: the chosen first appearance of the
  // selective entry, and the ordinary entry in full — the second
  // appearance of the name is not among them.
  const removed = per.flatMap((c) =>
    c.segments.filter((s) => s.removed).map((s) => s.text));
  assert.deepEqual(removed, ['Alex Morgan', 'ejector']);
  const kept = per.map((c) =>
    c.segments.filter((s) => !s.removed).map((s) => s.text).join(''));
  assert.equal(kept[0],
    'Hi, my name is  and this is my explanation of the .');
  assert.equal(kept[1],
    'The steam expands in the nozzle. Alex Morgan, signing off.');
  // And the scrubbed output for the same state — the canonical
  // transcript that is sent — is the hand-computed text,
  // unchanged by the highlight's existence.
  const canon = canonicalTranscript(composeScrub(chunks,
    ['Alex Morgan', 'ejector'], new Map([['Alex Morgan', new Set([0])]])));
  assert.equal(canon,
    '[00:00] Hi, my name is and this is my explanation of the.\n' +
    '[00:25] The steam expands in the nozzle. Alex Morgan, signing off.');
});

await test('highlight (2.9.1): an empty removal state highlights nothing', () => {
  const chunks = [{ start: 0, raw: 'Alex Morgan spoke.', corrected: 'Alex Morgan spoke.' }];
  const per = removalSegments(chunks, new Map(), []);
  assert.equal(per.length, 1);
  assert.ok(per[0].segments.length > 0);
  assert.ok(per[0].segments.every((s) => !s.removed));
  assert.equal(per[0].segments.map((s) => s.text).join(''), 'Alex Morgan spoke.');
});

await test('highlight (2.9.1): a fully removed entry highlights every appearance; a selective entry only the chosen', () => {
  const chunks = [{ start: 0, raw: 'Lee met Lee at noon. Lee left.', corrected: 'Lee met Lee at noon. Lee left.' }];
  const all = removalSegments(chunks, new Map(), ['Lee']);
  assert.deepEqual(
    all[0].segments.filter((s) => s.removed).map((s) => s.text),
    ['Lee', 'Lee', 'Lee']);
  const chosen = removalSegments(chunks,
    new Map([['Lee', new Set([0, 2])]]), []);
  assert.deepEqual(
    chosen[0].segments.filter((s) => s.removed).map((s) => s.text),
    ['Lee', 'Lee'], 'the first and third appearances, not the second');
  assert.equal(
    chosen[0].segments.filter((s) => !s.removed).map((s) => s.text).join(''),
    ' met Lee at noon.  left.');
});

await test('wiring (2.9.1): the highlight is rendered by the picker and the transcript view; the scrubbed send path is untouched', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('.rmhl'), 'the highlight style is in the page');
  assert.ok(main.includes("hl.className = 'rmhl'"),
    'the picker wraps the appearance in the highlight span');
  assert.ok(main.includes('app.phraseMatchStart'),
    'the picker locates the appearance through the phrase match fields');
  assert.ok(main.includes('removalSegments(chunks, selections, ordinary)'),
    'the transcript view is built from the removal segments');
  assert.ok(main.includes("s.className = 'rmhl'"),
    'the transcript view wraps removed segments in the highlight span');
  assert.ok(main.includes('function scrubbed()'),
    'the scrubbed derivation the send uses stands as before');
  assert.ok(!index.includes('with removals applied'),
    'the transcript heading no longer claims the removals are applied in the view');
});

await test('wiring (2.9.1): a waiting row carries the link field; the grade-first placeholder is gone', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(!main.includes('The YouTube link goes here once the grade is back.'),
    'the waiting-state placeholder text is removed');
  const rowFn = main.slice(main.indexOf('function renderJobRow'),
    main.indexOf('// Rendering is serialised'));
  assert.ok(rowFn.includes('earlyLinkBits(entry)'),
    'a waiting row paints its link cell from the early-entry state');
  assert.ok(main.includes('function earlyLinkBits(entry)') &&
    main.includes('function paintEarlyCell(key, entry)'),
    'the early-entry cell state and its in-place repaint exist');
  assert.ok(rowFn.includes(
    "persistRowLink(entry, id ? canonicalWatchUrl(id) : '', '', '')"),
    'a readable link typed while waiting is kept with the entry at once; anything else keeps nothing');
  assert.ok(main.includes('const videoId = parseYouTubeVideoId(rowLinkDraft(entry));'),
    'the Generate ZIP flow still starts from the row’s standing link — the draft, else the kept entry link');
  assert.ok(!main.includes('when the grade is back, add the YouTube link'),
    'the send line no longer tells the student to wait for the grade before adding the link');
});

await test('payload: run identifier and chain ride only when present (2.9.0)', () => {
  const plain = buildJobPayload(jobState);
  assert.ok(!('run_id' in plain) && !('pow_chain' in plain));
  assert.ok(!('pow_bucket' in plain) && !('pow_nonce' in plain),
    'the legacy token fields are never sent by this page');
  const proof = {
    count: 2, chunk_hashes: [SHA_A, SHA_B], nonces: ['11', '222'],
  };
  const full = buildJobPayload({ ...jobState, runId: 'abc123', powChain: proof });
  assert.equal(full.run_id, 'abc123');
  assert.deepEqual(full.pow_chain, proof);
  assert.equal(validateJobPayload(full).ok, true);
  const ragged = buildJobPayload({
    ...jobState, powChain: { count: 2, chunk_hashes: 'nope', nonces: [] },
  });
  assert.ok(!('pow_chain' in ragged), 'a malformed chain is not attached');
});

await test('package: injection flags line written when supplied, omitted otherwise', () => {
  const bundle = {
    v: 2, job_id: 'j1', audio_sha256: SHA_A, transcript_sha256: SHA_B,
    pkg: 'hw3 v2', pkg_content_sha256: SHA_C, completeness: 5, accuracy: 5,
    critique: 'Fine.', critique_sha256: SHA_C, youtube_video_sha256: 'none',
    t: '2026-11-28T10:00:00.000Z', receipt: 'r1',
  };
  const input = {
    youtubeLink: 'https://www.youtube.com/watch?v=abc123XYZ_-',
    audioFileName: 'submission-audio.wav', durationS: 30,
    chunks: [{ start: 0, text: 'hello world' }], bundle,
  };
  const withFlags = assemblePackage({
    ...input, injectionFlags: [{ pattern: 'award_marks', at_s: 12 }],
  });
  const parsed = parsePackageVerification(withFlags);
  assert.deepEqual(JSON.parse(parsed.verification['Injection flags']),
    [{ pattern: 'award_marks', at_s: 12 }]);
  const without = assemblePackage(input);
  assert.ok(!without.includes('Injection flags'),
    'no line is written for a job graded before Worker 2.9.0');
});

await test('cachekey: run identifiers mint per reset; sketches prune on expiry', () => {
  const fixed = (n) => new Uint8Array(n).fill(0xab);
  assert.equal(mintRunId(fixed), 'ab'.repeat(16));
  assert.match(mintRunId(), /^[0-9a-f]{32}$/);
  const stale = {
    audio_sha256: SHA_A, model: 'old-model', glossary: 'old-glossary',
    chunks: [{ start_s: 0 }], windows_done: 3, complete: true,
    sent_sketches: [{ pkg: 'p v1', count: 3, words: {}, expires_at: '' }],
    transcription_run_id: 'old-run',
  };
  const reset = resetStaleRecord({ ...stale, pow_chain: { bits: 16, nonces: ['7'] } }, {
    model: VERSIONS.model, glossary: VERSIONS.glossary,
    wavBlob: null, duration_s: 10, source_name: 'x.wav',
  });
  assert.ok(reset.transcription_run_id && reset.transcription_run_id !== 'old-run',
    'a reset record starts a new transcription run');
  assert.equal(reset.sent_sketches.length, 1, 'sketches survive a reset');
  assert.equal(reset.pow_chain, null,
    'the chain restarts with the new run — the stored partial chain is dropped');
  const now = Date.parse('2026-11-28T00:00:00.000Z');
  const live = liveSketches([
    { pkg: 'p', expires_at: '2026-11-20T00:00:00.000Z' },
    { pkg: 'p', expires_at: '2026-12-20T00:00:00.000Z' },
    { pkg: 'p', expires_at: '' },
  ], now);
  assert.equal(live.length, 2, 'the expired sketch is pruned; the unparseable one is kept');
});

await test('wiring (2.9.0): sketch check, the chain, picker, ZIP source', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(main.includes('cacheSentSketches(audioSha, cfg.pkg, cfg.worker)'),
    'the send path compares against the stored sketches for this Worker');
  assert.ok(main.includes('cacheAddSentSketch(audioSha,'),
    'the as-sent sketch is stored after a send');
  // The chain (2.9.0): chunks feed it as they land, the send
  // waits for its completion, and the single-shot background
  // preparation is gone.
  assert.ok(main.includes('feedChainChunk(chunks.length - 1, item)'),
    'each chunk feeds the chain as it lands');
  assert.ok(main.includes('chainWhenComplete(chainState, chunks.length)'),
    'the send waits for the chain to finish');
  assert.ok(main.includes('cachePutChainLink(sha, index, nonce, state.bits)'),
    'solved links are stored in the recording record');
  assert.ok(main.includes('startChain(record.pow_chain || null)'),
    'an adopted recording resumes its stored chain');
  assert.ok(!main.includes('kickPow') && !main.includes('awaitPowToken'),
    'the review-period single-shot solving is removed');
  assert.ok(main.includes('chain_difficulty_bits'),
    'the per-chunk difficulty is read from the Worker root response');
  assert.ok(main.includes('removal_selections: currentRemovalSelections()'),
    'the job entry stores the removal selections');
  assert.ok(main.includes('injection_flags'), 'status flags are kept for the package');
  assert.ok(main.includes('cacheExtendSketchExpiry('),
    'a graded job extends its sketches to the graded horizon');
  assert.ok(!main.includes('record.chunks.map(fromCachedChunk), scrubWords()'),
    'the ZIP transcript is never a re-scrub of cached chunks');
  assert.ok(index.includes('id="scrubPicker"'), 'the picker has its container in step 2');
  const cache = readFileSync(new URL('../js/cache.js', import.meta.url), 'utf8');
  assert.ok(cache.includes('transcription_run_id: mintRunId()'),
    'a new cache record mints its run identifier');
  assert.ok(cache.includes('pow_chain: null'),
    'a new cache record starts with no chain');
  assert.ok(cache.includes('cachePutChainLink'),
    'chain links are stored per chunk');
});

/* ---------------- 2.8.2: removal-list persistence, no-link note ---------------- */

// A Map-backed Storage stand-in and one whose every method throws.
function fakePersistStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}
const throwingStorage = {
  getItem() { throw new Error('refused'); },
  setItem() { throw new Error('refused'); },
  removeItem() { throw new Error('refused'); },
};

await test('persist (2.8.2): the removal list saves on edit and restores on load', () => {
  const s = fakePersistStorage();
  assert.equal(loadScrubList(s), '', 'nothing saved yet reads as an empty list');
  saveScrubList(s, 'Alex Morgan\nejector');
  assert.equal(s._map.get(SCRUB_LIST_KEY), 'Alex Morgan\nejector');
  assert.equal(loadScrubList(s), 'Alex Morgan\nejector',
    'the saved text comes back exactly, ready to fill the field');
  saveScrubList(s, '');
  assert.equal(loadScrubList(s), '', 'emptying the field clears the saved list');
  assert.ok(!s._map.has(SCRUB_LIST_KEY), 'the key is removed, not left empty');
});

await test('persist (2.8.2): a missing or throwing storage is tolerated silently', () => {
  assert.equal(loadScrubList(null), '');
  assert.equal(loadScrubList(throwingStorage), '');
  saveScrubList(null, 'x');
  saveScrubList(throwingStorage, 'x');
  saveScrubList(undefined, 'x'); // resolves to this process's storage, if any
  assert.deepEqual([...loadPickerSelections(null, SHA_A).entries()], []);
  assert.deepEqual([...loadPickerSelections(throwingStorage, SHA_A).entries()], []);
  savePickerSelections(null, SHA_A, new Map([['Lee', new Set([0])]]));
  savePickerSelections(throwingStorage, SHA_A, new Map([['Lee', new Set([0])]]));
  dropPickerSelections(null, SHA_A);
  dropPickerSelections(throwingStorage, SHA_A);
});

await test('persist (2.8.2): picker selections persist per recording, as ordinals only', () => {
  const s = fakePersistStorage();
  savePickerSelections(s, SHA_A, new Map([
    ['Lee', new Set([0, 3])],
    ['steam', new Set([1])],
  ]));
  savePickerSelections(s, SHA_B, new Map([['Lee', new Set([2])]]));
  const a = loadPickerSelections(s, SHA_A);
  assert.deepEqual([...a.get('Lee')].sort(), [0, 3]);
  assert.deepEqual([...a.get('steam')], [1]);
  const b = loadPickerSelections(s, SHA_B);
  assert.deepEqual([...b.get('Lee')], [2], 'recordings keep separate selections');
  assert.ok(!b.has('steam'));
  // The stored form holds positions only: ordinal arrays keyed by
  // recording and entry — no phrases, no transcript text.
  const stored = JSON.parse(s._map.get(PICKER_SELECTIONS_KEY));
  assert.deepEqual(stored[SHA_A], { Lee: [0, 3], steam: [1] });
  // Re-saving one recording replaces its entry and leaves the other.
  savePickerSelections(s, SHA_A, new Map([['Lee', new Set([4])]]));
  assert.deepEqual([...loadPickerSelections(s, SHA_A).get('Lee')], [4]);
  assert.deepEqual([...loadPickerSelections(s, SHA_B).get('Lee')], [2]);
  // Dropping a deleted recording's selections leaves the rest.
  dropPickerSelections(s, SHA_A);
  assert.deepEqual([...loadPickerSelections(s, SHA_A).entries()], []);
  assert.deepEqual([...loadPickerSelections(s, SHA_B).get('Lee')], [2]);
});

await test('persist (2.8.2): a corrupted stored value reads as no selections', () => {
  const s = fakePersistStorage();
  s._map.set(PICKER_SELECTIONS_KEY, '{not json');
  assert.deepEqual([...loadPickerSelections(s, SHA_A).entries()], []);
  s._map.set(PICKER_SELECTIONS_KEY, JSON.stringify({ [SHA_A]: { Lee: ['x', -1, 2.5] } }));
  assert.deepEqual([...loadPickerSelections(s, SHA_A).entries()], [],
    'non-ordinal entries are discarded');
  s._map.set(PICKER_SELECTIONS_KEY, JSON.stringify({ [SHA_A]: { Lee: [2, 2, 0] } }));
  assert.deepEqual([...loadPickerSelections(s, SHA_A).get('Lee')], [0, 2],
    'ordinals are deduplicated and sorted');
});

await test('payload (2.8.2): the job-creation payload carries no removal-list text', () => {
  const laden = buildJobPayload({
    ...jobState,
    scrubList: 'Alex Morgan\nejector',
    removalListText: 'Alex Morgan',
    pickerSelections: { 'Alex Morgan': [0] },
  });
  assert.ok(!JSON.stringify(laden).includes('Alex Morgan'),
    'no field of the payload carries the list or an entry');
  assert.ok(!('scrub_list' in laden) && !('removal_list' in laden) &&
    !('picker_selections' in laden));
  assert.equal(validateJobPayload(laden).ok, true);
});

await test('wiring (2.8.2): list restore and save, picker persistence, the no-link note', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // The saved list is restored into the field before the first
  // derived refresh, so every view reflects it as if typed.
  const restoreAt = main.indexOf('const savedList = loadScrubList();');
  assert.ok(restoreAt > 0, 'the saved list is restored on load');
  assert.ok(main.indexOf('refreshDerived();', restoreAt) > restoreAt,
    'the restore precedes the first derived refresh');
  assert.ok(main.includes("if (savedList) $('scrubField').value = savedList;"),
    'the restored text fills the field');
  assert.ok(main.includes("saveScrubList(undefined, $('scrubField').value)"),
    'the field saves as the student edits it');
  // Picker selections: adopted when a recording is adopted, saved
  // on every picker change, dropped when the recording is deleted.
  assert.ok(main.includes('adoptPickerSelections();'),
    'adopting a recording adopts its saved selections');
  assert.ok(main.includes('storePickerSelections();'),
    'a picker change is saved');
  assert.ok(main.includes('dropPickerSelections(undefined, entry.audio_sha256)'),
    'deleting a recording drops its saved selections');
  // The no-link note: its element sits in the Send row, and the
  // gating function shows it only in the missing-link state.
  assert.ok(index.includes('id="noLinkNote"'), 'the note has its place beside Send');
  const noteAt = main.indexOf('const NO_LINK_NOTE =');
  assert.ok(noteAt > 0, 'the note text is defined');
  const noteText = main.slice(noteAt, main.indexOf(';', noteAt));
  assert.ok(noteText.includes('This page was opened without a homework link, so there is nowhere to send.'),
    'the note says, plainly, why there is nowhere to send');
  assert.ok(noteText.includes('Open the link in your assignment'),
    'the note says what to do instead');
  assert.ok(!/package|parameter|URL/i.test(noteText.replace('NO_LINK_NOTE', '')),
    'the note carries no technical terms');
  assert.ok(main.includes("const show = !linked && (transcriptionComplete || chunks.length > 0 || !!audioSha);"),
    'the note shows only when a recording or transcript is present but the link named no homework');
});

/* ---------------- 2.9.5: stale-artefact review fixes ---------------- */

await test('cache chunks (2.9.5): chunk writes are keyed by index — a second run replaces, never appends', () => {
  const items = [
    { start: 0, end: 25, raw: 'raw one', corrected: 'chunk one' },
    { start: 25, end: 50, raw: 'raw two', corrected: 'chunk two' },
    { start: 50, end: 75, raw: 'raw three', corrected: 'chunk three' },
  ];
  // First run: every chunk written once, in order — the
  // completed record.
  let record = [];
  items.forEach((item, i) => { record = setCachedChunk(record, i, item); });
  const completed = record.map((c) => ({ ...c }));
  assert.equal(record.length, 3);
  assert.deepEqual(record[1], toCachedChunk(items[1]));
  // Second run over the same recording (the pre-2.9.5 defect:
  // the handler resumed from a load-time snapshot and every
  // chunk was appended again): each write lands on its own
  // index, so the record afterwards is exactly the completed
  // set — same length, same chunks.
  items.forEach((item, i) => { record = setCachedChunk(record, i, item); });
  assert.equal(record.length, 3, 'no chunk is duplicated by the second run');
  assert.deepEqual(record, completed);
  // A resumed run continues after the stored prefix, and
  // re-writing the last stored chunk still replaces it.
  let resumed = setCachedChunk(completed.slice(0, 1), 1, items[1]);
  resumed = setCachedChunk(resumed, 1, items[1]);
  assert.equal(resumed.length, 2);
  assert.deepEqual(resumed[1], toCachedChunk(items[1]));
});

await test('sketches (2.9.5): the near-duplicate check sees only sketches recorded for the current Worker', () => {
  const W1 = 'https://worker-one.example';
  const W2 = 'https://worker-two.example';
  const future = '2999-01-01T00:00:00.000Z';
  const stored = [
    { pkg: 'hw3 v2', worker: W1, expires_at: future, job_id: 'j1' },
    { pkg: 'hw3 v2', worker: W2, expires_at: future, job_id: 'j2' },
    { pkg: 'hw3 v2', expires_at: future, job_id: 'j3' }, // pre-2.9.5: no Worker
    { pkg: 'hw4 v1', worker: W1, expires_at: future, job_id: 'j4' },
    { pkg: 'hw3 v2', worker: W1, expires_at: '2000-01-01T00:00:00.000Z', job_id: 'j5' },
  ];
  const forW1 = sketchesForWorker(stored, 'hw3 v2', W1);
  assert.deepEqual(forW1.map((s) => s.job_id), ['j1'],
    'only the live sketch for this package AND this Worker matches');
  assert.deepEqual(sketchesForWorker(stored, 'hw3 v2', W2).map((s) => s.job_id), ['j2'],
    'the other Worker sees its own sketch, not the first Worker’s');
  assert.deepEqual(sketchesForWorker(stored, 'hw3 v2', ''), [],
    'with no Worker address in hand, nothing matches');
  assert.deepEqual(sketchesForWorker(stored, 'hw3 v2', null), []);
  assert.ok(!forW1.some((s) => s.job_id === 'j3'),
    'a sketch stored before 2.9.5 (no Worker field) never matches');
});

await test('sketches (2.9.5): the graded-horizon extension touches only the graded job’s own sketch', () => {
  const sketches = [
    { pkg: 'hw3 v2', job_id: 'job-a', expires_at: '2026-12-05T00:00:00.000Z' },
    { pkg: 'hw3 v2', job_id: 'job-b', expires_at: '2026-12-05T00:00:00.000Z' },
    { pkg: 'hw3 v2', job_id: '', expires_at: '2026-12-05T00:00:00.000Z' },
    { pkg: 'hw3 v2', expires_at: '2026-12-05T00:00:00.000Z' }, // pre-2.9.4: no job_id
  ];
  const graded = '2027-05-27T00:00:00.000Z'; // the 180-day horizon
  const { sketches: out, changed } = extendSketchExpiryForJob(sketches, 'job-a', graded);
  assert.equal(changed, true);
  assert.equal(out[0].expires_at, graded, 'the graded job’s sketch is extended');
  assert.equal(out[1].expires_at, '2026-12-05T00:00:00.000Z',
    'another send of the same recording and package keeps its own horizon');
  assert.equal(out[2].expires_at, '2026-12-05T00:00:00.000Z',
    'a sketch with an empty job_id is not extended');
  assert.equal(out[3].expires_at, '2026-12-05T00:00:00.000Z',
    'a sketch with no job_id is not extended');
  assert.equal(sketches[0].expires_at, '2026-12-05T00:00:00.000Z',
    'the stored array is not mutated');
  const again = extendSketchExpiryForJob(out, 'job-a', '2026-12-20T00:00:00.000Z');
  assert.equal(again.changed, false, 'an earlier horizon never shortens a sketch');
  assert.equal(extendSketchExpiryForJob(sketches, '', graded).changed, false,
    'no job identity, no extension');
});

await test('collapse (2.9.5): the same jobId under another Worker or package is a different job', () => {
  const W1 = 'https://worker-one.example';
  const W2 = 'https://worker-two.example';
  const items = [
    { entry: collapseEntry('codeaaa1', { worker: W1 }), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2', { worker: W2 }), jobId: 'job-1' },
    { entry: collapseEntry('codeccc3', { worker: W1, pkg: 'hw4 v1' }), jobId: 'job-1' },
    { entry: collapseEntry('codeddd4', { worker: W1 }), jobId: 'job-1' },
  ];
  const kept = collapseSameJobEntries(items);
  assert.equal(kept.length, 3,
    'only the two entries sharing Worker, package and job collapse');
  assert.deepEqual(kept.map((k) => k.entry.retrieval_code),
    ['codeaaa1', 'codebbb2', 'codeccc3']);
});

await test('collapse (2.9.5): the survivor keeps one coherent YouTube set — the loser’s fields never blend in', () => {
  const L1 = 'https://www.youtube.com/watch?v=aaa111AAA_-';
  const L2 = 'https://www.youtube.com/watch?v=bbb222BBB_-';
  // The survivor (finalised, earliest of the linked entries)
  // carries link L1 with no title or check time of its own; the
  // dropped entry carries a different link with its title and
  // check time. Before 2.9.5 the survivor’s row paired L1 with
  // the loser’s title and check time.
  const items = [
    { entry: collapseEntry('codeaaa1', {
        youtube_link: L1, youtube_title: '', youtube_checked_at: '',
        created_at: '2026-11-10T01:00:00.000Z' }), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2', { finalised: false,
        youtube_link: L2, youtube_title: 'Loser title',
        youtube_checked_at: '2026-11-10T09:00:00.000Z',
        created_at: '2026-11-10T02:00:00.000Z' }), jobId: 'job-1' },
  ];
  const kept = collapseSameJobEntries(items);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].entry.youtube_link, L1, 'the survivor’s link stands');
  assert.equal(kept[0].entry.youtube_title, '',
    'the loser’s title is not blended onto the survivor’s link');
  assert.equal(kept[0].entry.youtube_checked_at, '',
    'the loser’s check time is not blended onto the survivor’s link');
  // And when the survivor is the entry with the full set, the
  // set stands whole and the other link is the one discarded.
  const items2 = [
    { entry: collapseEntry('codeaaa1', { finalised: false,
        youtube_link: L1, youtube_title: '', youtube_checked_at: '',
        created_at: '2026-11-10T02:00:00.000Z' }), jobId: 'job-1' },
    { entry: collapseEntry('codebbb2', {
        youtube_link: L2, youtube_title: 'Full title',
        youtube_checked_at: '2026-11-10T09:00:00.000Z',
        created_at: '2026-11-10T01:00:00.000Z' }), jobId: 'job-1' },
  ];
  const kept2 = collapseSameJobEntries(items2);
  assert.equal(kept2.length, 1);
  assert.equal(kept2[0].entry.youtube_link, L2);
  assert.equal(kept2[0].entry.youtube_title, 'Full title');
  assert.equal(kept2[0].entry.youtube_checked_at, '2026-11-10T09:00:00.000Z');
});

await test('zip name (2.9.5): the job segment distinguishes jobs sharing grade and minute; the rest is unchanged', () => {
  const base = {
    course: 'CHE 4061', asg: 'HW5', completeness: 4, accuracy: 3,
    youtubeCheckedAt: new Date(2026, 10, 10, 19, 5),
  };
  const a = submissionZipName({ ...base, jobId: '5165a226-aaaa-bbbb-cccc-dddddddddddd' });
  const b = submissionZipName({ ...base, jobId: 'f0360c37-aaaa-bbbb-cccc-dddddddddddd' });
  assert.notEqual(a, b, 'two jobs, same grade, same minute: different names');
  assert.equal(a, 'C4061H5-G7-Y1905-261110-J5165a226.zip');
  assert.equal(b, 'C4061H5-G7-Y1905-261110-Jf0360c37.zip');
  // Without a job identity the name is byte-identical to the
  // pre-2.9.5 form.
  assert.equal(submissionZipName(base), 'C4061H5-G7-Y1905-261110.zip');
  assert.equal(submissionZipName({ jobId: '5165a226-rest' }), 'J5165a226.zip',
    'the job segment alone still names the file');
});

await test('row opening (2.9.5): a name added to the removal list after the check leaves the displayed opening', () => {
  // The row stores the opening raw and scrubs at render with
  // the list as it stands then: the same stored opening,
  // rendered before and after the name is added, differs by
  // exactly that name.
  const storedOpening = 'Lee Park opens the talk about steam ejectors';
  assert.equal(scrubMetadata(storedOpening, parseScrubWords('')),
    'Lee Park opens the talk about steam ejectors');
  assert.equal(scrubMetadata(storedOpening, parseScrubWords('Lee Park')),
    'opens the talk about steam ejectors');
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(main.includes('scrubMetadata(checked.opening, scrubWords())'),
    'the row cell scrubs the stored opening at render');
  assert.ok(!main.includes("opening: opening ? scrubMetadata(opening, scrubWords()) : ''"),
    'the check no longer stores a scrubbed-once opening');
  assert.ok(main.includes('for (const key of rowCheckedInfo.keys()) paintRowCell(key);'),
    'editing the removal list repaints the checked rows in place');
});

await test('chain binding (2.9.5): the binding link binds the package and the as-sent transcript; the stored chain is untouched', async () => {
  const hashes = chainChunks(['first chunk text', 'second chunk text', 'third chunk text']);
  const state = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  const driver = startChainSolver(state, { createWorker: null, onLink: () => {} });
  hashes.forEach((h, i) => driver.feed(i, h));
  const proof = await chainWhenComplete(state, hashes.length, 10);
  driver.stop();
  const transcriptSha = nodeSha256('[00:00] first chunk text, scrubbed');
  const pkg = 'hw3 v2';
  const nonce = await solveChainBinding(state, transcriptSha, pkg);
  assert.ok(nonce != null, 'the binding link solves over a completed chain');
  // Reference verification, recomputed from the seed layout
  // alone (node crypto, not the module under test): the seed is
  // the chain-link construction at index = chunk count, with
  // the transcript hash in the chunk-hash place, the final
  // chunk digest as prev, and the package label appended.
  const finalDigest = chainFinalDigest(state);
  const refDigest = (tSha, p) => createHash('sha256')
    .update('chain:' + SHA_A + ':run-1:3:' + tSha + ':' + finalDigest + ':' + p + ':' + nonce, 'utf8')
    .digest();
  assert.ok(leadingZeroBits(refDigest(transcriptSha, pkg)) >= CHAIN_BITS_TEST,
    'the bound digest meets the chain difficulty under the reference recomputation');
  assert.equal(digestHex(refDigest(transcriptSha, pkg)),
    digestHex(chainBindingDigest(SHA_A, 'run-1', 3, transcriptSha, finalDigest, pkg, nonce)),
    'the module digest and the reference digest agree');
  assert.equal(chainBindingSeed(SHA_A, 'run-1', 3, transcriptSha, finalDigest, pkg),
    'chain:' + SHA_A + ':run-1:3:' + transcriptSha + ':' + finalDigest + ':' + pkg);
  // Changing either bound input changes the digest the nonce
  // produces, so the same nonce does not verify for another
  // package or another transcript.
  assert.notEqual(digestHex(refDigest(transcriptSha, 'hw4 v1')),
    digestHex(refDigest(transcriptSha, pkg)), 'another package, another digest');
  assert.notEqual(digestHex(refDigest(nodeSha256('a different transcript'), pkg)),
    digestHex(refDigest(transcriptSha, pkg)), 'another transcript, another digest');
  // The presented proof gains exactly one nonce; the stored
  // chunk chain itself is untouched.
  const presented = { ...proof, nonces: [...proof.nonces, nonce] };
  assert.equal(presented.count, 3);
  assert.equal(presented.nonces.length, presented.count + 1);
  assert.deepEqual(chainProof(state), proof, 'the chain state still holds only the chunk links');
  assert.equal(state.nonces.length, 3, 'the binding nonce is never adopted into the chain');
  // No completed chain, no binding.
  const empty = createChainState(SHA_A, 'run-1', CHAIN_BITS_TEST);
  assert.equal(await solveChainBinding(empty, transcriptSha, pkg), null);
});

await test('wiring (2.9.5): record-state resume, Worker-scoped sketches, per-job extension, binding at send, job-named ZIP', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const cache = readFileSync(new URL('../js/cache.js', import.meta.url), 'utf8');
  // Fix 1: the run handler resumes from the record, and chunk
  // writes carry their index.
  const runAt = main.indexOf("$('runBtn').addEventListener('click'");
  const runSlice = main.slice(runAt, runAt + 4000);
  assert.ok(runSlice.includes('const record = await cacheGet(audioSha, VERSIONS.model, VERSIONS.glossary)'),
    'the run handler re-reads the record before resuming');
  assert.ok(runSlice.includes('record.complete'), 'a complete record leaves no window to run');
  assert.ok(main.includes('cachePutChunk(audioSha, chunks.length - 1, item)'),
    'each chunk is stored under its own index');
  assert.ok(cache.includes('record.chunks = setCachedChunk(record.chunks, index, item)'),
    'the store writes chunks by index');
  // Fix 2: sketches record and match on the Worker.
  assert.ok(main.includes('worker: cfg.worker || \'\''),
    'the sent sketch records the Worker the send went to');
  assert.ok(cache.includes('worker: worker || \'\''),
    'the store keeps the Worker address with the sketch');
  // Fix 4: the graded extension is addressed by job.
  assert.ok(main.includes("entry.job_id || res.data.result.job_id || ''"),
    'the extension names the graded job');
  assert.ok(cache.includes('extendSketchExpiryForJob(record.sent_sketches, jobId, expiresAt)'),
    'the store extends only that job’s sketch');
  // Fix 7 (page half): the binding link is solved at send and
  // appended to the presented nonces.
  assert.ok(main.includes('solveChainBinding(chainState, transcriptSha, cfg.pkg)'),
    'the send solves the binding link over the as-sent transcript hash and package');
  assert.ok(main.includes('nonces: [...powChain.nonces, bindingNonce]'),
    'the binding nonce rides as one extra presented nonce');
  assert.ok(!main.includes('cachePutChainLink(sha, index, bindingNonce'),
    'the binding nonce is never written into the stored chain');
  // Fix 6: the ZIP name is built with the job identity.
  assert.ok(main.includes('jobId: entry.job_id || liveBundle.job_id || \'\''),
    'the ZIP name takes the job id from the entry or the bundle');
});

/* ---------------- 2.9.7: scored context rules and the document pass ----------------
   The 2.9.6 block below was replaced at 2.9.7: the tables were
   regenerated from the skill bundle (281 certain, 98 slash), every
   slash pair gained its scored context rule, and the expectations
   are the reference implementation's (the skill's correct.py +
   context_choice.py run on the same sentences). One 2.9.6
   expectation changed on the merits: the old cue-window engine
   abstained on "The catalyst centering reduces its activity" and
   showed the slash form; the scored engine chooses sintering
   (phrase "catalyst sintering" 5 + adjacent "catalyst" 3 + topic
   "catalyst" 1 = 9, ordinary at -4), as the reference does. */

await test('corrections (2.9.7): pair and rule counts — 377 total, 281 certain, 96 slash, 98 rules', () => {
  assert.equal(PAIRS.length, 377);
  assert.equal(PAIRS.filter((p) => p.cls === 'certain').length, 281);
  assert.equal(PAIRS.filter((p) => p.cls === 'slash').length, 96);
  assert.equal(Object.keys(RULES).length, 98);
  for (const p of PAIRS.filter((x) => x.cls === 'slash')) {
    assert.ok(RULES[p.heard], 'every slash pair carries its rule: ' + p.heard);
  }
});

await test('corrections (2.9.7): no exact no-op pair and no pronunciation gloss as a heard form', () => {
  assert.ok(!PAIRS.some((p) => p.cls === 'certain' && p.heard === p.term));
  assert.ok(!PAIRS.some((p) => /as in|\[|…/.test(p.heard) || /^\d/.test(p.heard)));
  assert.ok(!PAIRS.some((p) => p.heard === 'weir' || p.heard === 'aldehyde'),
    'the weir and aldehyde self-slashes stay removed');
  const centering = PAIRS.find((p) => p.heard === 'centering');
  assert.deepEqual(centering.alts, ['sintering']);
});

await test('corrections (2.9.7): headword cases and destructive phrases', () => {
  assert.equal(correctText("Fourier's law governs conduction"), "Fourier's law governs conduction");
  assert.equal(correctText('The Fourier transform is used here'), 'The Fourier transform is used here');
  assert.equal(correctText('The prantle number is high'), 'The Prandtl number is high');
  assert.equal(correctText('Not one iota of doubt, 420 microns wide'), 'Not one iota of doubt, 420 microns wide');
  assert.equal(correctText('The weir height on the tray sets the level'), 'The weir height on the tray sets the level');
  assert.equal(correctText('The gasb governs the phase behaviour'), 'The fugacity governs the phase behaviour');
});

await test('corrections (2.9.7): the scored engine chooses inside a chunk on local cues', () => {
  const r = correctWithLog('The second viral coefficient is temperature dependent');
  assert.equal(r.text, 'The second virial coefficient is temperature dependent');
  assert.ok(r.appliedContext.some((a) => a.heard === 'viral' && a.term === 'virial coefficient'),
    'the choice is logged as context-chosen');
  assert.equal(correctText('The catalyst centering reduces its activity'),
    'The catalyst sintering reduces its activity');
  assert.equal(correctText('The pointing factor accounts for the direction of propagation'),
    'The Poynting factor accounts for the direction of propagation');
  // The pointing vector resolves; the attested "gives" trap in the
  // same sentence abstains and stands as its slash form, exactly
  // as the reference scores it (Gibbs 0, ordinary 3, below the bar).
  assert.equal(correctText('The pointing vector gives the electromagnetic energy flux'),
    'The Poynting vector gives the electromagnetic energy flux'); // BT-3: gives/Gibbs slash pollution pruned
});

await test('corrections (2.9.7): the scored engine abstains without cues and keeps ordinary winners', () => {
  // Reference scores for the first sentence: virial coefficient 3
  // (right cue "B" only), virial equation -4 (negative cue
  // "coefficient B") — below the bar, so the slash form stands.
  assert.equal(correctText('The viral coefficient B corrects the ideal gas estimate'),
    'The viral/virial equation/virial coefficient coefficient B corrects the ideal gas estimate');
  // An ordinary candidate that clears the bar keeps the word as
  // heard: no slash form, no substitution.
  assert.equal(correctText('The viral infection spread quickly'), 'The viral infection spread quickly');
  assert.equal(correctText('This equation gives us the result'), 'This equation gives us the result');
});

await test('corrections (2.9.7): ordinary prose is never silently replaced by a technical term', () => {
  // dine/urge/tore/weather are slash pairs whose technical
  // candidates (dyne/erg/torr/Weber number) reach only the
  // self-pattern 5 in plain narration — below the bar. The heard
  // words stand in slash form for the reader, exactly as the
  // reference renders them; none is silently substituted.
  assert.equal(correctText('The weather made us dine early, and the urge to leave tore at us.'),
    'The weather/Weber number made us dine/dyne early, and the urge/erg to leave tore/torr at us.');
});

await test('corrections (2.9.7): the document pass settles a slot on topic evidence from a later chunk', () => {
  // The chunk pass alone abstains (virial equation 7: adjacent
  // cues 3 + 3 and the one topic cue its own line holds).
  assert.equal(correctText('Use the viral equation of state for the mixture.'),
    'Use the viral/virial equation/virial coefficient equation of state for the mixture.');
  const assembled = 'Use the viral/virial equation/virial coefficient equation of state for the mixture.\n'
    + 'For a real gas the compressibility factor departs from one and PVT data show it.';
  const r = resolveDocumentTranscript(assembled);
  assert.equal(r.text.split('\n')[0], 'Use the virial equation of state for the mixture.');
  assert.equal(r.log.length, 1);
  assert.equal(r.log[0].outcome, 'chose');
  assert.equal(r.log[0].candidate, 'virial equation');
  assert.equal(r.log[0].scores['virial equation'], 8);
  // Through the transcript assembly: scrubChunks resolves before
  // scrubbing, so the signed text carries the settled form.
  const chunks = [
    { start: 0, raw: 'Use the viral equation of state for the mixture.', corrected: 'Use the viral/virial equation/virial coefficient equation of state for the mixture.' },
    { start: 25, raw: 'For a real gas the compressibility factor departs from one and PVT data show it.', corrected: 'For a real gas the compressibility factor departs from one and PVT data show it.' },
  ];
  const scrubbed = scrubChunks(chunks, []);
  assert.equal(scrubbed[0].text, 'Use the virial equation of state for the mixture.');
  assert.equal(canonicalTranscript(scrubbed).split('\n')[0],
    '[00:00] Use the virial equation of state for the mixture.');
  // And the review renders the same resolved text.
  const segs = removalSegments(chunks, new Map(), []);
  assert.equal(segs[0].segments.map((s) => s.text).join(''),
    'Use the virial equation of state for the mixture.');
  assert.ok(segs[0].segments.every((s) => !s.removed));
});

await test('corrections (2.9.7): the document pass leaves an unresolvable slash form byte-identical and never nests', () => {
  const standing = 'He mentioned viral/virial equation/virial coefficient in passing yesterday.';
  const r = resolveDocumentTranscript(standing);
  assert.equal(r.text, standing);
  assert.equal(r.log.length, 1);
  assert.equal(r.log[0].outcome, 'abstained');
  // A mixed document: one form settles on document topic, the
  // other never does; the settled span carries no slash at all
  // and the standing form survives untouched.
  const mixed = 'Use the viral/virial equation/virial coefficient equation of state for the mixture.\n'
    + standing + '\n'
    + 'For a real gas the compressibility factor departs from one and PVT data show it.';
  const m = resolveDocumentTranscript(mixed);
  const lines = m.text.split('\n');
  assert.equal(lines[0], 'Use the virial equation of state for the mixture.');
  assert.equal(lines[1], standing);
  assert.ok(!m.text.includes('//'), 'no nested or doubled slash');
  assert.equal((m.text.match(/\//g) || []).length, 2,
    'only the two slashes of the one standing form remain');
  // resolveDocumentChunks returns untouched chunks by identity
  // when nothing stands, and new chunk objects only where a form
  // settled.
  const plain = [{ start: 0, raw: 'a', corrected: 'Nothing uncertain here.' }];
  assert.equal(resolveDocumentChunks(plain), plain);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
process.exit(failed ? 1 : 0);
