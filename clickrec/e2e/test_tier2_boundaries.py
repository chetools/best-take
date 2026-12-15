"""Tier 2 E2E Tests: Boundary, negative, and corner cases.

Tests graceful degradation, input validation, rapid state transitions,
storage corruption recovery, recording locks, and SW sibling cache isolation.
"""

from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path

_E2E_DIR = str(Path(__file__).resolve().parent)
_CLICKREC_DIR = str(Path(__file__).resolve().parents[1])
if _E2E_DIR in sys.path:
    sys.path.remove(_E2E_DIR)
    sys.path.append(_E2E_DIR)
if _CLICKREC_DIR not in sys.path:
    sys.path.insert(0, _CLICKREC_DIR)

from playwright.sync_api import expect  # noqa: E402

from e2e import selectors as S  # noqa: E402
from e2e.clickcut_schema import parse_and_validate_clickcut_json  # noqa: E402
from e2e.harness import (  # noqa: E402
    SUBPATH_PREFIX,
    ClickRecTestCase,
    script_abort_directory_picker,
    script_deny_media_permission,
    script_empty_media_devices,
    script_two_fake_cameras,
)


class TestTier2Boundaries(ClickRecTestCase):
    """Tier 2: Boundary, negative, and error-recovery E2E tests."""

    def test_t2_permission_denied_graceful_ux(self) -> None:
        self.open_studio(init_scripts=[script_deny_media_permission("NotAllowedError")])
        S.first_visible(self.page, S.STUDIO_HEADING, description="Studio heading")
        S.first_visible(
            self.page, S.PERMISSION_ERROR_TEXT, timeout_ms=6000, description="Permission denied message"
        )
        self.assertNoUncaughtPageErrors()

    def test_t2_missing_device_graceful_ux(self) -> None:
        self.open_studio(init_scripts=[script_empty_media_devices()])
        S.first_visible(self.page, S.STUDIO_HEADING, description="Studio heading")
        S.first_visible(
            self.page, S.PERMISSION_ERROR_TEXT, timeout_ms=6000, description="Missing device error message"
        )
        self.assertNoUncaughtPageErrors()

    def test_t2_rapid_preset_and_mode_toggles(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()

        presets = [
            S.first_visible(self.page, S.PIP_PRESET_BOTTOM_RIGHT, description="Bottom-Right preset"),
            S.first_visible(self.page, S.PIP_PRESET_SWAP, description="Swap preset"),
            S.first_visible(self.page, S.PIP_PRESET_MAIN_ONLY, description="Main Only preset"),
            S.first_visible(self.page, S.PIP_PRESET_SIDE_BY_SIDE, description="Side-by-Side preset"),
        ]
        single_btn = S.first_visible(self.page, S.TRIGGER_SINGLE_CLICK, description="Single-Click mode")
        double_btn = S.first_visible(self.page, S.TRIGGER_DOUBLE_CLICK, description="Double-Click mode")
        clip_btn = S.first_visible(self.page, S.MODE_CLIP_PER_CLICK, description="Clip-per-Click mode")
        cont_btn = S.first_visible(self.page, S.MODE_CONTINUOUS, description="Continuous mode")

        for _ in range(3):
            for btn in presets:
                btn.click()
            double_btn.click()
            single_btn.click()
            cont_btn.click()
            clip_btn.click()

        self.wait_for_canvas_non_blank()
        self.assertNoUncaughtPageErrors()

    def test_t2_freeform_pip_clamping_and_corrupt_storage(self) -> None:
        # 1. Malformed JSON in clickrec:pip-layout:v1 recovers cleanly without crash
        self.seed_local_storage("clickrec:pip-layout:v1", "{bad-json")
        self.open_studio()
        self.wait_for_canvas_non_blank()
        self.assertNoUncaughtPageErrors()

        # 2. Out-of-bounds freeformRect is clamped into [0, 1]
        oob_page = self.new_page()
        oob_payload = json.dumps(
            {
                "preset": "bottom-right",
                "freeformEnabled": True,
                "freeformRect": {"x": 2.5, "y": -0.5, "w": 5.0, "h": 0.01},
            }
        )
        self.seed_local_storage("clickrec:pip-layout:v1", oob_payload, page=oob_page)
        self.open_studio(page=oob_page)
        self.wait_for_canvas_non_blank(page=oob_page)

        # Trigger a layout save via freeform toggle off/on to observe clamped storage
        toggle = S.first_visible(oob_page, S.FREEFORM_PIP_TOGGLE, description="Freeform PiP toggle")
        toggle.click()
        toggle.click()
        saved = json.loads(self.read_local_storage("clickrec:pip-layout:v1", page=oob_page) or "{}")
        rect = saved.get("freeformRect", {})
        self.assertGreaterEqual(rect.get("x", -1), 0.0)
        self.assertGreaterEqual(rect.get("y", -1), 0.0)
        self.assertGreater(rect.get("w", 0), 0.0)
        self.assertGreater(rect.get("h", 0), 0.0)
        self.assertLessEqual(rect.get("x", 1) + rect.get("w", 1), 1.001)
        self.assertLessEqual(rect.get("y", 1) + rect.get("h", 1), 1.001)
        self.assertNoUncaughtPageErrors()

    def test_t2_query_string_edge_cases(self) -> None:
        # 1. ?mode=phone&peer=test123
        self.open_phone("mode=phone&peer=test123")
        S.first_visible(self.page, S.PHONE_VIDEO_PREVIEW, description="Phone video preview")
        S.first_visible(self.page, S.PHONE_STATUS_TEXT, description="Phone status text")

        # 2. ?mode=phone&peer= (empty peer)
        p2 = self.new_page()
        self.open_phone("mode=phone&peer=", page=p2)
        S.first_visible(p2, S.PHONE_VIDEO_PREVIEW, description="Phone video with empty peer")

        # 3. ?mode=unknown falls back to Desktop Studio
        p3 = self.new_page()
        self.open_studio("mode=unknown", page=p3)
        S.first_visible(p3, S.STUDIO_HEADING, description="Studio fallback heading")
        self.assertNoUncaughtPageErrors()

    def test_t2_resolution_locked_while_recording(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        res_720 = S.first_visible(self.page, S.RESOLUTION_720P, description="720p toggle")
        res_1080 = S.first_visible(self.page, S.RESOLUTION_1080P, description="1080p toggle")

        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        S.first_visible(self.page, S.REC_HUD_BADGE, timeout_ms=4000, description="REC HUD badge")

        expect(res_720).to_be_disabled(timeout=3000)
        expect(res_1080).to_be_disabled(timeout=3000)

        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()
        expect(res_720).to_be_enabled(timeout=5000)
        self.assertNoUncaughtPageErrors()

    def test_t2_pause_resume_button_spacebar_and_waveform_always_visible(self) -> None:
        """Waveform is present before recording; Pause button freezes the REC
        timer with an amber PAUSED state; Space bar toggles pause/resume."""
        self.open_studio()
        self.wait_for_canvas_non_blank()

        # Item 1: the waveform is rendered even though nothing is recording.
        S.first_visible(self.page, S.AUDIO_WAVEFORM, description="Audio waveform (idle)")

        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        timer = S.first_visible(self.page, S.REC_TIMER_TEXT, timeout_ms=4000, description="REC timer")
        time.sleep(1.2)

        pause_btn = S.first_visible(self.page, S.PAUSE_RECORDING_BUTTON, description="Pause button")
        self.assertIn("Pause", pause_btn.inner_text())
        pause_btn.click()

        S.first_visible(self.page, S.PAUSED_INDICATOR, timeout_ms=4000, description="PAUSED indicator")
        pause_btn = S.first_visible(self.page, S.PAUSE_RECORDING_BUTTON, description="Resume button")
        self.assertIn("Resume", pause_btn.inner_text())
        frozen_1 = timer.inner_text()
        time.sleep(1.3)
        frozen_2 = timer.inner_text()
        self.assertEqual(frozen_1, frozen_2, "REC timer must freeze while paused")

        # Space bar (focus on the preview canvas, not a button) resumes.
        canvas = S.first_visible(self.page, S.COMPOSITOR_CANVAS, description="PiP compositor canvas")
        canvas.click(position={"x": 40, "y": 40})
        self.page.keyboard.press("Space")
        expect(self.page.get_by_test_id("paused-indicator")).to_be_hidden(timeout=4000)
        resumed_1 = timer.inner_text()
        time.sleep(1.25)
        resumed_2 = timer.inner_text()
        self.assertNotEqual(resumed_1, resumed_2, "REC timer must advance again after Space resume")

        # Space again pauses; the button then resumes; stop saves the clip.
        self.page.keyboard.press("Space")
        S.first_visible(self.page, S.PAUSED_INDICATOR, timeout_ms=4000, description="PAUSED indicator after Space")
        S.first_visible(self.page, S.PAUSE_RECORDING_BUTTON, description="Resume button").click()
        expect(self.page.get_by_test_id("paused-indicator")).to_be_hidden(timeout=4000)
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()
        expect(self.page.get_by_text(re.compile(r"clip-001\.(mp4|webm)", re.I)).first).to_be_visible(timeout=8000)
        self.assertNoUncaughtPageErrors()

    def test_t2_continuous_zero_markers_still_has_segment(self) -> None:
        self.open_studio()
        self.wait_for_canvas_non_blank()
        S.first_visible(self.page, S.MODE_CONTINUOUS, description="Continuous mode").click()
        S.first_visible(self.page, S.START_RECORDING_BUTTON, description="Start Recording button").click()
        time.sleep(1.2)
        S.first_visible(self.page, S.STOP_RECORDING_BUTTON, description="Stop Recording button").click()

        export_btn = S.first_visible(
            self.page, S.EXPORT_CLICKCUT_JSON_BUTTON, timeout_ms=8000, description="Export ClickCut JSON button"
        )
        with self.page.expect_download(timeout=8000) as dl_info:
            export_btn.click()

        dl_path = Path(self.temp_dir.name) / dl_info.value.suggested_filename
        dl_info.value.save_as(str(dl_path))
        parsed, errors = parse_and_validate_clickcut_json(dl_path.read_text(encoding="utf-8"), min_markers=0)
        self.assertEqual(errors, [], f"0-marker .clickcut.json schema errors: {errors}")
        assert parsed is not None
        self.assertEqual(len(parsed["takes"][0]["markers"]), 0)
        self.assertEqual(len(parsed["takes"][0]["segments"]), 1)
        self.assertEqual(parsed["takes"][0]["segments"][0]["role"], "middle")
        self.assertIs(parsed["takes"][0]["segments"][0]["excluded"], False)
        self.assertNoUncaughtPageErrors()

    def test_t2_storage_picker_cancel_fallback(self) -> None:
        self.open_studio(init_scripts=[script_abort_directory_picker()])
        pick_btn = S.first_visible(self.page, S.STORAGE_FOLDER_BUTTON, description="Choose storage folder button")
        pick_btn.click()

        self.page.wait_for_function("() => window.__e2eDirectoryPickerCalls >= 1", timeout=4000)
        S.first_visible(self.page, S.STORAGE_TIER_INDICATOR, description="Fallback storage tier indicator")
        self.assertNoUncaughtPageErrors()

    def test_t2_duplicate_second_camera_warning(self) -> None:
        self.open_studio(init_scripts=[script_two_fake_cameras()])
        main_select = S.first_visible(self.page, S.MAIN_CAMERA_SELECT, description="Main camera selector")
        main_options = self.wait_for_select_options(main_select, min_options=2, timeout_ms=5000)
        main_val = main_select.input_value()
        if not main_val:
            main_val = main_options[0]
            main_select.select_option(value=main_val)

        S.first_visible(self.page, S.SOURCE_LOCAL_CAM_TAB, description="2nd local camera tab").click()
        second_select = S.first_visible(self.page, S.SECOND_CAMERA_SELECT, description="2nd camera selector")
        self.wait_for_select_options(second_select, min_options=2, timeout_ms=5000)
        second_select.select_option(value=main_val)

        S.first_visible(
            self.page, S.DUPLICATE_CAMERA_WARNING, timeout_ms=4000, description="Duplicate camera warning"
        )
        self.assertNoUncaughtPageErrors()

    def test_t2_calibration_cancel_mid_capture(self) -> None:
        self.open_studio()
        S.first_visible(self.page, S.CALIBRATE_BUTTON, description="Calibrate button").click()
        dialog = S.first_visible(self.page, S.DIALOG, description="Calibration dialog")
        start_btn = S.any_visible(self.page, S.CALIBRATION_START_BUTTON, timeout_ms=2000)
        if start_btn is not None:
            start_btn.click()

        time.sleep(0.5)
        S.first_visible(self.page, S.CALIBRATION_CANCEL_BUTTON, description="Cancel calibration button").click()
        expect(dialog).to_be_hidden(timeout=4000)
        self.assertNoUncaughtPageErrors()

    def test_t2_sw_preserves_sibling_clickcut_cache(self) -> None:
        sentinel_path = "/antigravity/clickcut/sentinel.txt"
        sentinel_body = "clickcut-sentinel-ok"
        # 1. Seed sibling clickcut-v1 cache + sentinel BEFORE ClickRec SW registers/activates
        self.seed_sibling_cache_before_clickrec_sw("clickcut-v1", sentinel_path, sentinel_body)

        # 2. Load /antigravity/clickrec/, wait for ./sw.js activation, and reload under SW control
        self.open_studio(subpath=True)
        self.page.evaluate(
            """async () => {
              await navigator.serviceWorker.register('./sw.js');
              await navigator.serviceWorker.ready;
            }"""
        )
        self.page.reload(wait_until="domcontentloaded")

        # 3. Verify ClickRec SW created clickrec-* cache while leaving clickcut-v1 + sentinel intact
        cache_result = self.page.evaluate(
            """async ([path]) => {
              const reg = await navigator.serviceWorker.ready;
              const keys = await caches.keys();
              let sentinelText = null;
              if (keys.includes('clickcut-v1')) {
                const c = await caches.open('clickcut-v1');
                const resp = await c.match(new Request(path));
                sentinelText = resp ? await resp.text() : null;
              }
              return { scope: reg.scope, keys, sentinelText };
            }""",
            [sentinel_path],
        )
        self.assertTrue(
            cache_result["scope"].endswith(f"{SUBPATH_PREFIX}/"),
            f"Expected SW scope to end with '{SUBPATH_PREFIX}/', got {cache_result['scope']!r}",
        )
        self.assertIn("clickcut-v1", cache_result["keys"], "ClickRec SW must NOT delete sibling clickcut-v1 cache")
        self.assertEqual(
            cache_result["sentinelText"],
            sentinel_body,
            "ClickRec SW must preserve sentinel entry inside sibling clickcut-v1 cache",
        )
        self.assertTrue(
            any(k.startswith("clickrec-") for k in cache_result["keys"]),
            f"Expected clickrec-* cache to be created, got: {cache_result['keys']}",
        )
        self.assertNoUncaughtPageErrors()


if __name__ == "__main__":
    import unittest

    unittest.main()
