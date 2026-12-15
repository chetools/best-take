# Best Take — System Overview

Details of the system that the [README](README.md) presents in brief: the submission package, the trial grading rule, the audit checks, and where each item of student data lives. The engineering record is in [ARCHITECTURE.md](ARCHITECTURE.md).

Best Take — Video Homework with Critique and Resubmission, Signed and Audited.

## The submission package

When a student is satisfied with a best take, the web application bundles the transcript, critique, scores, unlisted YouTube link, audio fingerprint, and digital receipt into a single ZIP file containing exactly two files, `submission.html` and `submission-fingerprint.bin`. That ZIP file is what is uploaded to Canvas. Students do not need to install software to submit.

A practical point from the student workflow: the video can be uploaded to YouTube as an unlisted video while transcription, critique, and grading proceed, and the link pasted into the web application afterwards.

## Trial grading and the package lock

Before an assignment opens to students, the instructor builds a frozen assignment package containing the problem statement, approved lecture transcript excerpts, scope limits, and grading rules. A package cannot open to students until it passes a trial grading run: the trial must score 5/5 on both completeness and accuracy, or the instructor must record an explicit override reason. Once opened, the package content is locked by a checksum to prevent students from tampering with the grading prompt.

## Receipts and the audit application

When the grader posts scores and a critique, the grading server issues a signed digital receipt locking together the scores, critique, transcript, assignment package, and audio fingerprint. Every graded submission is sealed with this tamper-evident receipt.

To verify submissions and finalize grades, the instructor runs a standalone audit application on the instructor's own Windows PC. The audit application downloads the submitted ZIP files from Canvas and runs three checks:

- **Integrity check.** Recomputes the checksums of the transcript, critique, and audio fingerprint inside the ZIP file and verifies the digital receipt against the displayed scores.
- **Prompt-injection flag check.** If the automated grader detected an attempt to manipulate its instructions inside a transcript, the audit application surfaces that flag and withholds any pre-filled suggested grade for instructor review.
- **Acoustic cross-check.** Compares the audio fingerprint from the graded submission against the audio track of the linked YouTube video to measure whether the spoken explanation in the video matches the recording that was graded.

On the video wall, hovering over a tile focuses that tile's audio alongside the critique and the time-matched transcript.

## What stays private

| Item | Where it lives | Sent to grading server? |
| --- | --- | --- |
| Student name and Canvas ID | Canvas and the instructor's local audit application | No |
| Video recording | Unlisted YouTube (linked in Canvas) | No |
| Original audio file | Student's computer only | No |
| Name-scrubbing list | Student's browser only | No |
| Scrubbed transcript, acoustic fingerprint, and scores | Grading server (and the student's final ZIP) | Yes |

The grading server never receives a student's name, Canvas ID, video, or audio recording. When a student submits for feedback, the web application sends only the scrubbed transcript, an acoustic fingerprint of the audio (a compact mathematical summary, not the audio itself), and verification data.
