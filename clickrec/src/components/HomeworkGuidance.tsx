/**
 * The standing guidance shown in the "Your recordings for this homework"
 * panel: how the homework folder works, how to move it to another
 * computer, and what clicker markers do. Kept as its own component so the
 * rendered text can be tested directly (see homeworkGuidance.test.ts).
 * Every character here is written as the character itself: an escape
 * sequence typed into JSX text is shown to the student literally.
 *
 * Scope (locked 2026-12-06, Part B): this guidance states only the app's
 * novel facts — folder = project, the two project files, copy the whole
 * folder, Chrome only, what the app itself does. It assumes ordinary
 * computer literacy (copying files, USB sticks, cloud drives, OS
 * prompts) and does not teach those step by step.
 */
export default function HomeworkGuidance() {
  return (
    <>
      <p className="text-sm opacity-80">
        Make one folder for each homework — for example, a folder named “CHE 234 —
        Homework 2” — and keep every recording for that homework in it. Your cuts, the
        order of your recordings, and your markers are saved in that folder automatically as
        you work. (The two files named project.json and project.backup.json hold your
        cuts, markers and the order of your recordings — do not delete or rename them; you
        never need to open them.)
        To move to another computer, copy the whole homework folder to the other
        computer in whatever way you normally move files (a USB stick, OneDrive,
        Google Drive), then open this app in Chrome there and choose the copied
        folder; it opens with your recordings and your edits in it. Only the finished video
        you export goes to your teacher; keep the folder afterwards, so you can add a
        recording or make changes later. When you come back another day, choose the same folder again and everything
        opens as you left it. If you export again, the new finished video gets the next
        number; the earlier finished video is kept.
      </p>
      <p className="text-sm opacity-80">
        While you record, the app listens for the clicker and places a marker at each
        click.
        In the editor, each of those markers cuts out 1 second before the click and 1
        second after it, 2 seconds in total, so
        the click does not appear in your finished video; deleting a marker in the editor
        puts that part back, click and all.
      </p>
    </>
  );
}
