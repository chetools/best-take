#!/usr/bin/env python3
"""Tests for MP4 stss keyframe extraction and Video Wall I-frame scrubbing."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import web  # noqa: E402
import media  # noqa: E402


def _ffprobe_keyframes(mp4_path: Path) -> list[float]:
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-skip_frame", "nokey",
        "-show_entries", "frame=pts_time",
        "-of", "csv=p=0",
        str(mp4_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    out = []
    for line in proc.stdout.splitlines():
        s = line.strip().rstrip(",")
        if s:
            out.append(round(float(s), 6))
    return out


class IframeScrubbingTests(unittest.TestCase):
    def test_mp4_keyframes_matches_ffprobe_on_original_and_proxy(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg/ffprobe not installed")
        with tempfile.TemporaryDirectory() as td:
            orig = Path(td) / "sample.mp4"
            # 6s @ 10fps with fixed GOP=20 (keyframes at 0.0, 2.0, 4.0) + audio track
            subprocess.run(
                [
                    "ffmpeg", "-y", "-v", "error",
                    "-f", "lavfi", "-i", "testsrc=duration=6:size=320x180:rate=10",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
                    "-c:v", "libx264", "-g", "20", "-keyint_min", "20", "-sc_threshold", "0",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                    str(orig),
                ],
                check=True,
            )
            got = web.mp4_keyframes(orig)
            expected = _ffprobe_keyframes(orig)
            self.assertGreaterEqual(len(expected), 3)
            self.assertEqual(len(got), len(expected))
            for a, b in zip(got, expected):
                self.assertAlmostEqual(a, b, places=2)

            # Verify proxy MP4 parity via make_video_proxy + _proxy_keyframes_for
            proxy_path = media.make_video_proxy(orig, ffmpeg=shutil.which("ffmpeg"))
            self.assertIsNotNone(proxy_path)
            self.assertTrue(proxy_path.exists())
            proxy_got = web._proxy_keyframes_for(orig)
            proxy_expected = _ffprobe_keyframes(proxy_path)
            self.assertGreaterEqual(len(proxy_expected), 1)
            self.assertEqual(len(proxy_got), len(proxy_expected))
            for a, b in zip(proxy_got, proxy_expected):
                self.assertAlmostEqual(a, b, places=2)

    def test_fragmented_corrupt_and_missing_files_fallback_safely(self):
        with tempfile.TemporaryDirectory() as td:
            missing = Path(td) / "does_not_exist.mp4"
            self.assertEqual(media.mp4_keyframes(missing), [])
            self.assertEqual(media.mp4_keyframes(None), [])

            corrupt = Path(td) / "corrupt.mp4"
            corrupt.write_bytes(b"not-a-valid-mp4-container-at-all")
            self.assertEqual(media.mp4_keyframes(corrupt), [])

            if shutil.which("ffmpeg"):
                frag = Path(td) / "frag.mp4"
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-v", "error",
                        "-f", "lavfi", "-i", "testsrc=duration=2:size=160x90:rate=10",
                        "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov",
                        str(frag),
                    ],
                    check=True,
                )
                self.assertEqual(media.mp4_keyframes(frag), [])

    def test_cache_invalidation_when_file_changes(self):
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg not installed")
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "clip.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-y", "-v", "error",
                    "-f", "lavfi", "-i", "testsrc=duration=4:size=160x90:rate=10",
                    "-c:v", "libx264", "-g", "20", "-keyint_min", "20", "-sc_threshold", "0",
                    str(p),
                ],
                check=True,
            )
            kfs1 = media.mp4_keyframes(p)
            self.assertEqual(len(kfs1), 2)

            # Replace file with 6s clip (3 keyframes) and bump mtime
            subprocess.run(
                [
                    "ffmpeg", "-y", "-v", "error",
                    "-f", "lavfi", "-i", "testsrc=duration=6:size=160x90:rate=10",
                    "-c:v", "libx264", "-g", "20", "-keyint_min", "20", "-sc_threshold", "0",
                    str(p),
                ],
                check=True,
            )
            st = p.stat()
            os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
            kfs2 = media.mp4_keyframes(p)
            self.assertEqual(len(kfs2), 3)

    def test_wall_html_scrubbing_js_logic_in_node(self):
        if not shutil.which("node"):
            self.skipTest("node not installed")
        wall_html = (HERE / "templates" / "wall.html").read_text(encoding="utf-8")
        # Extract the helper block from nearestKeyframe through clearScrubState
        start = wall_html.index("function nearestKeyframe(kfs, t){")
        end = wall_html.index("let _SCRUBBING=false;", start)
        helper_js = wall_html[start:end]

        harness = f"""
const assert = require('assert');
let STUDENTS = [
  {{
    id: 's1',
    video_url: '/media/local/s1.mp4',
    video_proxy_url: '/media/local/s1.proxy.mp4',
    video_keyframes: [0, 5, 10, 15, 20],
    video_proxy_keyframes: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20]
  }}
];
let ATT = {{ on: false, rows: [] }};
let zoomId = 's1';
const zvEl = {{ id: 'zv', duration: 20, src: '/media/local/s1.mp4', currentSrc: '/media/local/s1.mp4', seeking: false, currentTime: 0, _listeners: {{}},
  addEventListener(ev, fn){{ (this._listeners[ev]=this._listeners[ev]||[]).push(fn); }},
  emit(ev){{ (this._listeners[ev]||[]).forEach(fn=>fn()); }}
}};
const tileEl = {{ duration: 20, src: '/media/local/s1.proxy.mp4', currentSrc: '/media/local/s1.proxy.mp4', seeking: false, currentTime: 0, _listeners: {{}},
  addEventListener(ev, fn){{ (this._listeners[ev]=this._listeners[ev]||[]).push(fn); }},
  emit(ev){{ (this._listeners[ev]||[]).forEach(fn=>fn()); }}
}};
function $(id){{ return id === 'zv' ? zvEl : null; }}
function tileIdOf(v){{ return v === tileEl ? 's1' : null; }}

{helper_js}

// 1. Binary search snapping
assert.strictEqual(nearestKeyframe([0, 5, 10, 15], 2.4), 0);
assert.strictEqual(nearestKeyframe([0, 5, 10, 15], 2.6), 5);
assert.strictEqual(nearestKeyframe([0, 5, 10, 15], 100), 15);
assert.strictEqual(nearestKeyframe([], 7.3), 7.3);

// 2. Proxy vs original keyframe selection
assert.deepStrictEqual(videoKeyframes(tileEl), STUDENTS[0].video_proxy_keyframes);
assert.deepStrictEqual(videoKeyframes(zvEl), STUDENTS[0].video_keyframes);

// 3. Duplicate keyframe skip + 1-slot seeking/seeked coalescer
let writes = 0;
Object.defineProperty(tileEl, 'currentTime', {{
  get(){{ return this._ct || 0; }},
  set(val){{ this._ct = val; writes++; }}
}});
assignScrubSeek(tileEl, 4.3, true); // snaps to 4
assert.strictEqual(tileEl.currentTime, 4);
assert.strictEqual(writes, 1);
assert.strictEqual(tileEl._kfSettledFrac, 4/20);

assignScrubSeek(tileEl, 4.4, true); // still snaps to 4 -> skipped
assert.strictEqual(writes, 1);

// In-flight seek coalescing
tileEl.seeking = true;
assignScrubSeek(tileEl, 8.1, true);  // queued -> 8
assignScrubSeek(tileEl, 12.2, true); // overwrites pending -> 12
assert.strictEqual(writes, 1);
assert.strictEqual(tileEl._pendingScrubTime, 12);

tileEl.seeking = false;
tileEl.emit('seeked');
assert.strictEqual(tileEl.currentTime, 12);
assert.strictEqual(writes, 2);
assert.strictEqual(tileEl._pendingScrubTime, undefined);

// clearScrubState resets dedup & pending
clearScrubState(tileEl);
assert.strictEqual(tileEl._lastScrubKf, undefined);
console.log('NODE_SCRUB_HARNESS_OK');
"""
        proc = subprocess.run(["node", "-e", harness], capture_output=True, text=True, check=True)
        self.assertIn("NODE_SCRUB_HARNESS_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
