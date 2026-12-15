import React, { useState } from 'react';
import { PaddingMode, ProjectSettings, SegmentRule } from '../types/project';
import { NativeDialog } from './NativeDialog';

interface RulesModalProps {
  open: boolean;
  settings: ProjectSettings;
  onClose: () => void;
  onApplySegmentRule: (rule: SegmentRule, applyToAll: boolean) => void;
  onUpdateSettings: (partial: Partial<ProjectSettings>, applyPaddingToAll?: boolean) => void;
}

export function RulesModal({
  open,
  settings,
  onClose,
  onApplySegmentRule,
  onUpdateSettings,
}: RulesModalProps) {
  const [selectedRule, setSelectedRule] = useState<SegmentRule>(settings.segmentRule);

  // Sync local selector when modal opens
  React.useEffect(() => {
    if (open) setSelectedRule(settings.segmentRule);
  }, [open, settings.segmentRule]);

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title="Trim Rules & Clicker Detection"
      subtitle="Configure how clicker markers map to kept/cut segments and how boundary padding behaves."
    >
      <div className="flex flex-col gap-5 text-sm">
        {/* Segment Rule */}
        <fieldset className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <legend className="px-1.5 text-xs font-semibold uppercase tracking-wider text-[#9aa7b8]">
            Default Click-to-Segment Rule
          </legend>
          <div className="mt-1 flex flex-col gap-2">
            {(
              [
                {
                  id: 'bookends',
                  title: 'Bookends excluded, middle segments kept (Default)',
                  desc: '2+ clicks trim before the 1st and after the last click; 1 click trims before it; 0 clicks keep whole take.',
                },
                {
                  id: 'alternating',
                  title: 'Alternating keep / cut pairs',
                  desc: 'Bookends excluded; middle segments alternate Keep (1–2), Cut (2–3), Keep (3–4), etc.',
                },
                {
                  id: 'manual_only',
                  title: 'Keep everything by default',
                  desc: 'Places clicker markers only; toggle any segment manually in the waveform editor.',
                },
              ] as const
            ).map((opt) => (
              <label
                key={opt.id}
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 ${
                  selectedRule === opt.id
                    ? 'border-[#f59e0b]/70 bg-[#1e232e]'
                    : 'border-[#262c36] bg-[#12151a] hover:border-[#374151]'
                }`}
              >
                <input
                  type="radio"
                  name="segment-rule"
                  value={opt.id}
                  checked={selectedRule === opt.id}
                  onChange={() => {
                    setSelectedRule(opt.id);
                    onApplySegmentRule(opt.id, false);
                  }}
                  className="mt-1"
                />
                <span>
                  <span className="block text-xs font-semibold text-[#eef2f6]">
                    {opt.title}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-[#9aa7b8]">
                    {opt.desc}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              onClick={() => onApplySegmentRule(selectedRule, true)}
              className="min-h-8 rounded-md border border-[#f59e0b]/60 bg-[#78350f]/35 px-3 text-xs font-semibold text-[#fef3c7] hover:bg-[#78350f]/55"
            >
              Re-apply Rule to All Existing Takes
            </button>
          </div>
        </fieldset>

        {/* Click Padding Mode */}
        <fieldset className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <legend className="px-1.5 text-xs font-semibold uppercase tracking-wider text-[#9aa7b8]">
            Click Padding Behavior
          </legend>
          <div className="mt-1 flex flex-col gap-2">
            {(
              [
                {
                  id: 'symmetric-all',
                  title: 'Trim ±padding at every click (Default)',
                  desc: 'Shaves margin at cut edges AND cuts a ±padding gap over interior clicks between two kept segments so click sounds never leak.',
                },
                {
                  id: 'edge-only',
                  title: 'Edge-only padding',
                  desc: 'Only shaves inward where a kept segment borders an excluded segment; interior clicks between two kept segments stay continuous.',
                },
                {
                  id: 'asymmetric',
                  title: 'Asymmetric pre / post click margin',
                  desc: 'Specify different shave durations before vs. after each click marker.',
                },
              ] as const
            ).map((opt) => (
              <label
                key={opt.id}
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 ${
                  settings.paddingMode === opt.id
                    ? 'border-[#f59e0b]/70 bg-[#1e232e]'
                    : 'border-[#262c36] bg-[#12151a] hover:border-[#374151]'
                }`}
              >
                <input
                  type="radio"
                  name="padding-mode"
                  value={opt.id}
                  checked={settings.paddingMode === opt.id}
                  onChange={() =>
                    onUpdateSettings({ paddingMode: opt.id as PaddingMode })
                  }
                  className="mt-1"
                />
                <span>
                  <span className="block text-xs font-semibold text-[#eef2f6]">
                    {opt.title}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-[#9aa7b8]">
                    {opt.desc}
                  </span>
                </span>
              </label>
            ))}
          </div>

          {settings.paddingMode !== 'asymmetric' ? (
            <div className="mt-3 flex items-center gap-3">
              <label
                htmlFor="global-padding-range"
                className="w-40 text-xs text-[#cbd5e1]"
              >
                Click Padding Margin
              </label>
              <input
                id="global-padding-range"
                type="range"
                min={0}
                max={0.75}
                step={0.05}
                value={settings.globalClickPaddingSec}
                onChange={(e) =>
                  onUpdateSettings(
                    { globalClickPaddingSec: Number(e.target.value) },
                    true,
                  )
                }
                style={
                  {
                    '--control-value': settings.globalClickPaddingSec,
                    '--attr-min': 0,
                    '--attr-max': 0.75,
                  } as React.CSSProperties
                }
                className="studio-range flex-1"
              />
              <span className="mono-num w-14 text-right text-xs text-[#f59e0b]">
                ±{settings.globalClickPaddingSec.toFixed(2)}s
              </span>
            </div>
          ) : (
            <div className="mt-3 flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <label
                  htmlFor="pre-padding-range"
                  className="w-40 text-xs text-[#cbd5e1]"
                >
                  Shave Before Click
                </label>
                <input
                  id="pre-padding-range"
                  type="range"
                  min={0}
                  max={0.75}
                  step={0.05}
                  value={settings.preClickPaddingSec}
                  onChange={(e) =>
                    onUpdateSettings({ preClickPaddingSec: Number(e.target.value) })
                  }
                  style={
                    {
                      '--control-value': settings.preClickPaddingSec,
                      '--attr-min': 0,
                      '--attr-max': 0.75,
                    } as React.CSSProperties
                  }
                  className="studio-range flex-1"
                />
                <span className="mono-num w-14 text-right text-xs text-[#f59e0b]">
                  -{settings.preClickPaddingSec.toFixed(2)}s
                </span>
              </div>
              <div className="flex items-center gap-3">
                <label
                  htmlFor="post-padding-range"
                  className="w-40 text-xs text-[#cbd5e1]"
                >
                  Shave After Click
                </label>
                <input
                  id="post-padding-range"
                  type="range"
                  min={0}
                  max={0.75}
                  step={0.05}
                  value={settings.postClickPaddingSec}
                  onChange={(e) =>
                    onUpdateSettings({ postClickPaddingSec: Number(e.target.value) })
                  }
                  style={
                    {
                      '--control-value': settings.postClickPaddingSec,
                      '--attr-min': 0,
                      '--attr-max': 0.75,
                    } as React.CSSProperties
                  }
                  className="studio-range flex-1"
                />
                <span className="mono-num w-14 text-right text-xs text-[#f59e0b]">
                  +{settings.postClickPaddingSec.toFixed(2)}s
                </span>
              </div>
            </div>
          )}
        </fieldset>

        {/* Detector Defaults */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <div>
            <label
              htmlFor="default-hpf-select"
              className="block text-xs font-semibold text-[#eef2f6]"
            >
              Default High-Pass Filter Cutoff
            </label>
            <p className="m-0 text-[11px] text-[#9aa7b8]">
              Suppresses speech while isolating metallic clicker transients.
            </p>
          </div>
          <select
            id="default-hpf-select"
            value={settings.defaultHpfCutoffHz}
            onChange={(e) =>
              onUpdateSettings({ defaultHpfCutoffHz: Number(e.target.value) })
            }
            className="min-h-8 rounded-md border border-[#343d4b] bg-[#12151a] px-2.5 text-xs text-[#eef2f6]"
          >
            <option value={3000}>3,000 Hz</option>
            <option value={4000}>4,000 Hz</option>
            <option value={5000}>5,000 Hz (Recommended)</option>
            <option value={6000}>6,000 Hz</option>
            <option value={7500}>7,500 Hz</option>
          </select>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="min-h-9 rounded-lg bg-[#f59e0b] px-4 text-xs font-semibold text-[#0b0d10] hover:bg-[#fbbf24]"
          >
            Done
          </button>
        </div>
      </div>
    </NativeDialog>
  );
}
