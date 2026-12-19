# Best Take: OpenRouter Grader & Lecture Pre-Distillation Handoff

**Date:** 2026-12-18  
**Repo:** `c:\Users\carlo\Documents\best-take`  
**Purpose:** Standalone handoff document for a fresh development chat to replace the Muse Wonder polling grader with an OpenRouter API grader inside `hw-grading`, integrate lecture pre-distillation into prompt package authoring, and maximize prompt-cache hit rates.

## Workload Baseline

- **Scale:** 3 classes x 45 students x 7 homeworks = **945 student-homeworks** per semester.
- **Estimated gradings (with revisions):** ~1,418 gradings at 1.5 takes/HW (range: 945 at 1.0 take to 1,890 at 2.0 takes).
- **Student transcript length:** ~30 minutes spoken (~3,750 words, ~5,500 input tokens with `[mm:ss]` timestamps).
- **Lecture transcript length:** slightly over 1 hour (~12,000 to 15,000 raw spoken tokens).
- **Total raw input per grading (before distillation):** ~20,000 to 23,000 tokens (with ~75% fixed prefix).
- **Output per grading:** ~800 tokens (4-field JSON: `completeness`, `accuracy`, BT-3 `critique`, `injection_flags`).

---

## 1. Workstream A: Lecture Pre-Distillation in Prompt Package Authoring

Rather than resending 12,000 to 15,000 tokens of raw spoken lecture (logistics, pauses, digressions) on every student grading, run a one-time distillation pass during prompt package creation.

- **Where it plugs in:**
  - [SKILL.md](file:///c:/Users/carlo/Documents/best-take/skills/local-prompt-package-builder/SKILL.md) (prompt package authoring workflow).
  - Teacher Audit package wizard: [packages.html](file:///c:/Users/carlo/Documents/best-take/audit-app/templates/packages.html) and [server.py](file:///c:/Users/carlo/Documents/best-take/audit-app/server.py).
- **Non-negotiable fidelity invariant (from `SKILL.md`):**
  - The lecture portions are both the **standard** and the **ceiling** of grading.
  - Strip classroom logistics, filler, repetition, and out-of-scope topics **without** inventing derivations, extra precision, or reconciliations not present in the lecture.
  - Preserve the rule that submitting the lecture portions verbatim scores 5/5 completeness and 5/5 accuracy.
  - Require explicit teacher approval of the distilled text before freezing and uploading the package.
- **Target size & impact:**
  - Compress ~12,000 to 15,000 raw spoken tokens down to ~2,500 to 4,500 dense technical tokens (exact equations, notation, sign conventions, assumptions, and pitfalls emphasized in class).
  - Cuts per-grading input back toward ~8,000 to 10,000 tokens, reducing cost by ~50% to 65% and preventing "lost in the middle" attention drop-off on long cross-references.
  - Optional: store the raw excerpt hash or reference link alongside the frozen distilled block for auditability.

---

## 2. Workstream B: OpenRouter Grader in `hw-grading` Worker (Phase 1)

Goal for Phase 1: **feature-flagged backend-only change with zero `webapp/` or `audit-app/` edits** so rollback to Muse is instantaneous.

- **First step (`systems-dev-loop` seam audit):**
  - [local-grading-poll/SKILL.md](file:///c:/Users/carlo/Documents/best-take/skills/local-grading-poll/SKILL.md) notes the live Worker is `2.16.1`, while local [worker.js](file:///c:/Users/carlo/Documents/best-take/worker/worker.js) is `2.13.0`.
  - Inspect and diff the deployed `2.14` to `2.16.1` Worker changes against local `worker/worker.js` before editing anything so no live fixes are overwritten.
- **Configuration & secrets:**
  - `GRADER_MODE`: `openrouter` or `muse` (1-flag rollback).
  - `OPENROUTER_API_KEY`: Cloudflare Worker secret (budget-capped key for testing/prod).
  - `OPENROUTER_MODEL`: primary model ID.
  - `OPENROUTER_FALLBACK_MODELS`: ordered fallback list passed via OpenRouter's `models` array.
- **Execution flow inside [worker.js](file:///c:/Users/carlo/Documents/best-take/worker/worker.js):**
  - In `handleJobCreate` (`POST /jobs`), after inserting the job row into D1, invoke `ctx.waitUntil(gradeJobViaOpenRouter(env, job))` when `GRADER_MODE === "openrouter"`.
  - Enforce strict 4-field `response_format: { type: "json_schema", ... }` matching the existing contract (`completeness`, `accuracy`, `critique`, `injection_flags`).
  - Pass the validated JSON directly into the existing HMAC signing logic (`SIGNING_SECRET`).
  - Enforce a strict per-call fetch timeout (~25 seconds) with fallback handling. On unrecoverable failure, record a clean retryable `"failed"` state in D1 so the student sees a retry option rather than an infinite spinner.
- **Telemetry & cost logging:**
  - Log OpenRouter response `usage` directly into D1 per job: `prompt_tokens`, `completion_tokens`, `cached_tokens`, `cost`, `model`, `latency_ms`, and `pkg`.

---

## 3. Workstream C: Maximizing Prompt-Cache Hit Rate

Because the system rules and frozen `<prompt_package>` are identical across all students for a given assignment, prompt caching cuts both **cost** and **time-to-first-token** with no async batch delay.

- **Strict static-prefix ordering:**
  - Place static grading rules + frozen `<prompt_package>` first, and append the dynamic `<student_transcript>` strictly last.
  - Keep **zero** per-job identifiers, timestamps, or nonces before the cache breakpoint.
- **Anthropic explicit cache breakpoint:**
  - Set `cache_control: { type: "ephemeral" }` on the `<prompt_package>` content block.
  - Research exact OpenRouter pass-through support and write-cost break-even for `"ttl": "1h"` vs. the default 5-minute TTL (on busy evenings and deadline nights, 1-hour TTL keeps the cache warm across staggered submissions).
- **OpenRouter sticky routing:**
  - Pass `session_id: pkg` (60-minute inactivity TTL, refreshed on each hit) so OpenRouter pins all students on the same homework to the same upstream endpoint.
  - Set explicit `provider.order` (with `allow_fallbacks: true`) so consecutive submissions do not bounce across Anthropic, AWS Bedrock, and Google Vertex (which do not share KV caches).
- **Provider-specific cache controls (verify during implementation):**
  - **OpenAI:** check `prompt_cache_key` and extended TTL options on OpenRouter.
  - **Google Gemini:** verify implicit vs. explicit context caching behavior and TTL through OpenRouter.
  - **DeepSeek (US-hosted):** verify implicit prefix caching availability across Fireworks/Together/Bedrock endpoints.
  - Confirm `cached_tokens` / `cache_discount` fields appear in OpenRouter usage payloads during the bake-off.
- **Keep exact-transcript dedup cache:**
  - Retain the existing D1 transcript-hash dedup check in [worker.js](file:///c:/Users/carlo/Documents/best-take/worker/worker.js) (<100 ms, \$0 for identical resubmissions).

---

## 4. Security & FERPA Boundaries

### Must Keep (Core Anti-Cheating)
1. **HMAC receipt signing (`SIGNING_SECRET`)** over `(audio_sha256, transcript_sha256, pkg, pkg_content_sha256, completeness, accuracy, critique_sha256, chromaprint_sha256, t)` so students cannot alter scores or critiques inside the Canvas `.zip`.
2. **Server-side prompt packages + `pkg_content_sha256`** stored in D1 (never trust rubric text from the student browser).
3. **Chromaprint (`chromaprint_sha256`) binding** so Teacher Audit can cross-check the Canvas YouTube video audio against the graded recording.
4. **Prompt-injection isolation:** `<student_transcript>` XML delimiters, `injection_flags`, and strict `json_schema` output validation.
5. **FERPA privacy boundary:** zero student names, UC IDs, emails, or YouTube links sent to OpenRouter; enforce `provider: { data_collection: "deny" }` on all requests (only blocks training endpoints; keeps nearly all paid commercial models). Add `zdr: true` only if strict zero-retention routing via Bedrock/Vertex/Azure is required.

### Eliminate in Phase 2 (After Live Verification)
- Entire Muse polling stack in [skills/local-grading-poll/](file:///c:/Users/carlo/Documents/best-take/skills/local-grading-poll/SKILL.md) (15s poll hook, `poll.sh.template`, `grade_jobs.mjs`, claim ledger/lock, `GRADING_TOKEN` rotation).
- Worker endpoints and state machine for external polling: `handlePending`, `handleClaim`, external `handleResult`, 15-minute `claim_expires` leases, and `409` claim races.

### Optional Simplification in Phase 2
- Replace heavy client/Worker hash-chain Proof-of-Work ([pow.js](file:///c:/Users/carlo/Documents/best-take/webapp/js/pow.js), [chain.js](file:///c:/Users/carlo/Documents/best-take/webapp/js/chain.js), [chain-worker.js](file:///c:/Users/carlo/Documents/best-take/webapp/js/chain-worker.js)) with a simple per-IP Cloudflare rate limit plus a hard monthly spend cap on the OpenRouter API key.
- Prune pre-2.7 legacy compatibility shims in `worker/worker.js` for a clean Spring 2027 codebase.
- Optional Level 2 simplification: make `POST /jobs` synchronous to drop student-side status polling and recovery tokens in [jobs.js](file:///c:/Users/carlo/Documents/best-take/webapp/js/jobs.js) (evaluate against Wi-Fi drop risk on 15s requests).

---

## 5. `systems-dev-loop` Execution Plan & Model Calibration Bake-Off

1. **Seam audit & live diff:** compare deployed `hw-grading` (`2.16.1`) with local [worker.js](file:///c:/Users/carlo/Documents/best-take/worker/worker.js) (`2.13.0`).
2. **Model bake-off (<\$0.50 budget using a \$5-capped OpenRouter key):**
   - Candidates: **Claude Sonnet** (gold reference), **Gemini Flash (full)**, **US-hosted DeepSeek**, and **Claude Haiku** (test **only** on post-distilled packages, not raw 1+ hr lectures).
   - Test corpus: `demo-pack/packages/` rubrics plus an anonymized 30-min student transcript and 1+ hr lecture transcript if supplied.
   - Measure: BT-3 critique compliance (actionable wording + 1-sentence Socratic physical-invariant probe), self-correction & board-deictic handling, prompt-injection detection, latency (<25s), and actual `cached_tokens` hit rate on consecutive calls.
3. **Staging E2E verification:** deploy to a separate staging Worker (`hw-grading-staging`) and verify end-to-end: `webapp/` -> staging Worker -> OpenRouter -> HMAC-signed `.zip` -> `audit-app` verification.
4. **Cutover gate (requires explicit user approval):** flip `GRADER_MODE=openrouter` on production only after user sign-off; keep `GRADER_MODE=muse` intact as instant rollback before running Phase 2 cleanup.

---

## 6. Open Decisions for the New Session

1. **Staging Worker setup:** confirm staging Worker name (e.g., `hw-grading-staging`) and separate D1 database vs. isolated test tables.
2. **Primary & fallback models:** finalize after the <\$0.50 bake-off (likely Claude Sonnet or Gemini Flash primary, runner-up as fallback).
3. **Retention policy:** use `provider: { data_collection: "deny" }` alone (default, widest endpoint pool and best caching) or also enable `zdr: true` (routes only to Bedrock/Vertex/Azure ZDR endpoints).
4. **Distillation model & workflow:** confirm which model runs the 1-time lecture pre-distillation pass (e.g., Frontier once per HW at ~\$0.05) and whether it runs in `audit-app` wizard UI or CLI skill first.
5. **Phase 2 cleanup timing:** whether to remove Muse polling / PoW / legacy shims right after staging verification or after 1 week of live Spring 2027 grading.

---

## 7. Multi-Professor 1-Click Activation & `audit-app` Workflow (`2.18.0`, 2026-12-19)

- **Shared Cloudflare Worker (`hw-grading`)**: one `$5/mo` Workers Paid plan serves the whole department, with one shared `SIGNING_SECRET` (never leaves Cloudflare; `audit-app` verifies receipts via `POST /verify-grade`).
- **Two Worker-only secrets for multi-professor onboarding:**
  - `TEACHER_INVITE_CODE`: short department invite code emailed to colleagues. Rotate anytime without breaking already-activated teachers:
    ```powershell
    npx wrangler secret put TEACHER_INVITE_CODE --config worker/wrangler.toml
    ```
  - `KEY_ENCRYPTION_SECRET`: 32-byte random secret used for AES-GCM encryption of per-professor OpenRouter keys stored in D1 `teachers.openrouter_key_enc`.
- **1-Click Colleague Activation (`POST /teachers/register`):** in Teacher Audit `/packages`, a professor pastes the **Department Invite Code** + their own capped **OpenRouter API key** → clicks **Activate My Account**. The Worker mints a unique personal `ADMIN_TOKEN` (stored only as SHA-256 hash in `teachers.token_sha256`), encrypts their OpenRouter key with AES-GCM, and `audit-app` saves the personal token locally.
- **Full Isolation & Per-Professor Billing:** each professor's personal token sees/manages only their own packages (`owner_id`), and `gradeJobViaOpenRouter` decrypts the package owner's OpenRouter key in memory (`anthropic/claude-haiku-5.5` default, `~$4.50/semester` on distilled packages; falls back to Worker `OPENROUTER_API_KEY` for master/legacy packages).
- **Authoring Loop:** draft and distill the lecture in any AI chat using [skills/local-prompt-package-builder/SKILL.md](file:///c:/Users/carlo/Documents/best-take/skills/local-prompt-package-builder/SKILL.md) → drop the `.md` into Teacher Audit `/packages` → click **Run 3-Case Haiku Trial** → **Upload, Record Trial & Open** → **Post to Canvas**. (Zero Muse, zero terminal, zero Cloudflare setup for colleagues.)
- **Rollout Status (2026-12-19):** `hw-grading` production is live on **`2.17.0`** (`GRADER_MODE=openrouter`, `anthropic/claude-haiku-5.5` primary, `max_tokens: 24000`). **`2.18.0`** (multi-professor `teachers` table + `owner_id` + AES-GCM key encryption) is verified live on **`hw-grading-staging`** and ready to promote once you set production `KEY_ENCRYPTION_SECRET` and `TEACHER_INVITE_CODE` and run `worker/migrate_2180.sql`.
