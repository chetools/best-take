#!/usr/bin/env python3
"""Tests for P8 Video Wall filmstrip sprites and fallbacks."""
import json, os, shutil, subprocess, sys, tempfile, threading, unittest, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import audit, web, media, server


class TestWallFilmstripBackend(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="bt_fs_"))
        self.cfg = {"data_dir": str(self.tmp / "data"), "canvas_url": "https://canvas.example.edu"}
        (self.tmp / "data" / "videos").mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_video_sprite_path_and_freshness(self):
        mp4 = self.tmp / "data" / "videos" / "clip1.mp4"
        mp4.write_bytes(b"fake")
        sp = media.video_sprite_path(mp4)
        self.assertEqual(sp.name, "clip1.sprite.jpg")
        self.assertFalse(media._sprite_fresh(mp4))
        self.assertIsNone(media._sprite_info_for(mp4, "/media/local"))
        sp.write_bytes(b"\xff\xd8\xff\xe0jpg")
        os.utime(sp, (mp4.stat().st_atime, mp4.stat().st_mtime + 2))
        self.assertTrue(media._sprite_fresh(mp4))
        info = media._sprite_info_for(mp4, "/media/local")
        self.assertEqual(info["url"], "/media/local/clip1.sprite.jpg")
        self.assertEqual((info["cols"], info["rows"], info["count"]), (6, 6, 36))
        os.utime(sp, (mp4.stat().st_atime, mp4.stat().st_mtime - 10))
        self.assertFalse(media._sprite_fresh(mp4))

    def test_make_video_sprite_with_ffmpeg(self):
        ff = audit.find_ffmpeg() or shutil.which("ffmpeg")
        if not ff:
            self.skipTest("no ffmpeg")
        mp4 = self.tmp / "data" / "videos" / "s.mp4"
        p = subprocess.run([ff, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mp4)], capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        sp = media.make_video_sprite(mp4, ffmpeg=ff)
        self.assertIsNotNone(sp)
        self.assertTrue(sp.exists() and sp.read_bytes().startswith(b"\xff\xd8"))
        fp = shutil.which("ffprobe")
        if fp:
            p2 = subprocess.run([fp, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(sp)], capture_output=True, text=True, timeout=30)
            self.assertEqual(p2.stdout.strip(), "960,540")
        pr = media.video_proxy_path(mp4)
        pr.write_bytes(mp4.read_bytes())
        self.assertIsNone(media.make_video_sprite(pr, ffmpeg=ff))

    def test_refresh_stale_video_removes_sprite(self):
        mp4 = self.tmp / "data" / "videos" / "stale.mp4"
        mp4.write_bytes(b"old")
        sp = media.video_sprite_path(mp4)
        sp.write_bytes(b"\xff\xd8old")
        self.assertTrue(media._refresh_stale_video(self.cfg, mp4))
        self.assertFalse(mp4.exists() or sp.exists())

    def test_demo_students_sprite_and_http_jpeg(self):
        dd = self.tmp / "demo"
        dd.mkdir(parents=True, exist_ok=True)
        vid = dd / "d.mp4"
        vid.write_bytes(b"0000")
        sp = media.video_sprite_path(vid)
        sp.write_bytes(b"\xff\xd8\xff\xd9")
        os.utime(sp, (vid.stat().st_atime, vid.stat().st_mtime + 2))
        (dd / "demo-data.json").write_text(json.dumps([{"id": "demo-1", "name": "Demo", "source": "demo", "video_file": "d.mp4", "duration_s": 12, "integrity": "clean"}]), encoding="utf-8")
        od, oc = web.demo_dir, audit.load_config
        web.demo_dir, audit.load_config = (lambda c: dd), (lambda: dict(self.cfg))
        try:
            self.assertEqual(web.load_demo_students(self.cfg)[0]["video_sprite"]["url"], "/media/demo/d.sprite.jpg")
            h = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
            threading.Thread(target=h.serve_forever, daemon=True).start()
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{h.server_address[1]}/media/demo/d.sprite.jpg", timeout=5) as r:
                    self.assertEqual((r.status, r.headers.get("content-type"), r.read()), (200, "image/jpeg", b"\xff\xd8\xff\xd9"))
            finally:
                h.shutdown(); h.server_close()
        finally:
            web.demo_dir, audit.load_config = od, oc


class TestWallFilmstripFrontendJS(unittest.TestCase):
    def test_filmstrip_and_fallback_logic_in_node(self):
        if not shutil.which("node"):
            self.skipTest("no node")
        h = (HERE / "templates" / "wall.html").read_text(encoding="utf-8")
        js = h[h.index("function ytIdFromUrl(url){"):h.index("const WALLSEEK=seekGate(")]
        harness = f"""
const assert=require('assert');
const mkCL=()=>{{const s=new Set();return{{add(...x){{x.forEach(v=>s.add(v));}},remove(...x){{x.forEach(v=>s.delete(v));}},contains(v){{return s.has(v);}}}};}};
const mkF=()=>{{let t=null;return{{classList:mkCL(),style:{{}},dataset:{{}},querySelector(q){{return q==='.scrub-ts'?t:null;}},appendChild(e){{t=e;}}}};}};
const document={{createElement(t){{return{{tagName:t,className:'',textContent:''}};}}}};
const F={{s1:mkF(),s2:mkF(),s3:mkF(),zv:mkF()}};
const D={{scrub:{{value:0}},pctlabel:{{textContent:''}},zseek:{{value:0}},ztime:{{textContent:''}},zfilm:F.zv,zv:{{id:'zv',duration:20}},pct_s1:{{textContent:''}},pct_s2:{{textContent:''}},pct_s3:{{textContent:''}}}};
const $=id=>D[id]||null;
const fmt=s=>{{const n=Math.max(0,Math.round(s||0));return Math.floor(n/60)+':'+String(n%60).padStart(2,'0');}};
let STUDENTS=[{{id:'s1',duration_s:20,video_sprite:{{url:'/media/demo/s1.sprite.jpg',cols:6,rows:6,count:36,w:160,h:90}},youtube:null}},{{id:'s2',duration_s:30,video_sprite:null,youtube:'https://www.youtube.com/watch?v=dQw4w9WgXcQ'}},{{id:'s3',duration_s:15,video_sprite:null,youtube:null}}];
let ATT={{on:false,rows:[]}},zoomId='s1';
const mkV=(id,d)=>({{id:'',_tid:id,duration:d,closest(q){{return q==='.tile-media'?{{querySelector(s){{return s==='.scrub-film'?F[id]:null;}}}}:null;}}}});
const vs=[mkV('s1',20),mkV('s2',30),mkV('s3',15)],vids=()=>vs,tileIdOf=v=>v._tid||null;
{js}
assert.strictEqual(ytIdFromUrl('https://youtu.be/abcDEF12345?t=5'),'abcDEF12345');
const c=[],g=seekGate((f,s)=>c.push({{f,s}}),()=>vids().forEach(hideFilmstrip),previewWallScrub);
g.push(0.5);assert.strictEqual(c.length,0);assert.strictEqual(F.s1.dataset.mode,'sprite');assert.strictEqual(F.s1.style.backgroundSize,'600% 600%');
assert.strictEqual(F.s2.dataset.mode,'youtube');assert.ok(F.s2.style.backgroundImage.includes('/vi/dQw4w9WgXcQ/2.jpg'));
assert.strictEqual(F.s3.dataset.mode,'release');
g.push(0.85);assert.ok(F.s2.style.backgroundImage.includes('/vi/dQw4w9WgXcQ/3.jpg'));
g.flush();assert.deepStrictEqual(c,[{{f:0.85,s:false}}]);assert.strictEqual(F.s1.classList.contains('on'),false);
const zc=[],zg=seekGate((f,s)=>zc.push({{f,s}}),()=>hideFilmstrip(D.zv),previewZoomScrub);
zg.push(0.25);assert.strictEqual(zc.length,0);assert.strictEqual(F.zv.dataset.mode,'sprite');
zg.flush();assert.deepStrictEqual(zc,[{{f:0.25,s:false}}]);
console.log('NODE_FILMSTRIP_OK');
"""
        p = subprocess.run(["node", "-e", harness], capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr + p.stdout)
        self.assertIn("NODE_FILMSTRIP_OK", p.stdout)

if __name__ == "__main__":
    unittest.main()
