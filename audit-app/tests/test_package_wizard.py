"""Targeted tests for the BT-5 turn 04 5-step Package Wizard.

Run: python3 tests/test_package_wizard.py  (exits 0, prints counts)
The Worker admin API is faked in memory; no network, no token.
"""
import hashlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402

PASSED = []
FAILED = []


def check(cond, label):
    (PASSED if cond else FAILED).append(label)
    if not cond:
        print("FAIL:", label)


TEXT = "# Prompt package (pkg: wiz-demo)\n\n" + ("Grade the explanation. " * 30)


class FakeWorker:
    def __init__(self):
        self.pkgs = {}
        self.seq = 0

    def __call__(self, cfg, method, path, body=None):
        if method == "POST" and path == "/admin/packages":
            self.seq += 1
            pkg = f"{body['pkg_name']} v{self.seq}"
            rec = {"pkg": pkg, "status": "draft", "text": body["text"],
                   "content_sha256": hashlib.sha256(
                       body["text"].encode()).hexdigest()}
            self.pkgs[pkg] = rec
            return {k: v for k, v in rec.items() if k != "text"}
        if method == "POST" and path.endswith("/status"):
            pkg = path.split("/")[3]
            import urllib.parse
            pkg = urllib.parse.unquote(pkg)
            rec = self.pkgs[pkg]
            if body["status"] == "trialled":
                t = body["trial"]
                if not (t["completeness"] == 5 and t["accuracy"] == 5) \
                        and not body.get("override_reason"):
                    raise ValueError("below 5/5 needs an override reason")
                rec["trial"] = t
            rec["status"] = body["status"]
            return dict(rec)
        if method == "GET" and path.startswith("/admin/packages/"):
            import urllib.parse
            pkg = urllib.parse.unquote(path.split("?")[0].split("/")[3])
            rec = dict(self.pkgs[pkg])
            if "text_length=1" in path:
                rec.pop("text", None)
            return rec
        raise AssertionError(f"unexpected {method} {path}")


def main():
    cfg = {"worker_base_url": "http://worker.invalid",
           "grading_admin_token": "t"}
    fake = FakeWorker()
    real = web.worker_admin
    web.worker_admin = fake
    try:
        v = web.hw_wizard_validate(TEXT)
        check(v["ok"] and v["pkg_name"] == "wiz-demo"
              and v["content_sha256"] == hashlib.sha256(
                  TEXT.encode()).hexdigest()
              and v["steps"] == ["paste", "validate", "calibration",
                                 "publish", "clone"],
              "validate: header name, hash and 5 steps reported")
        check(not web.hw_wizard_validate("")["ok"],
              "validate: empty text refused")
        check(not web.hw_wizard_validate("no header here")["ok"],
              "validate: missing pkg header refused")
        try:
            web.hw_wizard_create(cfg, "no header")
            check(False, "create: invalid text raises")
        except ValueError:
            check(True, "create: invalid text raises")
        made = web.hw_wizard_create(cfg, TEXT)
        pkg = made["record"]["pkg"]
        check(made["record"]["status"] == "draft" and pkg.startswith("wiz-demo v"),
              "create: new draft version on the Worker")
        try:
            web.hw_wizard_calibration(cfg, pkg, [{"completeness": 5, "accuracy": 5}])
            check(False, "calibration: exactly 3 cases required")
        except ValueError:
            check(True, "calibration: exactly 3 cases required")
        try:
            web.hw_wizard_calibration(cfg, pkg, [
                {"completeness": 5, "accuracy": 5}] * 2
                + [{"completeness": 6, "accuracy": 5}])
            check(False, "calibration: scores bounded 0-5")
        except ValueError:
            check(True, "calibration: scores bounded 0-5")
        cal = web.hw_wizard_calibration(cfg, pkg, [
            {"completeness": 5, "accuracy": 5},
            {"completeness": 4, "accuracy": 5},
            {"completeness": 5, "accuracy": 5}],
            override_reason="calibration case 2 accepted by teacher")
        check(cal["trial"] == {"completeness": 4, "accuracy": 5},
              "calibration: weakest case governs the recorded trial")
        pub = web.hw_wizard_publish(cfg, pkg)
        check(pub["link"].startswith(web.STUDENT_PAGE_BASE + "?")
              and "pkg=" in pub["link"],
              "publish: opens the package and returns a verified student link")
        clone = web.hw_wizard_clone(cfg, pkg)
        check(clone["record"]["pkg"] != pkg
              and clone["record"]["status"] == "draft",
              "clone: source text recreated as a new draft version")
        reo = web.hw_wizard_reopen(cfg, pkg)
        check(reo["text"] == TEXT and reo["validation"]["ok"],
              "reopen: existing text loaded back into the wizard, validated")
    finally:
        web.worker_admin = real
    page = web.PACKAGES_PAGE
    for label in ("Step 1", "Step 2", "Step 3", "Step 4", "Step 5",
                  "wizard/validate", "wizard/create", "wizard/calibration",
                  "wizard/publish", "wizard/clone", "wizard/reopen"):
        check(label in page, f"packages page carries wizard marker: {label}")
    check(not hasattr(web, "hw_package_create")
          and not hasattr(web, "hw_package_status"),
          "v70 compatibility: still no hw_package_create / hw_package_status")
    print(f"test_package_wizard: {len(PASSED)} passed, {len(FAILED)} failed")
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
