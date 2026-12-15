"""Offline self-check suite for the ClickRec E2E harness.

Runs without requiring clickrec/dist/ to exist. Verifies:
1. SubpathStaticServer serves both '/' and '/antigravity/clickrec/' with accurate
   MIME types and Cache-Control: no-store.
2. launch_chromium() launches headless Chromium with fake media flags and
   navigator.mediaDevices.getUserMedia({ video: true, audio: true }) returns
   active video + audio tracks on http://127.0.0.1.
3. script_deny_media_permission() rejects getUserMedia with NotAllowedError and
   script_spy_audio_constraints() captures echoCancellation/noiseSuppression/autoGainControl: false.
4. script_mock_display_media(reject=False) returns a live stream whose
   window.__e2eStopDisplayTrack() fires both track.onended and addEventListener('ended')
   exactly once (and is idempotent on repeat calls), while reject=True rejects with NotAllowedError.
5. clickcut_schema.validate_clickcut_session() accepts valid 0-, 1-, and 3-marker v1
   sessions and rejects schema violations and bool-as-int edge cases.
6. generate_clicker_wav() creates a valid RIFF WAVE file.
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

import copy  # noqa: E402
import tempfile  # noqa: E402
import unittest  # noqa: E402
import urllib.request  # noqa: E402
import wave  # noqa: E402

from playwright.sync_api import sync_playwright  # noqa: E402

from e2e.clickcut_schema import validate_clickcut_session  # noqa: E402
from e2e.harness import (  # noqa: E402
    SubpathStaticServer,
    generate_clicker_wav,
    launch_chromium,
    script_deny_media_permission,
    script_mock_display_media,
    script_spy_audio_constraints,
)


def _sample_session(markers: list[dict], segments: list[dict]) -> dict:
    return {
        "version": 1,
        "savedAt": 1733350000000,
        "sortMode": "obs_filename",
        "trimApplied": False,
        "settings": {
            "segmentRule": "alternating",
            "paddingMode": "symmetric-all",
            "globalClickPaddingSec": 0.25,
            "preClickPaddingSec": 0.25,
            "postClickPaddingSec": 0.25,
            "defaultHpfCutoffHz": 5000,
            "defaultAudioTrackIndex": 0,
        },
        "takes": [
            {
                "filename": "lecture-001.webm",
                "fileSize": 102400,
                "selectedAudioTrackIndex": 0,
                "sensitivity": 0.5,
                "hpfCutoffHz": 5000,
                "clickPaddingSec": 0.25,
                "markers": markers,
                "segments": segments,
            }
        ],
    }


class TestHarnessSelfCheck(unittest.TestCase):
    """Verify static server, Chromium fake media, init scripts, WAV generator, and ClickCut schema."""

    def test_subpath_static_server_mime_types_and_mounts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clickrec-selfcheck-") as tmp:
            dist = Path(tmp) / "dist"
            dist.mkdir()
            (dist / "index.html").write_text("<!doctype html><h1>OK</h1>", encoding="utf-8")
            (dist / "app.js").write_text("console.log('ok');", encoding="utf-8")
            (dist / "icon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
            (dist / "manifest.webmanifest").write_text('{"name":"ClickRec","start_url":"./"}', encoding="utf-8")

            with SubpathStaticServer(dist, site_dir=None) as server:
                for prefix in (server.base_url + "/", server.subpath_url):
                    with urllib.request.urlopen(prefix + "manifest.webmanifest") as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertIn("application/manifest+json", resp.headers.get("Content-Type", ""))
                        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")
                    with urllib.request.urlopen(prefix + "app.js") as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertIn("text/javascript", resp.headers.get("Content-Type", ""))
                    with urllib.request.urlopen(prefix + "icon.svg") as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertIn("image/svg+xml", resp.headers.get("Content-Type", ""))

    def test_chromium_fake_media_and_init_scripts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clickrec-selfcheck-browser-") as tmp:
            dist = Path(tmp) / "dist"
            dist.mkdir()
            (dist / "index.html").write_text(
                "<!doctype html><html><body><div id='root'>ready</div></body></html>",
                encoding="utf-8",
            )

            with SubpathStaticServer(dist, site_dir=None) as server:
                with sync_playwright() as pw:
                    browser = launch_chromium(pw, fake_media=True, headed=False)
                    try:
                        # 1. Fake media + audio constraint spy
                        ctx1 = browser.new_context()
                        page1 = ctx1.new_page()
                        page1.add_init_script(script_spy_audio_constraints())
                        page1.goto(server.base_url + "/", wait_until="domcontentloaded")
                        media_info = page1.evaluate(
                            """async () => {
                              const stream = await navigator.mediaDevices.getUserMedia({
                                video: true,
                                audio: {
                                  echoCancellation: false,
                                  noiseSuppression: false,
                                  autoGainControl: false,
                                },
                              });
                              const vTracks = stream.getVideoTracks().map((t) => t.readyState);
                              const aTracks = stream.getAudioTracks().map((t) => t.readyState);
                              stream.getTracks().forEach((t) => t.stop());
                              return {
                                secure: window.isSecureContext,
                                vTracks,
                                aTracks,
                                spied: window.__e2eAudioConstraints,
                              };
                            }"""
                        )
                        self.assertTrue(media_info["secure"])
                        self.assertEqual(media_info["vTracks"], ["live"])
                        self.assertEqual(media_info["aTracks"], ["live"])
                        self.assertEqual(len(media_info["spied"]), 1)
                        self.assertIs(media_info["spied"][0]["echoCancellation"], False)
                        self.assertIs(media_info["spied"][0]["noiseSuppression"], False)
                        self.assertIs(media_info["spied"][0]["autoGainControl"], False)
                        ctx1.close()

                        # 2. Permission-denied init script
                        ctx2 = browser.new_context()
                        page2 = ctx2.new_page()
                        page2.add_init_script(script_deny_media_permission("NotAllowedError"))
                        page2.goto(server.base_url + "/", wait_until="domcontentloaded")
                        err_name = page2.evaluate(
                            """async () => {
                              try {
                                await navigator.mediaDevices.getUserMedia({ video: true });
                                return 'NONE';
                              } catch (err) {
                                return err.name;
                              }
                            }"""
                        )
                        self.assertEqual(err_name, "NotAllowedError")
                        ctx2.close()
                    finally:
                        browser.close()

    def test_mock_display_media_single_fire_onended(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clickrec-selfcheck-display-") as tmp:
            dist = Path(tmp) / "dist"
            dist.mkdir()
            (dist / "index.html").write_text(
                "<!doctype html><html><body><div id='root'>ready</div></body></html>",
                encoding="utf-8",
            )

            with SubpathStaticServer(dist, site_dir=None) as server:
                with sync_playwright() as pw:
                    browser = launch_chromium(pw, fake_media=True, headed=False)
                    try:
                        # 1. reject=False: live stream -> stop fires onended & addEventListener once each, idempotent
                        ctx1 = browser.new_context()
                        try:
                            page1 = ctx1.new_page()
                            page1.add_init_script(script_mock_display_media(reject=False))
                            page1.goto(server.base_url + "/", wait_until="domcontentloaded")
                            result = page1.evaluate(
                                """async () => {
                                  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
                                  const tracks = stream.getVideoTracks();
                                  const track = tracks[0];
                                  const activeBefore = stream.active;
                                  const stateBefore = track ? track.readyState : null;
                                  const flagBefore = window.__e2eDisplayTrackActive;

                                  let onendedCount = 0;
                                  let listenerCount = 0;
                                  track.onended = () => { onendedCount += 1; };
                                  track.addEventListener('ended', () => { listenerCount += 1; });

                                  window.__e2eStopDisplayTrack();
                                  const activeAfterFirst = stream.active;
                                  const stateAfterFirst = track.readyState;
                                  const flagAfterFirst = window.__e2eDisplayTrackActive;
                                  const onendedAfterFirst = onendedCount;
                                  const listenerAfterFirst = listenerCount;

                                  // Second stop must be safely idempotent (no duplicate ended events)
                                  window.__e2eStopDisplayTrack();
                                  return {
                                    trackCount: tracks.length,
                                    activeBefore,
                                    stateBefore,
                                    flagBefore,
                                    activeAfterFirst,
                                    stateAfterFirst,
                                    flagAfterFirst,
                                    onendedAfterFirst,
                                    listenerAfterFirst,
                                    onendedAfterSecond: onendedCount,
                                    listenerAfterSecond: listenerCount,
                                  };
                                }"""
                            )
                            self.assertEqual(result["trackCount"], 1)
                            self.assertIs(result["activeBefore"], True)
                            self.assertEqual(result["stateBefore"], "live")
                            self.assertIs(result["flagBefore"], True)
                            self.assertIs(result["activeAfterFirst"], False)
                            self.assertEqual(result["stateAfterFirst"], "ended")
                            self.assertIs(result["flagAfterFirst"], False)
                            self.assertEqual(result["onendedAfterFirst"], 1)
                            self.assertEqual(result["listenerAfterFirst"], 1)
                            self.assertEqual(result["onendedAfterSecond"], 1)
                            self.assertEqual(result["listenerAfterSecond"], 1)
                        finally:
                            ctx1.close()

                        # 2. reject=True: getDisplayMedia rejects with NotAllowedError
                        ctx2 = browser.new_context()
                        try:
                            page2 = ctx2.new_page()
                            page2.add_init_script(script_mock_display_media(reject=True))
                            page2.goto(server.base_url + "/", wait_until="domcontentloaded")
                            err_name = page2.evaluate(
                                """async () => {
                                  try {
                                    await navigator.mediaDevices.getDisplayMedia({ video: true });
                                    return 'NONE';
                                  } catch (err) {
                                    return err.name;
                                  }
                                }"""
                            )
                            self.assertEqual(err_name, "NotAllowedError")
                        finally:
                            ctx2.close()
                    finally:
                        browser.close()

    def test_clickcut_schema_valid_0_1_and_3_markers(self) -> None:
        # 0 markers -> 1 unexcluded middle segment
        s0 = _sample_session(
            markers=[],
            segments=[
                {"id": "seg-0", "start": 0.0, "end": 10.0, "role": "middle", "excluded": False},
            ],
        )
        self.assertEqual(
            validate_clickcut_session(s0, expected_filename="lecture-001.webm", min_markers=0),
            [],
        )

        # 1 marker -> 2 segments (bookend-start excluded, middle kept)
        s1 = _sample_session(
            markers=[{"id": "m-1", "time": 2.5, "source": "auto", "crestFactor": 8.2, "peak": 0.6}],
            segments=[
                {"id": "seg-0", "start": 0.0, "end": 2.5, "role": "bookend-start", "excluded": True},
                {"id": "seg-1", "start": 2.5, "end": 10.0, "role": "middle", "excluded": False},
            ],
        )
        self.assertEqual(validate_clickcut_session(s1, min_markers=1), [])

        # 3 markers -> 4 segments (bookend-start excl, middle kept, middle excl, bookend-end excl)
        s3 = _sample_session(
            markers=[
                {"id": "m-1", "time": 1.0, "source": "auto"},
                {"id": "m-2", "time": 4.0, "source": "manual"},
                {"id": "m-3", "time": 7.5, "source": "auto"},
            ],
            segments=[
                {"id": "seg-0", "start": 0.0, "end": 1.0, "role": "bookend-start", "excluded": True},
                {"id": "seg-1", "start": 1.0, "end": 4.0, "role": "middle", "excluded": False},
                {"id": "seg-2", "start": 4.0, "end": 7.5, "role": "middle", "excluded": True},
                {"id": "seg-3", "start": 7.5, "end": 10.0, "role": "bookend-end", "excluded": True},
            ],
        )
        self.assertEqual(validate_clickcut_session(s3, min_markers=3), [])

    def test_clickcut_schema_rejects_violations_and_bool_as_int(self) -> None:
        base = _sample_session(
            markers=[
                {"id": "m-1", "time": 1.0, "source": "auto"},
                {"id": "m-2", "time": 3.0, "source": "auto"},
            ],
            segments=[
                {"id": "seg-0", "start": 0.0, "end": 1.0, "role": "bookend-start", "excluded": True},
                {"id": "seg-1", "start": 1.0, "end": 3.0, "role": "middle", "excluded": False},
                {"id": "seg-2", "start": 3.0, "end": 8.0, "role": "bookend-end", "excluded": True},
            ],
        )

        # Bool-as-int version (True == 1 in Python, must be rejected!)
        bad_bool_ver = copy.deepcopy(base)
        bad_bool_ver["version"] = True
        self.assertTrue(validate_clickcut_session(bad_bool_ver))

        # Invalid version 2
        bad_ver = copy.deepcopy(base)
        bad_ver["version"] = 2
        self.assertTrue(validate_clickcut_session(bad_ver))

        # Empty segments
        bad_empty_seg = copy.deepcopy(base)
        bad_empty_seg["takes"][0]["segments"] = []
        self.assertTrue(validate_clickcut_session(bad_empty_seg))

        # Wrong segmentRule
        bad_rule = copy.deepcopy(base)
        bad_rule["settings"]["segmentRule"] = "bookends"
        self.assertTrue(validate_clickcut_session(bad_rule))

        # Non-positive fileSize & bool fileSize
        bad_size = copy.deepcopy(base)
        bad_size["takes"][0]["fileSize"] = 0
        self.assertTrue(validate_clickcut_session(bad_size))

        bad_bool_size = copy.deepcopy(base)
        bad_bool_size["takes"][0]["fileSize"] = True
        self.assertTrue(validate_clickcut_session(bad_bool_size))

        # Non-monotonic markers
        bad_order = copy.deepcopy(base)
        bad_order["takes"][0]["markers"][1]["time"] = 0.5
        self.assertTrue(validate_clickcut_session(bad_order))

    def test_generate_clicker_wav_creates_valid_riff_wave(self) -> None:
        with tempfile.TemporaryDirectory(prefix="clickrec-wav-") as tmp:
            wav_path = generate_clicker_wav(
                Path(tmp) / "clicker.wav",
                duration_sec=1.5,
                click_times_sec=(0.4, 1.0),
                sample_rate=48000,
                freq_hz=5500.0,
            )
            self.assertTrue(wav_path.is_file())
            raw = wav_path.read_bytes()
            self.assertEqual(raw[:4], b"RIFF")
            self.assertEqual(raw[8:12], b"WAVE")
            with wave.open(str(wav_path), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getsampwidth(), 2)
                self.assertEqual(wf.getframerate(), 48000)
                self.assertEqual(wf.getnframes(), 72000)


if __name__ == "__main__":
    unittest.main()
