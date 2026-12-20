/**
 * Standing guidance displayed in the Help popover: workspace/homework
 * folders, moving work between computers, and manual marker editing.
 * Every special character is written verbatim (zero \uXXXX escapes in JSX).
 */
export default function HomeworkGuidance() {
  return (
    <>
      <p className="text-sm opacity-85">
        Keep one folder for each homework assignment, such as a folder named
        “CHE 234 — Homework 2”. Every recording, marker, cut, and take order
        in that assignment saves automatically to that folder. Leave
        project.json and project.backup.json in the folder; you never need to
        open them.
      </p>
      <p className="text-sm opacity-85">
        To switch computers, copy the whole homework folder in whatever way you
        normally move files (a USB stick, OneDrive, Google Drive), then open
        this app in Chrome there and choose the copied folder. When you return
        later, choose the same folder again and everything opens as you left it.
        Only the finished video you export goes to your teacher — if you also
        export a clean Main Screen Only copy, submit only the file labeled
        “SUBMIT FOR HOMEWORK (with PiP)”. Keep the folder so you can edit
        later; if you export again, the new finished video gets the next
        number and earlier exports remain intact.
      </p>
      <p className="text-sm opacity-85">
        Place markers manually in Cut &amp; Export to split a recording at
        chosen points. Choose which segments stay in the finished video: nothing
        is cut out automatically, and deleting a marker rejoins the adjacent
        segments.
      </p>
    </>
  );
}
