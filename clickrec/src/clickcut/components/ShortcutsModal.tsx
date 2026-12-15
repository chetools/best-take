import { NativeDialog } from './NativeDialog';

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS = [
  ['Space', 'Play / Pause preview'],
  ['J / K / L', 'Reverse / Pause / 2× Forward shuttle'],
  ['← / →', 'Step backward / forward 1 video frame'],
  ['M', 'Place manual clicker marker at playhead'],
  ['T', 'Toggle Trimmed Preview (hide/skip excluded segments)'],
  ['Delete / Backspace / D', 'Delete currently selected clicker marker'],
  ['Cmd / Ctrl + Z', 'Undo last edit'],
  ['Cmd / Ctrl + Shift + Z', 'Redo edit'],
  ['?', 'Open this keyboard shortcuts guide'],
] as const;

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title="Keyboard Shortcuts"
      subtitle="Speed through multi-take OBS trimming without leaving the keyboard."
      maxWidthClass="max-w-lg"
    >
      <table className="w-full border-collapse text-left text-xs">
        <caption className="visually-hidden">ClickCut editor keyboard shortcuts</caption>
        <thead>
          <tr className="border-b border-[#262c36] text-[#9aa7b8]">
            <th scope="col" className="py-2 pr-4 font-semibold">
              Shortcut
            </th>
            <th scope="col" className="py-2 font-semibold">
              Action
            </th>
          </tr>
        </thead>
        <tbody>
          {SHORTCUTS.map(([keys, desc]) => (
            <tr key={keys} className="border-b border-[#1d222c]">
              <td className="py-2 pr-4">
                <kbd className="mono-num rounded border border-[#343d4b] bg-[#181c23] px-1.5 py-0.5 text-[11px] text-[#f59e0b]">
                  {keys}
                </kbd>
              </td>
              <td className="py-2 text-[#cbd5e1]">{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-4 flex justify-end">
        <button
          type="button"
          onClick={onClose}
          className="min-h-8 rounded-lg bg-[#f59e0b] px-4 text-xs font-semibold text-[#0b0d10] hover:bg-[#fbbf24]"
        >
          Close
        </button>
      </div>
    </NativeDialog>
  );
}
