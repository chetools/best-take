# BestTake Repository Guidelines

@[Living Project State](./STATE.md)

## Standing Repo Invariants
- **Single-Writer State Sync:** `STATE.md` at repo root is the living App Suite state; cross-surface contracts and presentation tracking live in [BestTake Program State](https://docs.google.com/document/d/1omWCj6wgWRiz3MybYJParO8jIz4s-qTnopfgoEWEOSs/edit).
- **Clean UI Copy:** Use plain, audience-facing language in all student and teacher UIs (no developer jargon, ticket numbers, or internal model notes).
- **Teacher Audit Viewport Policy:** Desktop/laptop only (`768x900` through `1920x1080`); skip phone viewports.
- **WSL2 Headless Chromium Rule:** Use deterministic DOM clicks and `wait_for_function(..., polling=100)` rather than rAF-polled waits.
- **Receipt Signing Secret:** Never rotate `SIGNING_SECRET`.
