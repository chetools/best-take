# Best Take — architecture and workflow

Best Take (the system formerly named HW Signing v2) collects spoken homework: a student records an explanation of
a homework problem, the recording is transcribed and signed in the student's
own browser, a grader grades the transcript against a frozen prompt package,
and the teacher audits the submissions against what was submitted to the
learning management system (Canvas). Versions described are the student web
app 2.9.8, the Worker 2.11.0, and the teacher audit app v77. The system is
deliberately framework-free: every component is plain JavaScript or Python,
with no web framework and no build step anywhere.

Integrity rests on hashes and one keyed signature. Plain hashes are
SHA-256 (Secure Hash Algorithm 256), stated as lowercase hexadecimal text.
The single keyed construction is an HMAC-SHA-256 (hash-based message
authentication code) receipt over each grade, keyed by a secret held only in
the Worker's environment. Each workflow step below names the hash,
verification, scrubbing, or anonymization that the step performs, and the
effect of a failure.

## Components

### Student submission web app — JavaScript, in the browser

`webapp/`. HTML, CSS, and vanilla JavaScript written as ES modules, served
exactly as written from GitHub Pages. Speech recognition runs entirely on
the student's machine: the NVIDIA Parakeet model executes through ONNX
Runtime Web (WebAssembly). Two vendored libraries sit beside it: Chromaprint,
which computes the acoustic fingerprint of the recording, and MP4Box, which
reads recording files. Transcripts are corrected as they are produced by an
embedded copy of the ChemEScribe correction tables and context rules
(`webapp/chemescribe-base/`). The proof-of-work chain that signs a submission
is computed in a Web Worker so the page stays responsive. Submission data
goes only to the Worker; the page also loads its model files from the model
hub and the video player interface from YouTube.

### Worker — JavaScript, on Cloudflare

`worker/worker.js`. A single JavaScript file running on Cloudflare's
Workers runtime (a V8 isolate, not Node.js), with Cloudflare D1 (SQLite) as
its database. It holds the prompt packages, the submitted jobs, and the
grading results. It verifies proof-of-work chains and binding links,
enforces the per-package job-creation ceiling, applies the duplicate rule
(a submission is a duplicate only when package, recording, transcript, and
transcription run all match), and serves the application programming
interfaces (APIs) that the web app, the grader, and the audit app use.
Routing and SQL are written by hand. Every lookup resolves in the current
semester's database only; other semester databases are not queried.

### Muse grader — Node.js transport, a language model grades

The grading poll (`grade_jobs.mjs`, in the `local-grading-poll` skill) is a
Node.js script: it claims queued jobs from the Worker, and for each job a
clean-context Muse sub-agent does the grading, reading the frozen prompt
package — the homework text, teacher-approved lecture transcript excerpts,
scope limits, and the standing grading rules — against the student's
transcript. Scores are completeness and accuracy, 5 points each. The script
posts the result back to the Worker; under the poll skill, the grading
agent then appends a row to the tracking spreadsheet. The code is transport
and bookkeeping; the judgement is the model's. The grader is also the system's only injection scanner: the script
transports the grader's injection flags without inspecting them, and the
Worker stores the flags beside the signed grade bundle, outside the signed
fields.

### Teacher audit app — Python, on the teacher's PC

`audit-app/`. Two Python programs. `audit.py` downloads submissions from
Canvas, hashes and compares them against the Worker's records, and runs the
Chromaprint similarity comparison that measures whether the recording behind
a submitted video is the recording that was signed. `web.py` serves a local
web interface (HTML and JavaScript in the browser), including the video
wall, for which it launches Chrome under a dedicated profile when Chrome is
installed, and falls back to the default browser when it is not. The app is a
standalone folder on the teacher's Windows machine, started from a `.bat`
launcher and updated by ZIP packages containing only the changed files. Its
Canvas token never leaves that machine.

### ChemEScribe — Python, teacher-side transcription

The `local-chemescribe` skill transcribes the teacher's own recordings
(model takes, answer keys) with the same Parakeet model, run locally through
`onnx-asr`; the audio never leaves the machine. Its correction pipeline —
certain pairs, scored context rules for uncertain pairs, a document-level
second pass, and a dictionary pass — is the reference implementation from
which the web app's embedded correction engine is generated.

## The workflow, end to end

### 1. Package preparation

The teacher builds a prompt package for an assignment with the
prompt-package-builder skill and uploads it with the package administration
script (`pkg_admin.mjs`, in the `local-prompt-package-builder` skill). The
administration token lives in a local configuration file and travels only
as a dedicated request header to the Worker; the script never prints it,
logs it, or places it in a URL. On upload the Worker computes the package's
content hash, the SHA-256 of the received text, and stores the text verbatim
under that hash. Identical text already stored under the same name is
refused, and the Worker assigns the version number. Packages are hashed,
not signed; no receipt is issued for a package.

A package opens only through a trial. Status moves follow a fixed table
(draft to trialled or retired, trialled to open, open to closed, closed to
retired), enforced by the Worker for every caller. A trial records
completeness and accuracy scores from a trial grading; a trial below 5/5 on
either score requires a recorded override reason before the package can be
trialled, and no route from draft to open skips the trial.

The student link is generated locally by the administration script and, in
the audit app, by the Packages page. A link carries the Worker address, the
package label, the content hash, and an assignment label, with a course
label when one is supplied; it carries no credential and no student
identity, and it is not signed. Before
a link is issued, the generator fetches the package record, requires the
status open, builds the link, parses the link back to confirm that every
parameter recovers exactly, and fetches the record a second time to confirm
that the package is still open with the same content hash. Any failure
issues no link. The audit app applies the same standard to the package text
itself: text fetched in slices is reassembled and its SHA-256 compared with
the record's content hash, and a mismatch is reported instead of displayed.

### 2. Recording, transcription, and signing in the browser

A student opens the web app, loads a recording, and pastes the video link.
Decoding normalises the recording to one canonical form — mixed down to
mono, resampled to 16 000 Hz, and encoded as 16-bit pulse-code modulation
(PCM) WAV with a 44-byte header — and every later hash is taken over those
normalised bytes, not over the original file. The audio hash is the SHA-256
of the whole WAV byte array, header included. A recording that neither
decoding tier can read stops the step; nothing proceeds.

Transcription runs locally in 25 s windows. Each chunk's text passes through
the ChemEScribe correction tables as it is produced, and a document-level
second pass then settles uncertain sound-alike pairs that a single chunk
could not settle, using the assembled transcript as evidence. Both the raw
and the corrected text are cached per chunk, keyed by chunk index in an
IndexedDB record keyed by the audio hash. A cache entry counts as a hit only
when its model and glossary version strings match the page's versions; a
mismatch resets the chunks and the proof chain and mints a new transcription
run identifier, 16 random bytes from the browser's cryptographic generator,
stated as 32 hexadecimal characters.

Scrubbing is the student's own anonymization step. The student lists words
or names to remove; entries apply longest first, case-insensitively, at
letter and digit boundaries, with separator variants, so an entry written
with spaces also removes the comma and hyphen forms. An entry that appears
more than once is selective: the page offers every appearance when there are
five or fewer, otherwise the first three and the last two, and removes only
the chosen appearances, the first offered by default. Scrubbing applies to
the raw and corrected text of every chunk and, at render time, to displayed
metadata such as the source file name and a recording's opening words. The
removal list itself stays in the browser's local storage and is never sent;
a sent job records removal positions only, never the entry text.

Two derived values fix the submission. The canonical transcript joins the
scrubbed chunks as one line per chunk, each prefixed with its start time and
joined with line feeds and no trailing newline; the transcript hash is the
SHA-256 of that string. The acoustic fingerprint is computed by Chromaprint
over the normalised samples and travels as base64 text. A recording that
cannot be fingerprinted cannot be sent.

The proof-of-work chain binds the transcription to the recording. As each
chunk lands, a link is solved for that chunk: a nonce such that the SHA-256
of the link's seed — the audio hash, the run identifier, the chunk index,
the chunk's corrected pre-scrub text hash, and the previous link's digest —
carries at least the required number of leading zero bits. The required
number is 16 by default; the Worker serves its value with its root response
(an environment setting can place it anywhere from 0 to 40), the page adopts
the served value, and 16 is the page's fallback when no value was served. Links solve in a Web Worker, and
every nonce is re-verified by recomputation before the page adopts it, from
whichever solver produced it. Because chunk seeds use pre-scrub text, later
removal edits do not invalidate the chain. At send, one further binding link
is solved fresh: its seed places the as-sent transcript hash in the chunk
hash position and appends the package label, tying the chain to this
package and this transcript. A send waits for the chain; no send substitutes
an absent chain after a wait.

A page-side sketch guards against near-duplicate resubmission. The sketch of
the as-sent transcript is a multiset of word hashes — the first 16
hexadecimal characters of each word's SHA-256 — holding no text and no word
order. A new transcript that adds fewer than 8 words against a stored sketch
for the same package and the same Worker is refused in the page, and nothing
is sent. The retrieval code is generated at send time: 24 characters drawn
uniformly from a 62-character alphabet by rejection sampling over
cryptographic random bytes. The job payload carries the package label and
content hash, the canonical transcript and its hash, the audio hash, the
version strings, the retrieval code, and optionally the fingerprint, the run
identifier, and the chain. It carries no name, no Canvas identity, no video
link, and no audio.

### 3. Job creation at the Worker

Worker authentication fails closed. A route guarded by a token answers 500
when that token is not configured in the environment, and 401 for a missing
or wrong token; comparisons use a constant-time equality check. Request
bodies are capped at 1 500 000 bytes, counted while the body streams, with a
4 000 000-byte cap for package creation. Secrets exist only as Worker
environment settings and are never returned; the only secret-derived value
ever returned is the grade receipt.

Creation runs its checks in a fixed order. Field shapes are validated first,
including the transcript at no more than 200 000 characters. The Worker then
recomputes the transcript hash from the received text and compares it with
the submitted hash; a mismatch is refused. A transcript of fewer than 10
words is refused. Package resolution compares the link's content hash with
the stored package's hash under the constant-time check, and a package that
is not open refuses the job. From resolution onward the canonical package
label governs every job-side key, so a respelled version label is the same
identity. A presented fingerprint is decoded and shape-checked; an invalid
fingerprint is ignored and stored as absent, never as a ground for refusal,
and no acoustic similarity comparison takes part in creation.

The duplicate rule is checked before any spending. A submission is a
duplicate only when the canonical package label, the audio hash, the
transcript hash, and the run identifier all match a live job. A duplicate
creates no job, consumes no ceiling count, and spends no proof; its response
carries status only — no grades, no critique, no transcript — and the
submitted retrieval code does not retrieve the existing job.

A presented chain is verified link by link, binding link included; a chain
without the binding nonce does not verify. The chain is spent under the
binding link's digest, and the spend is the single-use step: the same chain
presented again fails. Spending happens only after the job insert succeeds,
and a failed spend or a failed ceiling consumption deletes the job and rolls
the other back, so a refused creation leaves nothing spent or consumed. An
absent chain is accepted only while proof enforcement is off; a presented
chain is verified and spent in every phase. The daily ceiling allows 300 new
creations per package per day by default, a value an environment setting can
replace; duplicates and refused proofs never consume it.

Retrieval codes are stored only as a lookup hash, the SHA-256 of the package
label and the code joined by a line feed; the code itself is never stored. An
unknown code, a wrong code, and a malformed request return one identical 403
response. Lifetimes are fixed: an ungraded job expires after 7 days, a graded
job after 180 days, and expiry nulls the transcript, critique, result,
fingerprint, receipt, and scores. A grading claim leases a job for 15
minutes; an expired lease returns the job to the queue.

### 4. Grading and the grade receipt

The grading poll lists pending jobs without transcript text. A claim is a
guarded update that succeeds only for a queued job, so a racing second claim
is refused, and the claim response carries the full package text, the
transcript, and the claim's start time, which serves as the claim instance
identifier. The claim file on disk is the boundary of the grading step:
everything the grading sub-agent needs is in it, and the result file is
everything the sub-agent returns. Neither file carries a token or the
signing secret.

Result posting requires the grading token, a configured signing secret, and
the claim identifier of a live claim; a result from an expired or superseded
claim is refused, and the storing update is guarded by the same conditions.
Scores must be integers from 0 to 5, and the critique must be a string of at
least one character: an empty critique cannot post. Bundle values are taken
from stored records and the Worker clock, never from the caller — the
package content hash from the package row, the audio and transcript hashes
from the job row, the critique hash computed from the posted critique, and
the fingerprint hash computed as the SHA-256 of the stored fingerprint
bytes, or the word "none" when no valid fingerprint stands.

The receipt signs that bundle. Its canonical text places one value per line:
the format version, the job identifier, the audio hash, the transcript hash,
the package label, the package content hash, the two scores, the critique
hash, the video hash or "none", the fingerprint hash when the bundle carries
one, and the grading time. The receipt is the HMAC-SHA-256 of that text
under the signing secret, stated in base64url form. Verification needs no
stored record: the public verification route recomputes the receipt from the
claimed values and compares under the constant-time check, so any altered
field verifies false. Finalizing a job re-signs a legacy bundle whose video
hash is not "none" into the no-video form through the same canonical text;
finalizing is idempotent, and no video is bound to a grade.

The graded package is assembled in the browser at retrieval time. Its
verification section states the hashes, the grades, the grading time, and
the receipt, with every interpolated field HTML-escaped. The submission ZIP
holds exactly two entries, `submission.html` and
`submission-fingerprint.bin`, stored uncompressed with a fixed 1980
timestamp, so building the same package twice yields byte-identical output.
Before packaging, the page re-hashes the fingerprint bytes returned with the
status response and compares the result with the signed fingerprint hash; a
mismatch packages nothing. The packaged transcript is the Worker's stored
as-sent text, never a re-scrub of local chunks under a removal list that may
have changed since the send. The submitted ZIP is the artefact that counts.

### 5. Audit on the teacher's PC

The audit app's server binds to the loopback address only, on port 8766 by
default, and no endpoint carries a login. A request guard runs before any
handler: the Host header must name exactly a loopback host, and an Origin
header, when present, must name a loopback host, with ports required to
match when both headers carry one; any other value is refused with 403 and
no handler code runs. Media is served by
final path component only, so a request path cannot traverse out of the
media folders.

Tokens stay local. The Canvas token and the grading administration token are
read from the local configuration file, which the app rewrites with file
permission 0600 where the operating system supports it. The browser sees only
booleans stating whether each token is set; entry fields are password
fields, cleared after saving, and a blank field keeps the saved token.
Settings saves validate every field's type and range before the file is
rewritten, and a URL setting must be https except on a loopback host. The
Canvas token travels only as a bearer header to the configured Canvas
address, the administration token only as its dedicated header to the
configured Worker, and receipt verification calls carry no token at all. On a
redirect to a different host, the Authorization header is stripped before the
request follows, because Canvas file downloads redirect to signed addresses
that reject a forwarded token.

Downloads are watermarked by hash. Each downloaded package records the
SHA-256 of its ZIP bytes in a state file rewritten atomically after each
package; a listing whose fields and files match the watermark is not fetched
again, and a changed ZIP earns a fresh download and extraction. A declared
size over 250 MB plus a 1 MB allowance is refused before any bytes are
fetched. Extraction accepts exactly one entry set — `submission.html` with
`submission-fingerprint.bin`, or, for earlier attempts only, with
`submission-audio.wav` — and refuses absolute, drive-letter, and parent
directory entry paths, any extra, missing, duplicate, or directory entry,
any entry over 200 MB, and a total over 250 MB, with sizes counted again
while the entries stream out. A failed extraction extracts nothing — partial
entries are unlinked — and the fetched ZIP itself stays on disk as
`package.zip` for the record.

Verification of a package is local except for the receipt. The app first
requires structural soundness: format version 2, at most one transcript
block and one critique block, and no duplicated verification labels,
sections, or grade spans, because the checks hash the last value seen while
a browser renders all of them. The app then recomputes three hashes from the
package's own bytes: the media hash (the fingerprint bytes against the
signed fingerprint hash in the fingerprint form, the audio file against the
signed audio hash in the audio form), the canonical transcript hash, and the
critique hash. The grades shown in the HTML, with the bundle's hashes and
receipt, go to the Worker's verification route; the receipt verifies only
over the shown grades, which proves the shown grades are the signed grades.
A package is internally consistent when the format, media, transcript, and
critique checks and the receipt all pass. Consistency, with no injection
flag raised by the grader, is the gate for pre-filling a suggested final
grade; a submission whose package mismatches the assignment's expected
package gets no grade entry at all, whatever its consistency. The app does
not scan transcripts itself, and malformed flag data reads as no flags.

The acoustic cross-check compares the submitted recording with the recording
behind the linked video. Fingerprints are compared in blocks of about 30 s,
each block scored at its best alignment within a small offset range as one
minus the bit error rate; the reported similarity is the median block score.
The comparison is display only in v76: a threshold verdict is computed and
stored with the block statistics, and nothing consumes it — no flag is
raised, no grade is held back, and no verdict follows from the similarity. A stored
check stands only while its input fingerprint stands. That fingerprint
hashes, at full file, the package ZIP as it lies on disk, the package HTML,
and the media entry; it also records the downloaded video's full-file hash,
the video identifier parsed from the package's link, the Worker address, the
check schema, the app version, and the acoustic tool path. A changed input
earns a re-check of the kind the change requires — a video-side change
re-runs the cross-check alone, and any other content change re-runs the full
check — and a check is stamped with the inputs as planned at its start, so a
file changed mid-check mismatches on the next pass.

Stale artefacts are treated as unverified. Extracting one media form deletes
the other form's file, and a folder holding a fingerprint file is read as the
fingerprint form regardless of any audio file beside it. A downloaded video
whose recorded source identifier differs from the link it would be checked
against, or that carries no source record, is deleted and fetched again, in
the automatic pass and in the resume scan alike. Media signatures hash the
whole file, so a same-size change in the middle of a file changes the
signature. Lookup in the local stores is by unit key only, with no fallback
to a bare student identifier.

Anonymization in the audit app is display and export only; v76 contains no
face anonymization. Privacy mode is a browser display state, applied before
first paint and persisted locally: elements carrying the privacy class —
student names and identifiers, signed grades, and final-grade inputs, which
are also disabled — render as unselectable bars. Inside transcripts, only
roster names and identifiers are barred, in place: one case-insensitive
regular expression is built from the wall roster (the full name, the
"Last, First" form, each name part longer than one character, the user
identifier, and the unit identifier, longest first and escaped), with a flank
guard so longer words and longer numbers are untouched, and the transcript's
original casing is preserved inside the bar. Activity log lines are barred by a
narrower form of the same construction, over full names, "Last, First"
forms, and user identifiers only. Inside critiques,
numerical grade forms are barred — fractions and "out of" forms over 5 or
10, and numbers standing near a grade word — while the rest of the critique
stays readable. A name the roster does not hold is not caught, and a grade
written as words is not caught. The coded export writes only the grading
section of each package to a file named by a random six-character code drawn
from letters and digits under a cryptographic generator, assigned in shuffled
order; the code-to-student mapping is written only to a mapping file inside
the data folder, with permission 0600 attempted. Privacy mode protects a
shared screen; the underlying data remains in the page and in the local
files, and turning the toggle off restores full display.

Cleanup follows the same custody. Deleting a student's records removes the
submission folder, the wall videos and their proxies, the check results, the
final grades, the examined tick, the attempt-format record, the unit's marks
entry, the download watermarks, and the package index entry together, and
forgets the deleted videos' format and source records, so a later file of
the same name inherits nothing. The student-level marks entry, which holds
the student's name and email, is deleted when the student's last remaining
unit is deleted.

## Testing

- `webapp/tests/run-tests.mjs` — the web app suite (Node.js).
- `worker/test.mjs` — the Worker suite (Node.js), against an in-memory
  imitation of D1. This file holds the maintained copy of that imitation.
- `integration/e2e.mjs` — the cross-component test: the real web app
  submission path, the real Worker, the grading scripts, and the audit
  checks wired together over a loopback bridge. Its D1 imitation is a
  verbatim copy of the one in `worker/test.mjs` (importing is impossible:
  the test file is a runnable suite whose top level executes on import);
  the copy must be re-copied from there, never edited independently. The
  end-to-end suite also isolates tampering: a changed grade, a changed
  critique word, and a changed fingerprint byte each fail exactly their own
  check and the internal-consistency result.
- `audit-app/tests/` — the audit app suites (Python), covering the web
  interface and the audit checks, with browser wall regression harnesses.
