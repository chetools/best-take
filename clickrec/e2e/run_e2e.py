#!/usr/bin/env python3
"""CLI entrypoint for the ClickRec opaque-box Playwright E2E test suite.

Examples:
    python3 clickrec/e2e/run_e2e.py --selfcheck
    python3 clickrec/e2e/run_e2e.py --tier 1
    python3 clickrec/e2e/run_e2e.py --tier all --server-mode static
    python3 clickrec/e2e/run_e2e.py --tier all --base-url http://127.0.0.1:4173
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import sys
import time
import unittest
from pathlib import Path
from typing import Any

_E2E_DIR = str(Path(__file__).resolve().parent)
_CLICKREC_DIR = str(Path(__file__).resolve().parents[1])
if _E2E_DIR in sys.path:
    sys.path.remove(_E2E_DIR)
    sys.path.append(_E2E_DIR)
if _CLICKREC_DIR not in sys.path:
    sys.path.insert(0, _CLICKREC_DIR)

from e2e.harness import (  # noqa: E402
    DEFAULT_DIST_DIR,
    REPO_ROOT,
    SUBPATH_PREFIX,
    SubpathStaticServer,
    VitePreviewServer,
)

TIER_MODULES: dict[str, list[str]] = {
    "1": ["e2e.test_tier1_features"],
    "2": ["e2e.test_tier2_boundaries"],
    "3": ["e2e.test_tier3_combinations"],
    "4": ["e2e.test_tier4_scenarios"],
    "all": [
        "e2e.test_tier1_features",
        "e2e.test_tier2_boundaries",
        "e2e.test_tier3_combinations",
        "e2e.test_tier4_scenarios",
    ],
}


def _iter_test_cases(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_test_cases(item)
        else:
            yield item


def _filter_suite(suite: unittest.TestSuite, substring: str | None) -> unittest.TestSuite:
    if not substring:
        return suite
    needle = substring.lower()
    filtered = unittest.TestSuite()
    for case in _iter_test_cases(suite):
        if needle in case.id().lower():
            filtered.addTest(case)
    return filtered


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="run_e2e.py",
        description="Run the ClickRec opaque-box Playwright E2E test suite.",
    )
    parser.add_argument(
        "--tier",
        choices=("1", "2", "3", "4", "all"),
        default="all",
        help="Test tier to execute (default: all).",
    )
    parser.add_argument(
        "--selfcheck",
        action="store_true",
        help="Run offline harness self-check tests only (does not require clickrec/dist/).",
    )
    parser.add_argument(
        "--base-url",
        default=None,
        help="Use an already-running server URL instead of auto-starting one.",
    )
    parser.add_argument(
        "--dist-dir",
        default=str(DEFAULT_DIST_DIR),
        help=f"Path to built clickrec/dist directory (default: {DEFAULT_DIST_DIR}).",
    )
    parser.add_argument(
        "--server-mode",
        choices=("static", "vite"),
        default="static",
        help="Server mode when --base-url is omitted: 'static' (default) or 'vite' (npx vite preview).",
    )
    parser.add_argument(
        "--filter",
        dest="filter_pattern",
        default=None,
        help="Only run tests whose full ID contains this case-insensitive substring.",
    )
    parser.add_argument(
        "--headed",
        action="store_true",
        help="Launch Chromium in headed mode for local debugging.",
    )
    parser.add_argument(
        "--json-report",
        default=None,
        help="Optional path to write a machine-readable JSON test summary.",
    )
    return parser


def _write_json_report(
    report_path: Path,
    result: unittest.TestResult,
    elapsed_sec: float,
    mode_label: str,
) -> None:
    report_path.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = {
        "mode": mode_label,
        "testsRun": result.testsRun,
        "passed": result.testsRun
        - len(result.failures)
        - len(result.errors)
        - len(result.skipped),
        "failures": [{"test": t.id(), "trace": tb} for t, tb in result.failures],
        "errors": [{"test": t.id(), "trace": tb} for t, tb in result.errors],
        "skipped": [{"test": t.id(), "reason": reason} for t, reason in result.skipped],
        "elapsedSec": round(elapsed_sec, 3),
        "ok": result.testsRun > 0 and len(result.failures) == 0 and len(result.errors) == 0,
    }
    report_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    os.environ["CLICKREC_E2E_HEADED"] = "1" if args.headed else "0"

    if args.selfcheck:
        modules = ["e2e.test_harness_selfcheck"]
        mode_label = "selfcheck"
    else:
        modules = TIER_MODULES[args.tier]
        mode_label = f"tier-{args.tier}"

    dist_dir = Path(args.dist_dir).resolve()
    os.environ["CLICKREC_E2E_DIST_DIR"] = str(dist_dir)

    server_cm: contextlib.AbstractContextManager[Any] = contextlib.nullcontext()
    if not args.selfcheck:
        if args.base_url:
            base = args.base_url.rstrip("/")
            os.environ["CLICKREC_E2E_BASE_URL"] = base
            os.environ["CLICKREC_E2E_SUBPATH_URL"] = f"{base}{SUBPATH_PREFIX}/"
        else:
            if not dist_dir.is_dir() or not (dist_dir / "index.html").is_file():
                print(
                    f"ERROR: Built dist directory not found or missing index.html: {dist_dir}\n"
                    f"Build ClickRec first (e.g. `cd clickrec && npm run build`), "
                    f"pass --base-url, or run with --selfcheck.",
                    file=sys.stderr,
                )
                return 2
            if args.server_mode == "vite":
                server_cm = VitePreviewServer(REPO_ROOT / "clickrec")
            else:
                server_cm = SubpathStaticServer(dist_dir)

    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for mod_name in modules:
        suite.addTests(loader.loadTestsFromName(mod_name))

    suite = _filter_suite(suite, args.filter_pattern)
    if suite.countTestCases() == 0:
        print(
            f"ERROR: No tests matched selection (mode={mode_label}, filter={args.filter_pattern!r}).",
            file=sys.stderr,
        )
        return 2

    started = time.monotonic()
    with server_cm as server:
        if server is not None:
            os.environ["CLICKREC_E2E_BASE_URL"] = server.base_url
            os.environ["CLICKREC_E2E_SUBPATH_URL"] = server.subpath_url

        runner = unittest.TextTestRunner(verbosity=2)
        result = runner.run(suite)

    elapsed = time.monotonic() - started
    if args.json_report:
        _write_json_report(Path(args.json_report), result, elapsed, mode_label)

    ok = result.testsRun > 0 and len(result.failures) == 0 and len(result.errors) == 0
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
