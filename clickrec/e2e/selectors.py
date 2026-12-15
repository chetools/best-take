"""Strictly opaque-box accessible-first selector registry for ClickRec E2E tests.

Zero coupling to Tailwind utility classes, CSS hashes, DOM depth, or React internals.
Every selector resolves via ARIA roles, <label> associations, semantic HTML elements,
or visible text regexes, with optional data-testid fallbacks only as last resort.
"""

from __future__ import annotations

import re
import time
from typing import Callable, Sequence

from playwright.sync_api import Locator, Page

CandidateFactory = Callable[[Page], Locator]


def first_visible(
    page: Page,
    candidates: Sequence[tuple[str, CandidateFactory] | CandidateFactory],
    *,
    timeout_ms: int = 5000,
    description: str = "UI element",
) -> Locator:
    """Return the first visible locator from an ordered list of semantic candidates.

    Polls across all candidates until one becomes visible or timeout_ms elapses,
    raising a clear diagnostic AssertionError listing every attempted selector.
    """
    normalized: list[tuple[str, CandidateFactory]] = []
    for idx, entry in enumerate(candidates):
        if isinstance(entry, tuple):
            normalized.append(entry)
        else:
            normalized.append((f"candidate[{idx}]", entry))

    deadline = time.monotonic() + (timeout_ms / 1000.0)
    last_errors: list[str] = []

    while True:
        last_errors = []
        for label, factory in normalized:
            try:
                loc = factory(page).first
                if loc.count() > 0 and loc.is_visible():
                    return loc
            except Exception as exc:  # pragma: no cover - defensive locator probe
                last_errors.append(f"{label}: {exc}")
        if time.monotonic() >= deadline:
            break
        time.sleep(0.08)

    tried = ", ".join(label for label, _ in normalized)
    detail = f" (errors: {'; '.join(last_errors)})" if last_errors else ""
    raise AssertionError(
        f"Timed out after {timeout_ms}ms waiting for visible {description}. "
        f"Tried candidates: [{tried}]{detail}"
    )


def any_visible(
    page: Page,
    candidates: Sequence[tuple[str, CandidateFactory] | CandidateFactory],
    *,
    timeout_ms: int = 1200,
) -> Locator | None:
    """Return the first visible locator within timeout_ms, or None if none appear."""
    try:
        return first_visible(page, candidates, timeout_ms=timeout_ms)
    except AssertionError:
        return None


# ---------------------------------------------------------------------------
# Studio Root & Preview Canvas
# ---------------------------------------------------------------------------

STUDIO_HEADING: list[tuple[str, CandidateFactory]] = [
    # The studio has no visible title heading; the root testid is the anchor.
    ("testid=studio-root", lambda p: p.get_by_test_id("studio-root")),
    ("role=heading(/clickrec/i)", lambda p: p.get_by_role("heading", name=re.compile(r"clickrec", re.I))),
    ("text(/clickrec/i)", lambda p: p.get_by_text(re.compile(r"clickrec", re.I))),
]

COMPOSITOR_CANVAS: list[tuple[str, CandidateFactory]] = [
    ("role=img(/preview|compositor|canvas/i)", lambda p: p.get_by_role("img", name=re.compile(r"preview|compositor|canvas", re.I))),
    ("locator(canvas)", lambda p: p.locator("canvas")),
    ("testid=compositor-canvas", lambda p: p.get_by_test_id("compositor-canvas")),
]


# ---------------------------------------------------------------------------
# A1–A5: Camera & Secondary Sources
# ---------------------------------------------------------------------------

MAIN_CAMERA_SELECT: list[tuple[str, CandidateFactory]] = [
    ("label(/main.*camera|primary.*camera|laptop.*camera/i)", lambda p: p.get_by_label(re.compile(r"main.*camera|primary.*camera|laptop.*camera", re.I))),
    ("role=combobox(/main.*camera|primary.*camera|camera/i)", lambda p: p.get_by_role("combobox", name=re.compile(r"main.*camera|primary.*camera|camera", re.I))),
    ("testid=main-camera-select", lambda p: p.get_by_test_id("main-camera-select")),
]

SECOND_CAMERA_SELECT: list[tuple[str, CandidateFactory]] = [
    ("label(/2nd.*camera|second.*camera|secondary.*camera|wide.*camera|local.*camera/i)", lambda p: p.get_by_label(re.compile(r"2nd.*camera|second.*camera|secondary.*camera|wide.*camera|local.*camera", re.I))),
    ("role=combobox(/2nd.*camera|second.*camera|secondary.*camera|local.*camera/i)", lambda p: p.get_by_role("combobox", name=re.compile(r"2nd.*camera|second.*camera|secondary.*camera|local.*camera", re.I))),
    ("testid=second-camera-select", lambda p: p.get_by_test_id("second-camera-select")),
]

SOURCE_PHONE_TAB: list[tuple[str, CandidateFactory]] = [
    ("testid=source-phone", lambda p: p.get_by_test_id("source-phone")),
    ("role=switch(/^phone/i)", lambda p: p.get_by_role("switch", name=re.compile(r"^phone", re.I))),
    ("role=tab(/^phone$/i)", lambda p: p.get_by_role("tab", name=re.compile(r"^phone$", re.I))),
]

SOURCE_LOCAL_CAM_TAB: list[tuple[str, CandidateFactory]] = [
    ("testid=source-local-camera", lambda p: p.get_by_test_id("source-local-camera")),
    ("role=switch(/2nd.*cam|local.*cam/i)", lambda p: p.get_by_role("switch", name=re.compile(r"2nd.*cam|local.*cam", re.I))),
    ("role=tab(/2nd.*cam|second.*cam|local.*cam|continuity/i)", lambda p: p.get_by_role("tab", name=re.compile(r"2nd.*cam|second.*cam|local.*cam|continuity", re.I))),
]

CONNECT_PHONE_BUTTON: list[tuple[str, CandidateFactory]] = [
    # Single phone entry point: selecting the "Phone" secondary source opens
    # the pairing panel, which shows a QR code for the full connect URL.
    ("testid=source-phone", lambda p: p.get_by_test_id("source-phone")),
    ("role=tab(/^phone$/i)", lambda p: p.get_by_role("tab", name=re.compile(r"^phone$", re.I))),
    ("role=button(/connect.*phone|pair.*phone|phone.*qr|qr.*code/i)", lambda p: p.get_by_role("button", name=re.compile(r"connect.*phone|pair.*phone|phone.*qr|qr.*code", re.I))),
    ("testid=phone-panel-open-btn", lambda p: p.get_by_test_id("phone-panel-open-btn")),
]






PHONE_QR_CODE: list[tuple[str, CandidateFactory]] = [
    ("testid=phone-qr-code", lambda p: p.get_by_test_id("phone-qr-code")),
    ("role=img(/qr/i)", lambda p: p.get_by_role("img", name=re.compile(r"qr", re.I))),
]

AUDIO_WAVEFORM: list[tuple[str, CandidateFactory]] = [
    ("testid=audio-waveform", lambda p: p.get_by_test_id("audio-waveform")),
    ("role=img(/waveform/i)", lambda p: p.get_by_role("img", name=re.compile(r"waveform", re.I))),
]


# ---------------------------------------------------------------------------
# A6–A7: PiP Presets & Freeform Layout
# ---------------------------------------------------------------------------

PIP_PRESET_BOTTOM_RIGHT: list[tuple[str, CandidateFactory]] = [
    ("role=button(/1\\/3|bottom.?right/i)", lambda p: p.get_by_role("button", name=re.compile(r"1/3|bottom.?right", re.I))),
    ("role=radio(/1\\/3|bottom.?right/i)", lambda p: p.get_by_role("radio", name=re.compile(r"1/3|bottom.?right", re.I))),
    ("testid=preset-bottom-right", lambda p: p.get_by_test_id("preset-bottom-right")),
]

PIP_PRESET_SWAP: list[tuple[str, CandidateFactory]] = [
    ("role=button(/swap/i)", lambda p: p.get_by_role("button", name=re.compile(r"swap", re.I))),
    ("role=radio(/swap/i)", lambda p: p.get_by_role("radio", name=re.compile(r"swap", re.I))),
    ("testid=preset-swap", lambda p: p.get_by_test_id("preset-swap")),
]

PIP_PRESET_MAIN_ONLY: list[tuple[str, CandidateFactory]] = [
    ("role=button(/main.?only/i)", lambda p: p.get_by_role("button", name=re.compile(r"main.?only", re.I))),
    ("role=radio(/main.?only/i)", lambda p: p.get_by_role("radio", name=re.compile(r"main.?only", re.I))),
    ("testid=preset-main-only", lambda p: p.get_by_test_id("preset-main-only")),
]

PIP_PRESET_SIDE_BY_SIDE: list[tuple[str, CandidateFactory]] = [
    ("role=button(/side.?by.?side/i)", lambda p: p.get_by_role("button", name=re.compile(r"side.?by.?side", re.I))),
    ("role=radio(/side.?by.?side/i)", lambda p: p.get_by_role("radio", name=re.compile(r"side.?by.?side", re.I))),
    ("testid=preset-side-by-side", lambda p: p.get_by_test_id("preset-side-by-side")),
]

FREEFORM_PIP_TOGGLE: list[tuple[str, CandidateFactory]] = [
    ("role=switch(/freeform/i)", lambda p: p.get_by_role("switch", name=re.compile(r"freeform", re.I))),
    ("role=checkbox(/freeform/i)", lambda p: p.get_by_role("checkbox", name=re.compile(r"freeform", re.I))),
    ("role=button(/freeform/i)", lambda p: p.get_by_role("button", name=re.compile(r"freeform", re.I))),
    ("label(/freeform/i)", lambda p: p.get_by_label(re.compile(r"freeform", re.I))),
    ("testid=freeform-toggle", lambda p: p.get_by_test_id("freeform-toggle")),
]


# ---------------------------------------------------------------------------
# B1–B5: Audio Clicker, Calibration, Meter & Trigger FSM
# ---------------------------------------------------------------------------

MIC_SELECT: list[tuple[str, CandidateFactory]] = [
    ("label(/mic|microphone|audio.*input/i)", lambda p: p.get_by_label(re.compile(r"mic|microphone|audio.*input", re.I))),
    ("role=combobox(/mic|microphone|audio/i)", lambda p: p.get_by_role("combobox", name=re.compile(r"mic|microphone|audio", re.I))),
    ("testid=mic-select", lambda p: p.get_by_test_id("mic-select")),
]

PHONE_AUDIO_MIX_TOGGLE: list[tuple[str, CandidateFactory]] = [
    ("role=switch(/phone.*audio|mix.*phone/i)", lambda p: p.get_by_role("switch", name=re.compile(r"phone.*audio|mix.*phone", re.I))),
    ("role=checkbox(/phone.*audio|mix.*phone/i)", lambda p: p.get_by_role("checkbox", name=re.compile(r"phone.*audio|mix.*phone", re.I))),
    ("role=button(/phone.*audio|mix.*phone/i)", lambda p: p.get_by_role("button", name=re.compile(r"phone.*audio|mix.*phone", re.I))),
    ("label(/phone.*audio|mix.*phone/i)", lambda p: p.get_by_label(re.compile(r"phone.*audio|mix.*phone", re.I))),
    ("testid=phone-audio-mix-toggle", lambda p: p.get_by_test_id("phone-audio-mix-toggle")),
]

CALIBRATE_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/calibrat/i)", lambda p: p.get_by_role("button", name=re.compile(r"calibrat", re.I))),
    ("testid=calibrate-btn", lambda p: p.get_by_test_id("calibrate-btn")),
]

DIALOG: list[tuple[str, CandidateFactory]] = [
    ("role=dialog", lambda p: p.get_by_role("dialog")),
    ("locator(dialog[open])", lambda p: p.locator("dialog[open]")),
]

CALIBRATION_START_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/start.*calibrat|begin|capture|record.*3|start/i)", lambda p: p.get_by_role("dialog").get_by_role("button", name=re.compile(r"start|begin|capture|3\s*s", re.I))),
    ("testid=calibration-start-btn", lambda p: p.get_by_test_id("calibration-start-btn")),
]

CALIBRATION_APPLY_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/apply/i)", lambda p: p.get_by_role("dialog").get_by_role("button", name=re.compile(r"apply", re.I))),
    ("testid=calibration-apply-btn", lambda p: p.get_by_test_id("calibration-apply-btn")),
]

CALIBRATION_RETRY_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/retry|again|re-?calibrat/i)", lambda p: p.get_by_role("dialog").get_by_role("button", name=re.compile(r"retry|again|re-?calibrat", re.I))),
    ("testid=calibration-retry-btn", lambda p: p.get_by_test_id("calibration-retry-btn")),
]

CALIBRATION_CANCEL_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/cancel|close|dismiss/i)", lambda p: p.get_by_role("dialog").get_by_role("button", name=re.compile(r"cancel|close|dismiss", re.I))),
    ("testid=calibration-cancel-btn", lambda p: p.get_by_test_id("calibration-cancel-btn")),
]

HPF_LEVEL_METER: list[tuple[str, CandidateFactory]] = [
    ("role=meter(/hpf|clicker|level/i)", lambda p: p.get_by_role("meter", name=re.compile(r"hpf|clicker|level", re.I))),
    ("role=progressbar(/hpf|clicker|level/i)", lambda p: p.get_by_role("progressbar", name=re.compile(r"hpf|clicker|level", re.I))),
    ("role=meter", lambda p: p.get_by_role("meter")),
    ("text(/hpf.*level|crest|5\\s*khz|hpf/i)", lambda p: p.get_by_text(re.compile(r"hpf.*level|crest|5\s*khz|hpf", re.I))),
    ("testid=hpf-meter", lambda p: p.get_by_test_id("hpf-meter")),
]

TRIGGER_SINGLE_CLICK: list[tuple[str, CandidateFactory]] = [
    ("role=button(/single.?click/i)", lambda p: p.get_by_role("button", name=re.compile(r"single.?click", re.I))),
    ("role=radio(/single.?click/i)", lambda p: p.get_by_role("radio", name=re.compile(r"single.?click", re.I))),
    ("label(/single.?click/i)", lambda p: p.get_by_label(re.compile(r"single.?click", re.I))),
    ("testid=trigger-single", lambda p: p.get_by_test_id("trigger-single")),
]

TRIGGER_DOUBLE_CLICK: list[tuple[str, CandidateFactory]] = [
    ("role=button(/double.?click/i)", lambda p: p.get_by_role("button", name=re.compile(r"double.?click", re.I))),
    ("role=radio(/double.?click/i)", lambda p: p.get_by_role("radio", name=re.compile(r"double.?click", re.I))),
    ("label(/double.?click/i)", lambda p: p.get_by_label(re.compile(r"double.?click", re.I))),
    ("testid=trigger-double", lambda p: p.get_by_test_id("trigger-double")),
]

ARM_CLICKER_TOGGLE: list[tuple[str, CandidateFactory]] = [
    ("role=switch(/arm|clicker/i)", lambda p: p.get_by_role("switch", name=re.compile(r"arm|clicker", re.I))),
    ("role=button(/^(arm|disarm|armed|arm clicker|disarm clicker)/i)", lambda p: p.get_by_role("button", name=re.compile(r"\b(arm|disarm|armed)\b", re.I))),
    ("role=checkbox(/arm/i)", lambda p: p.get_by_role("checkbox", name=re.compile(r"\barm\b", re.I))),
    ("testid=arm-clicker-toggle", lambda p: p.get_by_test_id("arm-clicker-toggle")),
]


# ---------------------------------------------------------------------------
# C1–C5: Recording Modes, Resolution, Storage & ClickCut Export
# ---------------------------------------------------------------------------

MODE_CLIP_PER_CLICK: list[tuple[str, CandidateFactory]] = [
    ("role=button(/clip.?per.?click/i)", lambda p: p.get_by_role("button", name=re.compile(r"clip.?per.?click", re.I))),
    ("role=radio(/clip.?per.?click/i)", lambda p: p.get_by_role("radio", name=re.compile(r"clip.?per.?click", re.I))),
    ("label(/clip.?per.?click/i)", lambda p: p.get_by_label(re.compile(r"clip.?per.?click", re.I))),
    ("testid=mode-clip-per-click", lambda p: p.get_by_test_id("mode-clip-per-click")),
]

MODE_CONTINUOUS: list[tuple[str, CandidateFactory]] = [
    ("role=button(/continuous/i)", lambda p: p.get_by_role("button", name=re.compile(r"continuous", re.I))),
    ("role=radio(/continuous/i)", lambda p: p.get_by_role("radio", name=re.compile(r"continuous", re.I))),
    ("label(/continuous/i)", lambda p: p.get_by_label(re.compile(r"continuous", re.I))),
    ("testid=mode-continuous", lambda p: p.get_by_test_id("mode-continuous")),
]

RESOLUTION_1080P: list[tuple[str, CandidateFactory]] = [
    ("role=button(/1080p/i)", lambda p: p.get_by_role("button", name=re.compile(r"1080p", re.I))),
    ("role=radio(/1080p/i)", lambda p: p.get_by_role("radio", name=re.compile(r"1080p", re.I))),
    ("testid=res-1080p", lambda p: p.get_by_test_id("res-1080p")),
]

RESOLUTION_720P: list[tuple[str, CandidateFactory]] = [
    ("role=button(/720p/i)", lambda p: p.get_by_role("button", name=re.compile(r"720p", re.I))),
    ("role=radio(/720p/i)", lambda p: p.get_by_role("radio", name=re.compile(r"720p", re.I))),
    ("testid=res-720p", lambda p: p.get_by_test_id("res-720p")),
]

START_RECORDING_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/start.*rec|record/i)", lambda p: p.get_by_role("button", name=re.compile(r"start.*rec|^record$|\brecord\b", re.I))),
    ("testid=start-recording-btn", lambda p: p.get_by_test_id("start-recording-btn")),
]

STOP_RECORDING_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/stop.*rec|^stop$/i)", lambda p: p.get_by_role("button", name=re.compile(r"stop.*rec|^stop$|\bstop\b", re.I))),
    ("testid=stop-recording-btn", lambda p: p.get_by_test_id("stop-recording-btn")),
]

PAUSE_RECORDING_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("testid=pause-recording-btn", lambda p: p.get_by_test_id("pause-recording-btn")),
    ("role=button(/^pause$|^resume$/i)", lambda p: p.get_by_role("button", name=re.compile(r"^pause$|^resume$", re.I))),
]

PAUSED_INDICATOR: list[tuple[str, CandidateFactory]] = [
    ("testid=paused-indicator", lambda p: p.get_by_test_id("paused-indicator")),
    ("testid=paused-label", lambda p: p.get_by_test_id("paused-label")),
    ("text(/^paused$/i)", lambda p: p.get_by_text(re.compile(r"^paused$", re.I))),
]

ADD_MARKER_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/add.*marker|mark.*moment|drop.*marker|marker/i)", lambda p: p.get_by_role("button", name=re.compile(r"add.*marker|mark.*moment|drop.*marker|\bmarker\b|\bmark\b", re.I))),
    ("testid=add-marker-btn", lambda p: p.get_by_test_id("add-marker-btn")),
]

EXPORT_CLICKCUT_JSON_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/clickcut|export.*json|markers.*json|\\.clickcut\\.json/i)", lambda p: p.get_by_role("button", name=re.compile(r"clickcut|export.*json|markers.*json|\.clickcut\.json", re.I))),
    ("role=link(/clickcut|export.*json|\\.clickcut\\.json/i)", lambda p: p.get_by_role("link", name=re.compile(r"clickcut|export.*json|\.clickcut\.json", re.I))),
    ("testid=export-clickcut-btn", lambda p: p.get_by_test_id("export-clickcut-btn")),
]

STORAGE_FOLDER_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/choose.*folder|pick.*folder|select.*folder|save.*folder|directory/i)", lambda p: p.get_by_role("button", name=re.compile(r"choose.*folder|pick.*folder|select.*folder|save.*folder|folder|directory", re.I))),
    ("testid=pick-folder-btn", lambda p: p.get_by_test_id("pick-folder-btn")),
]

STORAGE_TIER_INDICATOR: list[tuple[str, CandidateFactory]] = [
    ("text(/file system|direct.*disk|opfs|blob|download|storage/i)", lambda p: p.get_by_text(re.compile(r"file system|direct.*disk|opfs|blob|download|storage", re.I))),
    ("testid=storage-tier", lambda p: p.get_by_test_id("storage-tier")),
]


# ---------------------------------------------------------------------------
# D1–D3: Classroom Feedback HUD, Chime & Phone Mode
# ---------------------------------------------------------------------------

CHIME_TOGGLE: list[tuple[str, CandidateFactory]] = [
    ("role=switch(/chime|sound|beep/i)", lambda p: p.get_by_role("switch", name=re.compile(r"chime|sound|beep", re.I))),
    ("role=checkbox(/chime|sound|beep/i)", lambda p: p.get_by_role("checkbox", name=re.compile(r"chime|sound|beep", re.I))),
    ("role=button(/chime|sound|beep/i)", lambda p: p.get_by_role("button", name=re.compile(r"chime|sound|beep", re.I))),
    ("label(/chime|sound|beep/i)", lambda p: p.get_by_label(re.compile(r"chime|sound|beep", re.I))),
    ("testid=chime-toggle", lambda p: p.get_by_test_id("chime-toggle")),
]

REC_HUD_BADGE: list[tuple[str, CandidateFactory]] = [
    ("text(/\\bREC\\b/)", lambda p: p.get_by_text(re.compile(r"\bREC\b"))),
    ("text(/recording/i)", lambda p: p.get_by_text(re.compile(r"recording", re.I))),
    ("testid=classroom-hud", lambda p: p.get_by_test_id("classroom-hud")),
]

REC_TIMER_TEXT: list[tuple[str, CandidateFactory]] = [
    ("text(/\\d{2}:\\d{2}/)", lambda p: p.get_by_text(re.compile(r"\b\d{2}:\d{2}\b"))),
    ("testid=rec-timer", lambda p: p.get_by_test_id("rec-timer")),
]

PHONE_VIDEO_PREVIEW: list[tuple[str, CandidateFactory]] = [
    ("locator(video)", lambda p: p.locator("video")),
    ("testid=phone-video", lambda p: p.get_by_test_id("phone-video")),
]

PHONE_FLIP_CAMERA_BUTTON: list[tuple[str, CandidateFactory]] = [
    ("role=button(/flip|switch.*camera|front|rear/i)", lambda p: p.get_by_role("button", name=re.compile(r"flip|switch.*camera|front|rear", re.I))),
    ("testid=phone-flip-btn", lambda p: p.get_by_test_id("phone-flip-btn")),
]

PHONE_STATUS_TEXT: list[tuple[str, CandidateFactory]] = [
    ("text(/standby|ready|connected|connecting|waiting|recording|paired/i)", lambda p: p.get_by_text(re.compile(r"standby|ready|connected|connecting|waiting|recording|paired", re.I))),
    ("testid=phone-status", lambda p: p.get_by_test_id("phone-status")),
]


# ---------------------------------------------------------------------------
# Error & Warning Feedback
# ---------------------------------------------------------------------------

PERMISSION_ERROR_TEXT: list[tuple[str, CandidateFactory]] = [
    ("role=alert", lambda p: p.get_by_role("alert")),
    ("text(/permission|denied|not.*allowed|camera.*access|microphone.*access|no.*camera|not.*found|error/i)", lambda p: p.get_by_text(re.compile(r"permission|denied|not.*allowed|camera.*access|microphone.*access|no.*camera|not.*found|error", re.I))),
]


DUPLICATE_CAMERA_WARNING: list[tuple[str, CandidateFactory]] = [
    ("role=alert", lambda p: p.get_by_role("alert")),
    ("text(/same.*camera|duplicate|already.*in.*use|same.*device/i)", lambda p: p.get_by_text(re.compile(r"same.*camera|duplicate|already.*in.*use|same.*device", re.I))),
]
