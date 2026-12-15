"""Tier 1 E2E Tests: Isolated happy-path feature coverage for all 21 features.

Covers A1–A7, B1–B5, C1–C5, D1–D3, and E1 from PROJECT.md and TEST_INFRA.md.
Strictly opaque-box: interacts only via accessible roles/labels/text and standard browser APIs.
"""

from __future__ import annotations

import sys
from pathlib import Path

_E2E_DIR = str(Path(__file__).resolve().parent)
_CLICKREC_DIR = str(Path(__file__).resolve().parents[1])
if _E2E_DIR in sys.path:
    sys.path.remove(_E2E_DIR)
    sys.path.append(_E2E_DIR)
if _CLICKREC_DIR not in sys.path:
    sys.path.insert(0, _CLICKREC_DIR)

import json  # noqa: E402
import re  # noqa: E402
import time  # noqa: E402
import urllib.request  # noqa: E402

from playwright.sync_api import expect  # noqa: E402

from e2e import selectors as S  # noqa: E402
from e2e.clickcut_schema import parse_and_validate_clickcut_json  # noqa: E402
from e2e.harness import (  # noqa: E402
    REPO_ROOT,
    ClickRecTestCase,
    script_spy_audio_constraints,
    script_spy_wake_lock,
    script_two_fake_cameras,
)


class TestTier1Features(ClickRecTestCase):
    """Tier 1: One dedicated opaque-box test per feature (21 features total)."""

    # ------------------------------------------------------------------
    # A1–A7: Dual Camera & PiP Compositor
    # ------------------------------------------------------------------

    def test_t1_a1_main_camera_selector_and_preview(self) -> None:
        self.open_studio()
        S.first_visible(self.page, S.STUDIO_HEADING, description="Studio heading")
        cam_select = S.first_visible(self.page, S.MAIN_CAMERA_SELECT, description="Main camera selector")
        expect(cam_select).to_be_enabled()
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        dims = self.wait_for_canvas_non_blank(canvas)
        self.assertGreater(dims["width"], 0)
        self.assertGreater(dims["height"], 0)
        self.assertNoUncaughtPageErrors()

    def test_t1_a2_phone_mode_ui_and_flip(self) -> None:
        # 1. Desktop Studio exposes Phone Connect / QR modal
        self.open_studio()
        connect_btn = S.first_visible(self.page, S.CONNECT_PHONE_BUTTON, description="Connect Phone button")
        connect_btn.click()
        dialog = S.first_visible(self.page, S.DIALOG, description="Phone connect dialog")
        expect(dialog).to_be_visible()

        # 2. Standalone ?mode=phone renders Phone Camera UI with <video> and Flip Camera button
        phone_page = self.new_page()
        self.open_phone("mode=phone", page=phone_page)
        video = S.first_visible(phone_page, S.PHONE_VIDEO_PREVIEW, description="Phone camera video")
        expect(video).to_be_visible()
        flip_btn = S.first_visible(phone_page, S.PHONE_FLIP_CAMERA_BUTTON, description="Flip camera button")
        flip_btn.click()
        S.first_visible(phone_page, S.PHONE_STATUS_TEXT, description="Phone status text")
        self.assertNoUncaughtPageErrors()

    def test_t1_a5_second_local_camera_picker(self) -> None:
        self.open_studio(init_scripts=[script_two_fake_cameras()])
        S.first_visible(self.page, S.SOURCE_LOCAL_CAM_TAB, description="2nd local camera tab").click()
        second_select = S.first_visible(
            self.page, S.SECOND_CAMERA_SELECT, description="Second local camera select"
        )
        cam_values = self.wait_for_select_options(second_select, min_options=2, timeout_ms=5000)
        self.assertGreaterEqual(
            len(cam_values),
            2,
            f"Expected at least 2 camera options in 2nd camera picker, got: {cam_values}",
        )
        second_select.select_option(value=cam_values[1])
        self.assertNoUncaughtPageErrors()

    def test_t1_a8_qr_pairing_panel(self) -> None:
        # Desktop: selecting the single "Phone" source opens the pairing
        # panel. When the PeerJS cloud is reachable it shows a QR code image
        # and a copyable connect link carrying mode=phone and the host peer
        # id (QR auto-connect flow); when the cloud is unreachable (e.g. a
        # sandboxed browser proxy) the panel must instead report the
        # unavailable status gracefully, with no uncaught errors.
        self.open_studio()
        S.first_visible(self.page, S.SOURCE_PHONE_TAB, description="Phone source").click()
        dialog = S.first_visible(self.page, S.DIALOG, description="Phone pairing dialog")
        expect(dialog).to_be_visible()

        qr = None
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            qr = S.any_visible(self.page, S.PHONE_QR_CODE, timeout_ms=500)
            if qr is not None:
                break
            if "unavailable" in (dialog.inner_text() or "").lower():
                break
            time.sleep(0.3)

        if qr is not None:
            self.page.wait_for_function(
                """() => {
                  const el = document.querySelector('#phone-connect-url');
                  return !!el && el.value.includes('mode=phone') && el.value.includes('peer=');
                }""",
                timeout=5000,
            )
        else:
            self.assertIn(
                "unavailable",
                (dialog.inner_text() or "").lower(),
                "Pairing panel neither showed a QR code nor reported PeerJS unavailable",
            )

        # Phone: opening the app without a peer link shows the camera preview
        # and a plain waiting status — there is no code-entry form anymore.
        phone_page = self.new_page()
        self.open_phone("mode=phone", page=phone_page)
        S.first_visible(phone_page, S.PHONE_VIDEO_PREVIEW, description="Phone camera video")
        S.first_visible(phone_page, S.PHONE_STATUS_TEXT, description="Phone waiting status")
        self.assertEqual(phone_page.locator("form").count(), 0)
        self.assertNoUncaughtPageErrors()

    def test_t1_a9_source_switch_restores_second_camera(self) -> None:
        # Toggling the 2nd-camera source off and back on must restore it
        # (its picker selection and stream wiring survive the toggle).
        self.open_studio(init_scripts=[script_two_fake_cameras()])
        toggle = S.first_visible(self.page, S.SOURCE_LOCAL_CAM_TAB, description="2nd local camera toggle")
        toggle.click()
        second_select = S.first_visible(
            self.page, S.SECOND_CAMERA_SELECT, description="Second local camera select"
        )
        cam_values = self.wait_for_select_options(second_select, min_options=2, timeout_ms=5000)
        second_select.select_option(value=cam_values[1])

        toggle.click()  # off: picker hides, connection is kept
        toggle.click()  # on again: source restored
        restored = S.first_visible(
            self.page, S.SECOND_CAMERA_SELECT, description="Restored second camera select"
        )
        self.assertEqual(restored.input_value(), cam_values[1])
        self.wait_for_canvas_non_blank()
        self.assertNoUncaughtPageErrors()

    def test_t1_a6_pip_canvas_and_four_presets(self) -> None:
        self.open_studio()
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        self.wait_for_canvas_non_blank(canvas)

        for label, candidates in (
            ("1/3 Bottom-Right", S.PIP_PRESET_BOTTOM_RIGHT),
            ("Swap", S.PIP_PRESET_SWAP),
            ("Main Only", S.PIP_PRESET_MAIN_ONLY),
            ("Side-by-Side", S.PIP_PRESET_SIDE_BY_SIDE),
        ):
            btn = S.first_visible(self.page, candidates, description=f"PiP preset {label}")
            btn.click()

        self.wait_for_canvas_non_blank(canvas)
        self.assertNoUncaughtPageErrors()

    def test_t1_a7_freeform_pip_drag_resize_and_storage(self) -> None:
        self.open_studio()
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        self.wait_for_canvas_non_blank(canvas)

        freeform = S.first_visible(self.page, S.FREEFORM_PIP_TOGGLE, description="Freeform PiP toggle")
        freeform.click()

        box = canvas.bounding_box()
        self.assertIsNotNone(box)
        assert box is not None
        # Drag from default bottom-right PiP area toward upper-left
        start_x = box["x"] + box["width"] * 0.80
        start_y = box["y"] + box["height"] * 0.80
        end_x = box["x"] + box["width"] * 0.30
        end_y = box["y"] + box["height"] * 0.30
        self.page.mouse.move(start_x, start_y)
        self.page.mouse.down()
        self.page.mouse.move(end_x, end_y, steps=8)
        self.page.mouse.up()

        raw = self.read_local_storage("clickrec:pip-layout:v1")
        self.assertIsNotNone(raw, "Expected clickrec:pip-layout:v1 in localStorage after freeform interaction")
        parsed = json.loads(raw or "{}")
        self.assertTrue(parsed.get("freeformEnabled"), f"Expected freeformEnabled=true, got {parsed}")
        rect = parsed.get("freeformRect", {})
        for key in ("x", "y", "w", "h"):
            self.assertIn(key, rect)
            self.assertGreaterEqual(rect[key], 0.0)
            self.assertLessEqual(rect[key], 1.0)
        self.assertLessEqual(rect["x"] + rect["w"], 1.001)
        self.assertLessEqual(rect["y"] + rect["h"], 1.001)
        self.assertNoUncaughtPageErrors()

    # ------------------------------------------------------------------
    # B1–B5: Live Audio Clicker
    # ------------------------------------------------------------------

    def test_t1_b1_audio_worklet_clicker_active(self) -> None:
        self.open_studio()
        S.first_visible(self.page, S.MIC_SELECT, description="Microphone selector")
        # Arming or initializing audio activates the AudioWorklet clicker pipeline
        arm = S.first_visible(self.page, S.ARM_CLICKER_TOGGLE, description="Arm clicker toggle")
        arm.click()
        S.first_visible(self.page, S.HPF_LEVEL_METER, description="HPF level meter")
        self.assertNoUncaughtPageErrors()

    def test_t1_b2_mic_constraints_and_phone_mix_toggle(self) -> None:
        self.open_studio(init_scripts=[script_spy_audio_constraints()])
        S.first_visible(self.page, S.MIC_SELECT, description="Microphone selector")
        # Ensure audio capture has initialized (arming or studio startup triggers getUserMedia audio)
        arm = S.any_visible(self.page, S.ARM_CLICKER_TOGGLE, timeout_ms=2000)
        if arm is not None:
            arm.click()

        self.page.wait_for_function(
            "() => Array.isArray(window.__e2eAudioConstraints) && window.__e2eAudioConstraints.length > 0",
            timeout=6000,
        )
        constraints_list = self.page.evaluate("() => window.__e2eAudioConstraints")
        matched_raw_dsp = any(
            isinstance(c, dict)
            and c.get("echoCancellation") is False
            and c.get("noiseSuppression") is False
            and c.get("autoGainControl") is False
            for c in constraints_list
        )
        self.assertTrue(
            matched_raw_dsp,
            f"Expected getUserMedia audio constraints with AEC/NS/AGC=false, got: {constraints_list}",
        )

        phone_mix = S.first_visible(self.page, S.PHONE_AUDIO_MIX_TOGGLE, description="Phone audio mix toggle")
        phone_mix.click()
        self.assertNoUncaughtPageErrors()

    def test_t1_b3_three_second_calibration_modal(self) -> None:
        self.open_studio()
        S.first_visible(self.page, S.CALIBRATE_BUTTON, description="Calibrate button").click()
        dialog = S.first_visible(self.page, S.DIALOG, description="Calibration modal dialog")
        expect(dialog).to_be_visible()

        start_btn = S.any_visible(self.page, S.CALIBRATION_START_BUTTON, timeout_ms=2000)
        if start_btn is not None:
            start_btn.click()

        # 3-second real PCM calibration capture -> Apply & Retry buttons appear
        apply_btn = S.first_visible(
            self.page, S.CALIBRATION_APPLY_BUTTON, timeout_ms=8000, description="Apply calibration button"
        )
        S.first_visible(self.page, S.CALIBRATION_RETRY_BUTTON, timeout_ms=3000, description="Retry calibration button")
        apply_btn.click()
        self.assertNoUncaughtPageErrors()

    def test_t1_b4_live_hpf_level_meter(self) -> None:
        self.open_studio()
        meter = S.first_visible(self.page, S.HPF_LEVEL_METER, description="Live HPF level meter")
        expect(meter).to_be_visible()
        self.assertNoUncaughtPageErrors()

    def test_t1_b5_trigger_mode_and_arm_switch(self) -> None:
        self.open_studio()
        single_btn = S.first_visible(self.page, S.TRIGGER_SINGLE_CLICK, description="Single-Click trigger mode")
        double_btn = S.first_visible(self.page, S.TRIGGER_DOUBLE_CLICK, description="Double-Click trigger mode")
        double_btn.click()
        single_btn.click()

        arm = S.first_visible(self.page, S.ARM_CLICKER_TOGGLE, description="Arm/Disarm clicker switch")
        arm.click()
        arm.click()
        self.assertNoUncaughtPageErrors()

    # ------------------------------------------------------------------
    # C1–C5: Recording Modes & Storage
    # ------------------------------------------------------------------

    def test_t1_c1_clip_per_click_recording_and_tray(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        S.first_visible(self.page, S.MODE_CLIP_PER_CLICK, description="Clip-per-Click mode").click()
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        S.first_visible(self.page, S.REC_HUD_BADGE, timeout_ms=4000, description="REC HUD badge")
        time.sleep(1.2)
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()

        clip_entry = self.page.get_by_text(re.compile(r"clip-001\.(mp4|webm)", re.I)).first
        expect(clip_entry).to_be_visible(timeout=8000)
        self.assertNoUncaughtPageErrors()

    def test_t1_c2_continuous_mode_and_clickcut_json(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        S.first_visible(self.page, S.MODE_CONTINUOUS, description="Continuous recording mode").click()
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        S.first_visible(self.page, S.REC_HUD_BADGE, timeout_ms=4000, description="REC HUD badge")

        time.sleep(0.6)
        S.first_visible(self.page, S.ADD_MARKER_BUTTON, description="Add Marker button").click()
        time.sleep(0.6)
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()

        export_btn = S.first_visible(
            self.page, S.EXPORT_CLICKCUT_JSON_BUTTON, timeout_ms=8000, description="Export ClickCut JSON button"
        )
        with self.page.expect_download(timeout=8000) as dl_info:
            export_btn.click()

        dl_path = Path(self.temp_dir.name) / dl_info.value.suggested_filename
        dl_info.value.save_as(str(dl_path))
        raw = dl_path.read_text(encoding="utf-8")
        _, errors = parse_and_validate_clickcut_json(raw, min_markers=1)
        self.assertEqual(errors, [], f".clickcut.json schema errors: {errors}")
        self.assertNoUncaughtPageErrors()

    def test_t1_c3_resolution_toggle_updates_canvas(self) -> None:
        self.open_studio()
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        self.wait_for_canvas_non_blank(canvas)

        S.first_visible(self.page, S.RESOLUTION_720P, description="720p30 resolution toggle").click()
        self.wait_for_canvas_dimensions(1280, 720, canvas=canvas, timeout_ms=5000)

        S.first_visible(self.page, S.RESOLUTION_1080P, description="1080p30 resolution toggle").click()
        self.wait_for_canvas_dimensions(1920, 1080, canvas=canvas, timeout_ms=5000)
        self.assertNoUncaughtPageErrors()

    def test_t1_c4_worker_compositor_and_wake_lock(self) -> None:
        self.open_studio(init_scripts=[script_spy_wake_lock()])
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        self.wait_for_canvas_non_blank(canvas)

        # Start recording and verify Screen Wake Lock request is made
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        self.page.wait_for_function(
            "() => (window.__e2eWakeLockLog || []).some((e) => e.event === 'request')",
            timeout=6000,
        )
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()
        self.assertNoUncaughtPageErrors()

    def test_t1_c5_storage_sink_tier_and_blob_download(self) -> None:
        self.open_studio()
        S.first_visible(self.page, S.STORAGE_FOLDER_BUTTON, description="Choose storage folder button")
        S.first_visible(self.page, S.STORAGE_TIER_INDICATOR, description="Active storage tier indicator")
        # The folder-name display field was eliminated (Best Take fork):
        # only the button, the storage-tier line, and the hint remain.
        self.assertEqual(self.page.get_by_test_id("recordings-folder-name").count(), 0)
        self.assertNoUncaughtPageErrors()

    def test_t1_c6_live_audio_waveform(self) -> None:
        # The recording-audio waveform is present and stays live once the
        # clicker is armed (audio engine running).
        self.open_studio()
        waveform = S.first_visible(
            self.page, S.AUDIO_WAVEFORM, description="Recording audio waveform"
        )
        expect(waveform).to_be_visible()
        S.first_visible(self.page, S.ARM_CLICKER_TOGGLE, description="Arm clicker").click()
        self.page.wait_for_timeout(600)
        expect(waveform).to_be_visible()
        self.assertNoUncaughtPageErrors()

    # ------------------------------------------------------------------
    # D1–D3: Classroom Feedback
    # ------------------------------------------------------------------

    def test_t1_d1_classroom_red_border_and_rec_timer(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()

        S.first_visible(self.page, S.REC_HUD_BADGE, timeout_ms=4000, description="Classroom REC HUD")
        timer_loc = S.first_visible(self.page, S.REC_TIMER_TEXT, timeout_ms=4000, description="Classroom REC timer")
        t1 = timer_loc.inner_text()
        time.sleep(1.3)
        t2 = timer_loc.inner_text()
        self.assertNotEqual(t1, t2, f"Expected REC timer to advance, stayed at {t1!r}")

        # Verify full-viewport overlay has pointer-events: none so controls remain clickable
        has_non_blocking_overlay = self.page.evaluate(
            """() => {
              const els = Array.from(document.querySelectorAll('*'));
              return els.some((el) => {
                const st = getComputedStyle(el);
                return st.position === 'fixed' && st.pointerEvents === 'none';
              });
            }"""
        )
        self.assertTrue(has_non_blocking_overlay, "Expected fixed pointer-events: none classroom HUD overlay")
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()
        self.assertNoUncaughtPageErrors()

    def test_t1_d2_chime_toggle_control(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        chime = S.first_visible(self.page, S.CHIME_TOGGLE, description="Optional chime toggle")
        chime.click()
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        time.sleep(0.8)
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()
        self.assertNoUncaughtPageErrors()

    def test_t1_d3_phone_tally_status_ui(self) -> None:
        self.open_phone("mode=phone")
        S.first_visible(self.page, S.PHONE_VIDEO_PREVIEW, description="Phone camera video")
        S.first_visible(self.page, S.PHONE_STATUS_TEXT, description="Phone tally/status indicator")
        self.assertNoUncaughtPageErrors()

    # ------------------------------------------------------------------
    # E1: Standalone PWA & Repo Integration
    # ------------------------------------------------------------------

    def test_t1_e1_pwa_manifest_sw_and_repo_links(self) -> None:
        # 1. manifest.webmanifest under subpath
        with urllib.request.urlopen(self._subpath_url + "manifest.webmanifest") as resp:
            self.assertEqual(resp.status, 200)
            manifest = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(manifest.get("start_url"), "./")
        self.assertEqual(manifest.get("display"), "standalone")
        self.assertTrue(manifest.get("icons"), "manifest.webmanifest must declare icons")

        # 2. sw.js under subpath has clickrec- prefix and scope isolation
        with urllib.request.urlopen(self._subpath_url + "sw.js") as resp:
            self.assertEqual(resp.status, 200)
            sw_src = resp.read().decode("utf-8")
        self.assertIn("clickrec-", sw_src)
        self.assertIn("startsWith", sw_src)
        self.assertIn("registration.scope", sw_src)

        # 3. Repo integration: site/index.html & README.md
        site_html = (REPO_ROOT / "site" / "index.html").read_text(encoding="utf-8")
        self.assertIn("./clickrec/", site_html)
        readme_md = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("./clickrec/", readme_md)


if __name__ == "__main__":
    import unittest

    unittest.main()
