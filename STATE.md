# BestTake App Suite State

Last updated: 2026-12-23 | Parent: [BestTake Program State](https://docs.google.com/document/d/1omWCj6wgWRiz3MybYJParO8jIz4s-qTnopfgoEWEOSs/edit) | Schema: Project State Sync (Child Spoke, Git SSoT, <800 words)

## Goal & Scope
Own the engineering state for the BestTake application suite in `chetools/best-take`: Student Submission (`webapp/`), BestTake Record (`clickrec/`), Grading Worker + D1 (`worker/`), and Teacher Audit (`audit-app/`). Cross-surface contracts, canonical metrics, and presentation status live in the Parent Hub.

## Active Artifacts (Pointers)
- Student Submission & Record (production, outside `*-chetools`): `https://besttake.stemunleashed.org/` and `https://besttake.stemunleashed.org/record/` (alias `https://best-take.pages.dev/`, strict COOP/COEP credentialless)
- Grading Worker + D1: `hw-grading.carloscomail.workers.dev` (live P17 auth hardening, pure OpenRouter API grader with colleague onboarding, `tryit-evaporator v1` open under `$5` Public Demo profile, `test_openrouter.mjs` 9/9)
- Teacher Audit CDN (production, outside `*-chetools`): `https://best-take-audit-updates.pages.dev/manifest.json` (Ed25519-signed CDN, `v93` carrying P17 auth hardening)
- Teacher Presentation Deck (Drive-published `*-chetools` boundary): `https://best-take-slides-chetools.pages.dev/` (v13 built in Drive; live pages.dev still serving v11 pending --branch=main redeploy; replaces deleted `besttake-chetools.pages.dev`; do not deploy to or link `besttake-chetools`)
- Playwright E2E Suite: `audit-app/tests/test_playwright_teacher_e2e.py` (desktop/laptop viewports `768x900` through `1920x1080`, verified on `nvidia4060` venv `~/.cache/besttake-pw-e2e/venv`)

## Locked State (Verified Today)
1. **Clean UI Copy Rule:** Plain, audience-facing labels everywhere across student and teacher surfaces; never expose internal ticket IDs, developer jargon, or hardcoded model/size notes.
2. **Colleague Onboarding (`hw-grading v2.20.0`):** Fail-closed colleague billing, primary `env.DB` `teachers` table (with semester-DB fallback), OpenRouter `/api/v1/key` validation, `revoked_at` column, and master-only `/admin/teachers` list/revoke.
3. **Teacher Audit CDN `v93` Live (includes v92/P9 + P17 Auth Hardening):**
   - T1 (`8a9299d`): P1 Demo Mode `<=1024px` 2-col layout, P2 plain Homework Packages copy, P3 full-height flex Activity log `>=768px`.
   - T2 (`e71f3a5`): P4 Marks dropdown, P5 browser heartbeat on dashboard/wall/Cleanup, P7 plain `Muse Ember 1.1` OpenRouter model option.
   - T3 (`9f59ff1`, `[x]`): P8 Video Wall sprite-sheet filmstrip scrub preview + WSL headless Chromium rAF Playwright fix (`5 passed, 1 skipped` in `73.85s`).
4. **Playwright on WSL2 Headless Chromium:** Throttled `requestAnimationFrame` stalls default actionability/rAF waits; use deterministic DOM clicks and `wait_for_function(..., polling=100)`.
5. **Security Invariant:** Never rotate `SIGNING_SECRET` (binds historical student receipts across prior-semester Teacher Audits).
6. **P13/P15 Pages Deployment (`[x]`, 2026-12-22):** The Chrome-only gate (`VERSION 2.9.11`, Copy link for Chrome, Download Google Chrome) and UC styling (`#E00122`, `#000000`, `#FFFFFF`) are deployed from `main @ 2dff01b4480b229157f397aedd30c7f7b5a53e62` at https://4946e697.best-take.pages.dev and https://best-take.pages.dev/; `/record/` returns HTTP 200, and no STEM Unleashed text remains in the user-facing UI.

## Explicitly Rejected
- Testing Teacher Audit on mobile/phone viewports (`390x844`); Teacher Audit is desktop/laptop-only (`>=768px`).
- Socratic-only AI critiques (superseded by BT-3 hybrid critique).
- Per-teacher Cloudflare Worker/D1 deployments for colleague onboarding.

## Next Action
- Verified `best-take-audit-updates.pages.dev/manifest.json` serves `v93` (26 files, HTTP 200).
- Redeploy `best-take-presentation-v13.html` (or v14) with `./media/*.mp4` explicitly to `--branch=main` on `best-take-slides-chetools`.
- Keep `STATE.md` synced to [BestTake Program State](https://docs.google.com/document/d/1omWCj6wgWRiz3MybYJParO8jIz4s-qTnopfgoEWEOSs/edit) after each verified milestone.
