"""P20: Attempt-column filter table.

The redundant top filter row (Latest-attempt dropdown +
removable filter pills) is gone; attempt filtering lives in
the Attempt column-header popover (Latest only per student,
default on and quiet, visually separated from numbered
attempt checkboxes), the Course popover gains a one-click
"Clear / All courses" action at its top, and the Marks
dropdown stays in the single-row actions toolbar.

Run: python3 -m unittest tests.test_p20_attempt_filter
"""
import json
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

PAGE = (pathlib.Path(__file__).resolve().parent.parent
        / "templates" / "page.html").read_text(encoding="utf-8")


class TopRowRemoved(unittest.TestCase):
    def test_no_top_filter_row_dropdown_or_pills(self):
        for gone in ('id="fltbar"', 'id="fattempts"', 'id="fltchips"',
                     "flt-chip", "renderFilterChipsS",
                     'lbl:"Course: "'):
            self.assertNotIn(gone, PAGE, gone)

    def test_count_and_reset_live_in_single_row_selbar(self):
        bar = PAGE[PAGE.index('id="selbar2"'):
                   PAGE.index('id="subshint"')]
        order = [bar.index(f'id="{i}"') for i in (
            "selcount", "selview", "marksmenubtn", "marksmenu",
            "copymarksbtn", "exportmarksbtn", "selinvert",
            "selclear", "marksmsg", "fcount", "freset")]
        self.assertEqual(order, sorted(order))
        # Marks dropdown (P4) preserved inside the toolbar.
        self.assertIn('aria-controls="marksmenu"', bar)
        # One row across desktop widths; text truncates instead
        # of wrapping the toolbar at 768px.
        self.assertIn("@media (min-width:768px){#selbar2{flex-wrap:nowrap}}",
                      PAGE)
        self.assertIn("#selcount,#marksmsg,#fcount{min-width:0;"
                      "white-space:nowrap;overflow:hidden;"
                      "text-overflow:ellipsis}", PAGE)


class AttemptColumn(unittest.TestCase):
    def test_attempt_column_between_submission_and_checks(self):
        self.assertLess(PAGE.index(">Submission <"),
                        PAGE.index(">Attempt <"))
        self.assertLess(PAGE.index(">Attempt <"),
                        PAGE.index(">Checks</span>"))
        self.assertIn('id="thflt_attempt" data-col="attempt"', PAGE)
        self.assertIn('data-sort="attempt"', PAGE)
        self.assertIn('id="thsort_attempt"', PAGE)
        # 10 columns everywhere the count is hard-coded.
        self.assertEqual(PAGE.count("<col "), 10)
        self.assertIn('colspan="10"', PAGE)
        self.assertIn('colspan="9"', PAGE)
        self.assertIn("cols.length===10", PAGE)
        self.assertIn("col:nth-child(10)", PAGE)
        self.assertIn('class="attcell"', PAGE)
        # Group badges honour [hidden] (quiet headers by default).
        self.assertIn(".th-grp-badge[hidden]{display:none!important}", PAGE)

    def test_popover_latest_only_separated_from_numbers(self):
        branch = PAGE[PAGE.index('col==="attempt"'):]
        self.assertLess(branch.index("col-pop-att-latest"),
                        branch.index("col-pop-att-head"))
        self.assertLess(branch.index("col-pop-att-head"),
                        branch.index('class="cp-att"'))
        self.assertIn('id="cp_att_latest"', branch)
        self.assertIn("<span>Latest only</span>", branch)
        self.assertIn("Attempt '+n+'", branch)
        # Visual separation: the number group carries a rule.
        head_css = PAGE[PAGE.index(".col-pop-att-head{"):]
        self.assertIn("border-top:1px solid var(--border)",
                      head_css[:200])

    def test_mutual_exclusion_wiring(self):
        # Ticking a number turns Latest only off.
        self.assertIn('const lt=$("cp_att_latest"); if(lt) lt.checked=false;',
                      PAGE)
        self.assertIn("setAttF(false,nums)", PAGE)
        # Re-enabling Latest only clears the numbered ticks.
        self.assertIn('pop.querySelectorAll(".cp-att")'
                      ".forEach(cb=>cb.checked=false);", PAGE)
        self.assertIn("setAttF(true,[])", PAGE)
        # Header stays quiet at the latest-only default and
        # fills in only once the filter leaves that default.
        self.assertIn('setA("thflt_attempt", !ATTF.latestOnly)', PAGE)
        self.assertIn("let ATTF=normAttF(null);", PAGE)
        # Leaving latest-only fetches the previous-attempt rows.
        self.assertIn('if(!ATTF.latestOnly) surl+=', PAGE)
        self.assertIn("&attempts=1", PAGE)


class CoursePopover(unittest.TestCase):
    def test_clear_all_courses_at_top(self):
        self.assertIn('id="cp_crs_clearall">Clear / All courses</button>',
                      PAGE)
        # At the top of the popover: before sort, group, search.
        self.assertLess(PAGE.index("cp_crs_clearall"),
                        PAGE.index("Course A → Z"))
        self.assertLess(PAGE.index("cp_crs_clearall"),
                        PAGE.index('id="cp_crs_q"'))
        handler = PAGE[PAGE.index('$("cp_crs_clearall")'):]
        self.assertIn("VIEW.courses=[]; VIEW.course=\"\";",
                      handler[:300])
        # Course state is read from the header filter button,
        # not from a removable pill.
        self.assertIn('setA("thflt_course"', PAGE)


@unittest.skipUnless(shutil.which("node"), "node not available")
class AttemptFilterLogic(unittest.TestCase):
    def run_js(self, body):
        start = PAGE.index("function normAttF")
        end = PAGE.index("function setAttF")
        harness = (
            "const localStorage={getItem:()=>null,setItem:()=>{}};\n"
            "let SUBS=[];\n" + PAGE[start:end] + body)
        with tempfile.NamedTemporaryFile(
                "w", suffix=".js", delete=False) as fh:
            fh.write(harness)
            path = fh.name
        try:
            res = subprocess.run(
                ["timeout", "180s", "node", path],
                capture_output=True, text=True)
        finally:
            pathlib.Path(path).unlink(missing_ok=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        return json.loads(res.stdout)

    def test_state_machine(self):
        out = self.run_js("""
const pat={attempt:3,attempts:[{attempt_no:1},{attempt_no:2}]};
const quinn={attempt:1,attempts:[]};
const rita={attempt:2,attempts:[]};
const res={};
res.default=ATTF;
res.latestClearsNumbers=normAttF({latestOnly:true,attempts:[1,2]});
res.normalised=normAttF({latestOnly:false,attempts:[2,2,1,0,-1,"3"]});
ATTF=normAttF({latestOnly:false,attempts:[1]});
res.num1={patCanon:canonicalShownS(pat),
  patPrev:prevAttemptsShownS(pat).map(a=>a.attempt_no),
  patMatch:matchesAttemptS(pat),
  quinnCanon:canonicalShownS(quinn),
  ritaMatch:matchesAttemptS(rita),
  unknownCanon:canonicalShownS({attempt:null,attempts:[]})};
ATTF=normAttF({latestOnly:false,attempts:[]});
res.all={patCanon:canonicalShownS(pat),
  patPrev:prevAttemptsShownS(pat).map(a=>a.attempt_no)};
ATTF=normAttF(null);
res.latest={patCanon:canonicalShownS(pat),
  patPrev:prevAttemptsShownS(pat).map(a=>a.attempt_no)};
SUBS=[pat,quinn];
res.numbers=attemptNumbersS();
ATTF=normAttF({latestOnly:false,attempts:[5]});
res.numbersKeepTicked=attemptNumbersS();
console.log(JSON.stringify(res));
""")
        self.assertEqual(out["default"],
                         {"latestOnly": True, "attempts": []})
        self.assertEqual(out["latestClearsNumbers"]["attempts"], [])
        self.assertEqual(out["normalised"]["attempts"], [1, 2, 3])
        self.assertEqual(out["num1"], {
            "patCanon": False, "patPrev": [1], "patMatch": True,
            "quinnCanon": True, "ritaMatch": False,
            "unknownCanon": True})
        self.assertEqual(out["all"],
                         {"patCanon": True, "patPrev": [2, 1]})
        self.assertEqual(out["latest"],
                         {"patCanon": True, "patPrev": []})
        self.assertEqual(out["numbers"], [1, 2, 3])
        self.assertEqual(out["numbersKeepTicked"], [1, 2, 3, 5])

    def test_inline_js_parses(self):
        scripts = [s for s in re.findall(
            r"<script[^>]*>(.*?)</script>", PAGE, re.S | re.I)
            if s.strip()]
        self.assertTrue(scripts)
        for script in scripts:
            with tempfile.NamedTemporaryFile(
                    "w", suffix=".js", delete=False) as fh:
                fh.write(script)
                path = fh.name
            try:
                res = subprocess.run(
                    ["timeout", "180s", "node", "--check", path],
                    capture_output=True, text=True)
            finally:
                pathlib.Path(path).unlink(missing_ok=True)
            self.assertEqual(res.returncode, 0, res.stderr)


if __name__ == "__main__":
    unittest.main()
