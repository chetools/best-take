# Try-It demo package: setup and hookup

Prepared 2026-12-22. Target page:
https://besttake.stemunleashed.org/

The student page works from that address with no Worker change:
the hw-grading Worker already answers CORS for every origin
(`access-control-allow-origin: *`) and already caps each
package at 300 job creations per UTC day, counted per package
and never per IP address, so a faculty group behind one campus
NAT address is not locked out. Per the teacher direction of
2026-12-22, no CORS allowlist and no separate demo cap were
added.

## What is seeded already

`audit-app/demo-zips/manifest.json` lists the 8 seeded Canvas
Sandbox Demo Mode submissions, covering 6 demo packages:

| Zip | Assignment | Package | Label |
|---|---|---|---|
| 01-MEB-HW1-Maya-A-Classroom.zip | Demo MEB HW1: Adiabatic Mixing Chamber | meb-hw1-mixing v1 | Maya (Classroom, A) |
| 02-MEB-HW2-Devon-Bplus-DormErase.zip | Demo MEB HW2: Feed Heater Energy Balance | meb-hw2-heater v1 | Devon (Dorm, B+) |
| 03-MEB-HW3-Priya-Take1-BelowFloor.zip | Demo MEB HW3: Recycle Splitter Balance | meb-hw3-splitter v1 | Priya Take 1 (Below Floor) |
| 04-MEB-HW3-Priya-Take2-A-StudyRoom.zip | Demo MEB HW3: Recycle Splitter Balance | meb-hw3-splitter v1 | Priya Take 2 (Study Room, A) |
| 05-Thermo-HW1-Maya-A-Classroom.zip | Demo Thermo HW1: First Law Open System | thermo-hw1-firstlaw v1 | Maya (Classroom, A) |
| 06-Thermo-HW2-Alex-Raw-WalkToStop.zip | Demo Thermo HW2: Isothermal Compression | thermo-hw2-isothermal v1 | Alex Take 1 (Raw) |
| 07-Thermo-HW2-Alex-Trimmed-BestTake.zip | Demo Thermo HW2: Isothermal Compression | thermo-hw2-isothermal v1 | Alex Take 2 (Trimmed Best Take) |
| 08-Thermo-HW3-Devon-Bplus-Dorm.zip | Demo Thermo HW3: Carnot Heat Engine | thermo-hw3-carnot v1 | Devon (Dorm, B+) |

The manifest also seeds a seventh assignment, LIVE DEMO:
Evaporator (10 points), intentionally left empty for a live
recording. The demo playlist holds 13 videos; beyond the 8
seeded submissions the extras are an opening demo video, a
DiffEq trio (09 to 11), and 12 SEMINAR LIVE Evaporator Maya.

## Held-out cartoon and package state

The held-out cartoon video is locked: 12 SEMINAR LIVE
Evaporator Maya, paired with the empty LIVE DEMO: Evaporator
slot. The teacher approved the homework text in
`tryit-evaporator.md` as-is on 2026-12-22, and that file is
frozen: the lecture portions are a concise demo reference
passage on the solute balance, the overall mass balance,
condensing steam as the latent-heat source, and the
single-effect economy limit, and the standing grading rules
stand word for word from
`skills/local-prompt-package-builder/SKILL.md`.

The demo teacher account is registered with an OpenRouter key
capped at 5 dollars, so grading for this package bills that
capped key, fail-closed, with no fallback to the shared key.
The package itself is not yet created on the Worker: creation,
the 3-case calibration trial, opening, and the student link
remain, run under the demo teacher account (Teacher Audit,
HW Packages, `/packages`), never with the master admin token,
which would bill the shared OpenRouter key.

## Exact hookup, in order

1. Done 2026-12-22: the demo teacher is registered with the
   5-dollar-capped OpenRouter key. Packages created with that
   teacher personal token carry its owner_id and bill the
   capped key. Creating the package with the master admin
   token instead would bill the shared OpenRouter key, which
   is not a dedicated cap, so the master token is not used.
2. Drop the frozen `tryit-evaporator.md` into Teacher Audit,
   HW Packages (`/packages`), signed in as the demo teacher,
   run the 3-case calibration trial, then upload, record the
   trial, open the package, and copy the student link. The
   CLI alternative puts the demo teacher personal token in
   the `adminToken` field of the prompt-package-builder skill
   `config.json` (fields: worker, adminToken; never commit
   that file) and runs:

   ```text
   node skills/local-prompt-package-builder/scripts/trial_package.mjs docs/tryit/tryit-evaporator.md
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs create docs/tryit/tryit-evaporator.md
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs trial tryit-evaporator 5 5
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs open tryit-evaporator
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs link tryit-evaporator DEMO LIVE-DEMO-Evaporator https://besttake.stemunleashed.org/
   ```

   The link form is the page base plus query parameters
   w, pkg, ph, course, and asg; the tool round-trip verifies
   it. That link is the public Try-It link.
3. Guardrails already live: the 300 per day per-package cap
   bounds volume, and the 5 dollar key cap bounds spend.
   Watch the first day of public use and lower the key cap or
   close the package if traffic is not faculty traffic.

Nothing in this folder creates a live package by itself, and
no live package was created while preparing it.
