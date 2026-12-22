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

## Held-out cartoon: identification gap

No file in this repository names a held-out cartoon video, and
no evaporator or DiffEq homework text, package name, or video
identifier for the extras is in the repository. The best
supported candidate is 12 SEMINAR LIVE Evaporator Maya,
because it pairs with the empty LIVE DEMO: Evaporator slot,
but the DiffEq trio is equally held out. The teacher must name
which extra video is the held-out cartoon before the package
is frozen. No video identifier has been invented here.

`tryit-evaporator.md` in this folder is therefore a marked
draft: a single-effect evaporator homework authored for the
demo, in the fixed prompt-package format, with lecture
portions marked to be confirmed. Confirm the homework text
against the named video, insert the approved lecture excerpts,
and restore the standing grading rules word for word from
`skills/local-prompt-package-builder/SKILL.md` before upload.

## Exact hookup, in order

1. Provision the dedicated demo key: create an OpenRouter key
   with a 5 dollar cap for the demo. Register one demo teacher
   with that key, either in Teacher Audit under /packages with
   Activate My Account (department invite code plus the capped
   key) or by POST /teachers/register. This is the one manual
   key step. Packages created with that teacher personal token
   carry its owner_id, and grading bills that capped key,
   fail-closed, with no fallback to the shared key. Creating
   the package with the master admin token instead would bill
   the shared OpenRouter key, which is not a dedicated cap.
2. On the host, put the returned personal token in the
   `adminToken` field of the prompt-package-builder skill
   `config.json` (fields: worker, adminToken). Never commit
   that file.
3. Freeze the draft as described above, run the 3-case
   calibration trial, then create, trial, open, and link:

   ```text
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs create docs/tryit/tryit-evaporator.md
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs trial tryit-evaporator <completeness> <accuracy>
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs open tryit-evaporator
   node skills/local-prompt-package-builder/scripts/pkg_admin.mjs link tryit-evaporator <course> <assignment> https://besttake.stemunleashed.org/
   ```

   The link form is the page base plus query parameters
   w, pkg, ph, course, and asg; the tool round-trip verifies
   it. That link is the public Try-It link.
4. Guardrails already live: the 300 per day per-package cap
   bounds volume, and the 5 dollar key cap bounds spend.
   Watch the first day of public use and lower the key cap or
   close the package if traffic is not faculty traffic.

Nothing in this folder creates a live package by itself, and
no live package was created while preparing it.
