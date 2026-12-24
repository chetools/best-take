# BestTake App Suite State

Last updated: 2026-12-24 | Parent: [BestTake Program State](https://docs.google.com/document/d/1omWCj6wgWRiz3MybYJParO8jIz4s-qTnopfgoEWEOSs/edit)

## Goal and Scope
Engineering state for `chetools/best-take`: Student Submission (`webapp/`), BestTake Record (`clickrec/`), Grading Worker and D1 (`worker/`), and Teacher Audit (`audit-app/`).

## Live State
- Main: `c0124254a319d24828c294f8f5719839d0d4ad55` (`c0124254`). Rollback tag `pre-p19-p24-baseline` points to `c6ea19f`; tag `audit-v94` points to `c0124254`.
- Student webapp: deployment `efa9260a` LIVE at `https://besttake.stemunleashed.org/`, including `/record/` and Try-It. Alias: `https://best-take.pages.dev/`.
- Teacher Audit CDN: `v94` LIVE, 26 files, Ed25519 verified, `publish-audit-cdn` run `51603221985`. Manifest: `https://best-take-audit-updates.pages.dev/manifest.json`.
- Grading Worker and D1: `hw-grading.carloscomail.workers.dev`, live P17 auth hardening. Never rotate `SIGNING_SECRET`; it binds historical student receipts.

## Merged and Live: P19 to P24
- P19 Packages Account UX: MERGED and LIVE.
- P20 Attempt Filter Table: MERGED and LIVE.
- P21/P22 Video Playback Controls: MERGED and LIVE.
- P23 Authoring Preview and Webapp `#homeworkBox` wrap: MERGED and LIVE.
- P24 Try-It prompt copy: MERGED and LIVE.
- The five merged branches were deleted. No P19 to P24 branch remains open or pending.

## Locked Rules
- Plain, audience-facing labels on student and teacher surfaces. Do not expose internal ticket IDs, developer jargon, or hardcoded model or size notes.
- Teacher Audit is desktop and laptop only (`>=768px`); do not test phone viewports.
- Critiques use the BT-3 hybrid form, never Socratic-only.
- No per-teacher Cloudflare Worker or D1 deployment for colleague onboarding.
- WSL2 headless Chromium throttles `requestAnimationFrame`; Playwright waits use deterministic DOM clicks and `wait_for_function(..., polling=100)`.

## Next Action
- Keep this file synced after each verified milestone.
