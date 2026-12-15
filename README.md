# Best Take — Explaining as Learning

AI can now solve many engineering problems, and solutions are abundant. The value has therefore moved: not in producing a solution, but in understanding one well enough to explain it. Technical communication is one of the most important professional skills in engineering — work is checked, taught, handed over, and trusted through explanation — and explaining is also one of the strongest ways to learn. A gap in understanding that stays hidden in written work becomes audible as soon as a student has to say out loud why one step follows another.

Best Take is built on that idea. For each assignment, a student explains the problem out loud on video, receives completeness and accuracy scores and a written critique, and records a better explanation where the first falls short.

The recordings add up to more than a grade. A student's best explanations form a portfolio showing understanding and technical communication directly, in the student's own voice, as evidence for a future employer. It is kept in the student's own files and unlisted videos, shared only with whomever the student chooses. Few engineering programmes offer anything like it; it helps a student stand out. A written test leaves no such record; its outcome is points in a grade point average. The skills shown are the human complement to what AI does: judgement, understanding, and the ability to explain.

The setup is simple, and the sections below give the details for students first, then for teachers.

## For students: explaining, not reading

Students are asked not to read a script. A script read aloud produces a recording and no learning, and learning is the point. Pausing is different from reading: a student may pause the recording in the middle, review the work, and then continue recording. A recording needs to show a student explaining, not a student reciting.

Preparation is expected: solving the problem and preparing notes beforehand is part of the work. Board work belongs in the recording itself — the steps of the solution are written on the board during the explanation, not in full on the board beforehand. Reading prepared wording aloud during the recording is not allowed, whether the wording is on paper, on a screen, or in notes. A pause is a good moment to check a step against personal notes, or to check the board work — just not to read the next passage aloud.

Teachers apply the same limited standard. At this stage, teachers do not grade how a student speaks or presents, and no mark turns on polish, pace, or confidence. A video is reviewed for one purpose: to confirm that the student is explaining the material rather than merely reading a script.

Presentation is not graded, and a student may stop at a take that scores well. Some do not. Like a musician keeping a best performance, a student may record once more simply to have a take that represents the student's best work — the takes worth keeping for the portfolio. The larger effort has already been made by then: learning the material is the hard part, and one more take is a small addition. A degree in chemical engineering leads to a career, and such a take is work a student can share with pride long after the course ends.

## For students: recording with two camera views

Each recording combines at least two camera views, and the two principal views have distinct roles.

The first view, the work view, has the board as its subject. The laptop webcam is positioned to give a clear view of the whiteboard — a classroom whiteboard or a smaller personal whiteboard — and of the student writing on it, so the board work is visible as it develops.

The second view, the room view, has the setting as its subject. A phone camera takes in the room at a wide angle, including the recording laptop. The wide view shows the setting around the board work: material placed behind the laptop, notes on the floor, or prompts elsewhere in the room would be visible there. Together, the two views show both the work and the room in which the work is done.

Both recording tools are free and open source, so the recording setup costs nothing. OBS Studio, a recording program on the laptop, records the combined video. VDO.Ninja, a browser-based tool, brings the phone camera picture into OBS Studio from an Android phone or iPhone.

Setup has six steps:

1. Place the laptop so that the webcam faces the whiteboard and the student writing on it, and place the phone so that the room view takes in the room at a wide angle, including the recording laptop.
2. Open VDO.Ninja in the phone browser and follow the prompts to share the phone camera, which produces a link (the view link) for that camera.
3. Add that link as a source in OBS Studio on the laptop, beside the webcam view.
4. Set the sound source in OBS Studio to the laptop microphone only. The laptop is the closer device, and the phone contributes its picture only. A glance at the sound level in OBS Studio while speaking shows that the microphone is picking up sound.
5. Before recording, check in the OBS Studio preview that both views are visible — the board and the student writing in one view, the room and the laptop in the other.
6. After the preview check, start the combined recording in OBS Studio; pausing and resuming during the explanation use the recording controls in OBS Studio.

A short practice take is worthwhile before a first real recording. A minute of explanation, played back, confirms that both views are framed as intended and that the voice is recorded clearly.

## For students: feedback and submission

To send a recording for grading, a student loads the recording through the assignment link. The spoken words are transcribed on the student's own computer in the browser; the audio itself is not sent for grading. Before the transcript is sent for grading, a student may list identifying words, including a personal name, for removal from the transcript, and that list stays on the student's own computer. Removal applies to the transcript sent for grading only — a name or other word spoken in the recording remains audible in the video and audio that a teacher reviews.

The transcript is graded automatically against the grading guide for the assignment. Completeness, scored from 0 to 5, records whether the required steps are present. Accuracy, scored from 0 to 5, records whether the statements made are correct. Grading reads the transcript as a whole, in the context of the explanation around each statement. A misheard word does not count against a student when the surrounding explanation makes the meaning clear, and the grading is directed to read for that meaning. A written critique names what to correct, in wording that can be used in a new recording.

The transcription is currently tuned for chemical engineering. A chemical-engineering glossary guides the correction of technical terms that speech recognition often mishears, so the transcript graded is the explanation in the terms of the subject, not in the recogniser's first guess at those terms.

The grading guide is written to keep the grading focused on content: the guide instructs the grader to read an explanation as a person would, to follow the content of what a student said, not to quibble over minor details of phrasing, and not to add content that the student did not say. Small grammatical slips and imperfect wording are not penalised. Where a statement could be taken in more than one way, the critique states the reading that was taken; a minor slip is named in the critique as not penalised, with the more precise wording given. An explanation is graded on what it shows the student understands, not on word-perfect delivery. The teacher, not the automated grading, enters the final grade.

Resubmission follows from the critique. A student whose explanation misses a step or states a relation incorrectly records a new take and sends the new take for grading in the same way. Takes continue until the student is satisfied or the assignment closes. For final submission, the video is uploaded as an unlisted YouTube link, visible to a person who holds the link, and the link is pasted into the web application. Only then does the web application assemble the final package, and the package is submitted on Canvas. The take submitted on Canvas is the student's best take.

## For teachers: homework packages

Teachers create the homework packages, one per assignment. A package brings together the problem statement, excerpts from the teacher's own lectures, the scope of what the assignment covers, and the grading rules — together, the grading guide against which explanations are graded.

When a finished package is uploaded, the system secures the package automatically: the system computes a hash, a short fingerprint of the package text, and locks the package. Any later change to the problem, the excerpts, or the rules changes the fingerprint and is immediately visible. Grading always runs against the locked package, so the guide a student is graded against is the guide the teacher approved, and not a version altered along the way.

Before an assignment opens, the teacher also runs a trial grading of the guide, to see the guide work end to end, and decides, case by case, whether the guide is ready to open.

## For teachers: reviewing submissions

Review is parallel. Submitted videos appear together as a collage in the review application; the selectable zoom sets how large the videos in the collage appear. A teacher can scrub across many videos at once, advancing the playback position in the collage videos together, hover over one video to focus on that video with its critique and its transcript matched to the video time, and open an individual student in a separate view where a closer look is needed — in particular, to confirm that the student is explaining rather than reading a script.

A judgement that a recording was read belongs to the teacher. No automatic consequence for a student's grade follows from that judgement; what happens next is the teacher's decision.

The review application normally prepares a suggested grade from a graded submission — from the completeness and accuracy scores and the critique — for the teacher to enter or adjust. The teacher enters the final grade.

## For teachers: anonymity and safeguards

The system attaches no name and no Canvas identifier to a submission. The one exception is a student's own spoken words: words a student speaks form part of the transcript, so a name spoken in the explanation reaches the AI unless the student lists that word for removal before the transcript is sent. Identity stays within Canvas, the student's computer, and the teacher's computer, and the video exists outside those places only as an unlisted YouTube video. Anonymity is from the AI, not from the teacher, who holds each student's identity in Canvas as with ordinary homework.

A few safeguards protect the grading, stated here in plain terms. Their results appear in the review application, and a problem found by any of them is shown there.

A transcript that attempts to instruct the grader to change a grade is flagged by the grading system when the transcript is graded, and no suggested grade is prepared for a flagged submission.

Three safeguards use a fingerprint at three points in the life of a submission. The package hash locks the grading guide before grading, as described in the packages section. When the grade is posted, the grading server seals the scores, the critique, and the transcript together, and the review application verifies the seal, so a later change to any one of them is detected. The audio fingerprint, a hash computed from the sound of a recording, ties the submitted video to the graded recording: the review application compares the fingerprints of the two, so a recording exchanged for a different one after grading is detected.

---

System details: [SYSTEM-OVERVIEW.md](SYSTEM-OVERVIEW.md) · Engineering record: [ARCHITECTURE.md](ARCHITECTURE.md) · Fresh-account bootstrap: [skills/BOOTSTRAP.md](skills/BOOTSTRAP.md)
