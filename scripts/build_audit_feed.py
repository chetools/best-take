#!/usr/bin/env python3
"""Build and Ed25519-sign the static Teacher Audit auto-update feed.

Reads APP_VERSION from audit-app/web.py, copies runtime audit-app/ files
(excluding tests/, browser-profile/, demo-videos/, config.json, __pycache__/,
.venv/, *.pyc), computes SHA-256 hashes, signs updater.canonical_manifest_bytes()
using the 32-byte Ed25519 private seed (from AUDIT_UPDATE_ED25519_PRIVKEY_HEX
or --privkey-file), writes manifest.json, and self-verifies via
updater.verify_manifest() against updater.PINNED_PUBLIC_KEY_HEX.
"""
import argparse
import datetime
import json
import os
import re
import shutil
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
AUDIT_APP_DIR = REPO_ROOT / "audit-app"

EXCLUDED_DIRS = {
    "tests",
    "browser-profile",
    "demo-videos",
    "__pycache__",
    ".venv",
    ".pytest_cache",
    "data",
}
EXCLUDED_FILES = {
    "config.json",
    ".DS_Store",
}
EXCLUDED_SUFFIXES = {
    ".pyc",
    ".pyo",
    ".log",
    ".zip",
    ".mp4",
}


def read_app_version(web_py_path: Path) -> int:
    text = web_py_path.read_text(encoding="utf-8")
    m = re.search(r'^APP_VERSION\s*=\s*["\']([^"\']+)["\']', text, re.MULTILINE)
    if not m:
        raise RuntimeError(f"Could not find APP_VERSION in {web_py_path}")
    digits = "".join(ch for ch in m.group(1) if ch.isdigit())
    if not digits:
        raise RuntimeError(f"APP_VERSION has no digits: {m.group(1)!r}")
    return int(digits)


def iter_runtime_files(src_dir: Path):
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = sorted(d for d in dirs if d not in EXCLUDED_DIRS)
        for name in sorted(files):
            if name in EXCLUDED_FILES:
                continue
            path = Path(root) / name
            if path.suffix.lower() in EXCLUDED_SUFFIXES:
                continue
            rel = path.relative_to(src_dir).as_posix()
            yield rel, path


def main() -> int:
    parser = argparse.ArgumentParser(description="Build signed audit-app update feed")
    parser.add_argument(
        "--out",
        default=str(REPO_ROOT / "dist" / "audit-feed"),
        help="Output directory for the static feed",
    )
    parser.add_argument(
        "--privkey-file",
        default="",
        help="Optional path to file containing 64-hex-char Ed25519 private seed",
    )
    args = parser.parse_args()

    sys.path.insert(0, str(AUDIT_APP_DIR))
    import updater  # noqa: E402

    if args.privkey_file:
        priv_hex = Path(args.privkey_file).read_text(encoding="utf-8").strip()
    else:
        priv_hex = os.environ.get("AUDIT_UPDATE_ED25519_PRIVKEY_HEX", "").strip()
    if not priv_hex:
        raise SystemExit(
            "Missing Ed25519 private key: set AUDIT_UPDATE_ED25519_PRIVKEY_HEX "
            "or pass --privkey-file"
        )
    seed32 = bytes.fromhex(priv_hex)
    if len(seed32) != 32:
        raise SystemExit(f"Expected 32-byte Ed25519 seed, got {len(seed32)} bytes")

    derived_pub = updater.ed25519_publickey(seed32).hex()
    pinned_pub = (updater.PINNED_PUBLIC_KEY_HEX or "").strip().lower()
    if not pinned_pub:
        raise SystemExit("updater.PINNED_PUBLIC_KEY_HEX is empty")
    if derived_pub != pinned_pub:
        raise SystemExit(
            f"Private key does not match updater.PINNED_PUBLIC_KEY_HEX "
            f"(derived {derived_pub[:16]}... != pinned {pinned_pub[:16]}...)"
        )

    version = read_app_version(AUDIT_APP_DIR / "web.py")
    out_dir = Path(args.out).resolve()
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    file_bytes = {}
    for rel, src_path in iter_runtime_files(AUDIT_APP_DIR):
        data = src_path.read_bytes()
        dest_path = out_dir / rel
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        dest_path.write_bytes(data)
        file_bytes[rel] = data

    created = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    files_map = {rel: updater.sha256_hex(data) for rel, data in sorted(file_bytes.items())}
    manifest = {
        "version": version,
        "created": created,
        "files": files_map,
    }
    sig, _pk = updater.ed25519_sign(seed32, updater.canonical_manifest_bytes(manifest))
    manifest["signature"] = sig.hex()

    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )

    # Self-verify using updater.verify_manifest against PINNED_PUBLIC_KEY_HEX
    loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
    updater.verify_manifest(loaded, pinned_pub, version - 1)
    for rel, expected_hash in loaded["files"].items():
        actual_hash = updater.sha256_hex((out_dir / rel).read_bytes())
        if actual_hash != expected_hash:
            raise SystemExit(f"Self-verify hash mismatch for {rel}")

    print(
        f"Built and verified audit-app update feed v{version} "
        f"({len(files_map)} files) -> {out_dir}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
