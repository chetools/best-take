#!/usr/bin/env python3
"""Tests for P21 single-student pause and P22 wall Play/Pause toggle."""
import re
import shutil
import subprocess
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
WALL = (HERE / "templates" / "wall.html").read_text(encoding="utf-8")


def js_slice(start, end):
    return WALL[WALL.index(start):WALL.index(end)]


class TestWallPlaybackControlsStatic(unittest.TestCase):
    def test_one_toggle_button_with_fixed_width_and_colours(self):
        self.assertEqual(WALL.count('id="playpause"'), 1)
        self.assertNotIn('id="playall"', WALL)
        self.assertNotIn('id="pauseall"', WALL)
        self.assertIn("#playpause{min-width:104px", WALL)
        self.assertIn("#playpause.is-play{background:#16A34A}", WALL)
        self.assertIn("#playpause.is-pause{background:#D97706}", WALL)
        self.assertIn("<span>Play</span>", WALL)
        self.assertIn("<span>Pause</span>", WALL)

    def test_pause_paths_and_timer_guards(self):
        # Every single-student pause or play control routes through
        # the shared paths that record the teacher's choice.
        self.assertIn('$("zplay").onclick=toggleZoom;', WALL)
        self.assertIn('$("zv").addEventListener("click",toggleZoom);', WALL)
        self.assertIn('if(e.code==="Space"){ e.preventDefault(); toggleZoom(); }', WALL)
        self.assertIn("pauseZoom(); zv.currentTime+=1/ZFPS", WALL)
        self.assertIn("pauseZoom(); zv.currentTime-=1/ZFPS", WALL)
        # The periodic check leaves a teacher-paused video alone,
        # and the wall position sync does not run in that view.
        self.assertIn("if(!userPaused){ const zv=$(\"zv\");", WALL)
        self.assertIn(
            "function loop(){ if(zoomId){ syncZoomTranscript(); syncZBar(); }"
            " else { updateMaster(); syncHoverTranscript(); }",
            WALL,
        )
        # Recovery and deferred play honour the recorded choice.
        self.assertIn('if(v===$("zv") && userPaused){ v._wantPlay=false;', WALL)
        self.assertGreaterEqual(WALL.count('!(v===$("zv") && userPaused)'), 4)

    def test_no_em_dash_in_new_button_copy(self):
        button = re.search(r'<button type="button" id="playpause".*?</button>', WALL)
        self.assertIsNotNone(button)
        self.assertNotIn("—", button.group(0))


class TestWallPlaybackControlsNode(unittest.TestCase):
    def test_pause_holds_and_toggle_mixed_state(self):
        if not shutil.which("node"):
            self.skipTest("no node")
        play_after_seek = js_slice("function playAfterSeek(v){", "function nearestKeyframe")
        seek_zoom = js_slice("function seekZoomFrac(f,scrub){", "function ytIdFromUrl")
        preview_and_gate = js_slice("function previewZoomScrub(f){", "const WALLSEEK=seekGate(")
        helpers = js_slice("function pauseZoom(){", "// The speed is desired state")
        harness = f"""
const assert=require('assert');
let userPaused=false;
const mkVid=(paused)=>({{paused:paused,ended:false,seeking:false,duration:100,
  currentTime:10,muted:true,_wantPlay:!paused,_autoplay:false,plays:0,pauses:0,
  play(){{this.plays++;this.paused=false;return Promise.resolve();}},
  pause(){{this.pauses++;this.paused=true;}}}});
const zv=mkVid(false);
const tileA=mkVid(false), tileB=mkVid(true);
let tiles=[tileA,tileB];
const btn={{dataset:{{}},innerHTML:'',title:'',attrs:{{}},
  classList:{{s:new Set(),toggle(c,on){{on?this.s.add(c):this.s.delete(c);}},
    contains(c){{return this.s.has(c);}}}} ,
  setAttribute(k,v){{this.attrs[k]=v;}}}};
const els={{zv:zv,playpause:btn,zseek:{{value:0}},ztime:{{textContent:''}}}};
const $=id=>els[id]||null;
const vids=()=>tiles;
const WALLSTATE={{playing:true,playIds:new Set(['a']),pausedIds:new Set()}};
const saveWallState=()=>{{}};
const projectIntent=v=>{{v._wantPlay=false;}};
const playTile=v=>{{v._wantPlay=true;v.play();}};
const claimAudio=()=>{{}};
const syncZBar=()=>{{}};
const intentOn=v=>v===zv ? (!!v._wantPlay && !userPaused) : !!v._wantPlay;
const assignScrubSeek=(v,t)=>{{v.currentTime=t;}};
const clearScrubState=()=>{{}};
const hideFilmstrip=()=>{{}};
const showFilmstrip=()=>true;
const fmt=s=>String(Math.round(s));
{play_after_seek}
{seek_zoom}
{preview_and_gate}
{helpers}

// P21: pause records the choice and recovery cannot undo it.
toggleZoom();
assert.strictEqual(userPaused,true);
assert.strictEqual(zv.paused,true);
assert.strictEqual(zv._wantPlay,false);
const playsAfterPause=zv.plays;
playAfterSeek(zv);
assert.strictEqual(zv.plays,playsAfterPause);
assert.strictEqual(zv.paused,true);

// Dragging and releasing the filmstrip scrub preview only
// moves the position. It does not clear the pause.
const zg=seekGate((f,s)=>seekZoomFrac(f,s),
  ()=>{{hideFilmstrip(zv);clearScrubState(zv);}},previewZoomScrub);
zg.push(0.5);
zg.push(0.6);
zg.flush();
assert.strictEqual(zv.currentTime,60);
assert.strictEqual(userPaused,true);
assert.strictEqual(zv.paused,true);
assert.strictEqual(zv.plays,playsAfterPause);
seekZoomFrac(0.25,true);
assert.strictEqual(userPaused,true);
assert.strictEqual(zv.paused,true);

// Only an explicit play clears the choice.
toggleZoom();
assert.strictEqual(userPaused,false);
assert.strictEqual(zv.paused,false);
assert.ok(zv.plays>playsAfterPause);

// P22: mixed state offers Pause, and one click pauses all.
syncWallPlayToggle();
assert.strictEqual(btn.dataset.state,'pause');
assert.ok(btn.innerHTML.includes('<span>Pause</span>'));
assert.ok(btn.classList.contains('is-pause'));
assert.strictEqual(btn.attrs['aria-label'],'Pause');
btn.onclick();
assert.strictEqual(tileA.paused,true);
assert.strictEqual(tileB.paused,true);
assert.strictEqual(WALLSTATE.playing,false);
syncWallPlayToggle();
assert.strictEqual(btn.dataset.state,'play');
assert.ok(btn.innerHTML.includes('<span>Play</span>'));
assert.ok(btn.classList.contains('is-play'));
btn.onclick();
assert.strictEqual(tileA.paused,false);
assert.strictEqual(tileB.paused,false);
assert.strictEqual(WALLSTATE.playing,true);
console.log('NODE_PLAYBACK_CONTROLS_OK');
"""
        p = subprocess.run(["node", "-e", harness], capture_output=True,
                           text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr + p.stdout)
        self.assertIn("NODE_PLAYBACK_CONTROLS_OK", p.stdout)


if __name__ == "__main__":
    unittest.main()
