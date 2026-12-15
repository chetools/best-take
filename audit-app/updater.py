"""Signed release-feed updater for the Teacher Audit app (Wave BT-4, part 1).

Standard library only, matching the audit app's no-install rule.
A release is a static feed: ``manifest.json`` plus the files it lists.

manifest.json shape:
    {"version": int, "created": str,
     "files": {relpath: sha256_hex, ...},
     "signature": hex Ed25519 signature over canonical_manifest_bytes()}

Trust rules enforced by verify_and_stage():
  * Ed25519 signature must verify against the pinned public key.
  * Every fetched file's SHA-256 must match the manifest.
  * version must be strictly greater than the installed version
    (downgrade attacks are refused).
  * Files are fetched into a staging directory first; the live tree is
    touched only by apply_staged(), which swaps each file atomically
    (os.replace) after keeping a backup, and rolls back every swapped
    file if any swap fails (partial-update rollback).
  * check_for_update() never raises on network failure: offline
    startup is non-blocking and reports {"status": "offline"}.

Restart contract: after a successful apply the caller exits with
EXIT_CODE_RESTART (42); the launcher loop (run-web.bat /
Start-Teacher-Audit.command) restarts the app on that code only.
"""
import hashlib
import json
import os
import shutil
import tempfile
import urllib.parse
import urllib.request

EXIT_CODE_RESTART = 42

# --- Pinned trust root (BT-4 turn 06, red-team P1-1) -----------------------
# The feed origin and Ed25519 public key are pinned in code, not trusted
# from mutable local config alone. DEFAULT_FEED_URL / PINNED_PUBLIC_KEY_HEX
# are empty in this source tree because no production feed has been
# provisioned yet: while PINNED_PUBLIC_KEY_HEX is empty, resolve_public_key()
# falls back to the configured key but refuses an empty one; once a
# production key is pinned here, a configured key that differs from it is
# refused outright. Feed URLs must be https:// (validate_feed_url), except
# http to localhost/127.0.0.1/::1 when a caller passes the explicit
# allow_localhost test override.
DEFAULT_FEED_URL = "https://best-take-audit-updates.pages.dev/"
PINNED_PUBLIC_KEY_HEX = "eaf409dff5ebef1bb1f2295db79ff968a97abac269b53b5d3e3a44744b6e3f42"
_LOCALHOSTS = {"localhost", "127.0.0.1", "::1"}


def validate_feed_url(feed_url, allow_localhost=False):
    """Fail closed on any non-HTTPS feed URL. Returns True when valid,
    raises UpdateRefused otherwise."""
    url = (feed_url or "").strip()
    parts = urllib.parse.urlparse(url)
    if parts.scheme == "https" and parts.hostname:
        return True
    if (allow_localhost and parts.scheme == "http"
            and parts.hostname in _LOCALHOSTS):
        return True
    raise UpdateRefused(
        "feed URL refused: HTTPS required (got %r)" % (url or "<empty>"))


def resolve_public_key(configured_hex):
    """Effective Ed25519 public key: the pinned key wins; a configured
    key conflicting with the pinned key, or no key at all, is refused."""
    configured = (configured_hex or "").strip().lower()
    pinned = (PINNED_PUBLIC_KEY_HEX or "").strip().lower()
    if pinned:
        if configured and configured != pinned:
            raise UpdateRefused(
                "configured public key does not match the pinned key")
        return pinned
    if not configured:
        raise UpdateRefused("no update public key configured")
    return configured


def _resolve_inside(root, rel):
    """Resolve rel strictly inside root (fail closed). Rejects absolute
    paths, '..' segments, backslash traversal, and any path whose final
    resolved location (following symlinks) escapes root. Returns the
    resolved absolute destination path."""
    rel_norm = (rel or "").replace("\\", "/")
    parts = rel_norm.split("/")
    if (not rel_norm or rel_norm.startswith("/") or ".." in parts
            or "" in parts or ":" in parts[0]):
        raise UpdateRefused("unsafe path: %s" % rel)
    root_resolved = os.path.realpath(root)
    dest_resolved = os.path.realpath(os.path.join(root_resolved, rel_norm))
    if dest_resolved != root_resolved and not dest_resolved.startswith(
            root_resolved + os.sep):
        raise UpdateRefused("path escapes install root: %s" % rel)
    return dest_resolved

# --- Pure-Python Ed25519 (RFC 8032), verify + sign (tooling) -------------
_b = 256
_q = 2 ** 255 - 19
_l = 2 ** 252 + 27742317777372353535851937790883648493


def _H(m):
    return hashlib.sha512(m).digest()


def _expmod(b_, e, m):
    return pow(b_, e, m)


def _inv(x):
    return pow(x, _q - 2, _q)


_d = -121665 * _inv(121666) % _q
_I = pow(2, (_q - 1) // 4, _q)


def _xrecover(y):
    xx = (y * y - 1) * _inv(_d * y * y + 1)
    x = pow(xx, (_q + 3) // 8, _q)
    if (x * x - xx) % _q != 0:
        x = (x * _I) % _q
    if x % 2 != 0:
        x = _q - x
    return x


_By = 4 * _inv(5) % _q
_Bx = _xrecover(_By)
_B = [_Bx % _q, _By % _q]


def _edwards(P, Q):
    x1, y1 = P
    x2, y2 = Q
    den = _inv(1 + _d * x1 * x2 * y1 * y2)
    x3 = (x1 * y2 + x2 * y1) * den % _q
    den2 = _inv(1 - _d * x1 * x2 * y1 * y2)
    y3 = (y1 * y2 + x1 * x2) * den2 % _q
    return [x3, y3]


def _scalarmult(P, e):
    if e == 0:
        return [0, 1]
    Q = _scalarmult(P, e // 2)
    Q = _edwards(Q, Q)
    if e & 1:
        Q = _edwards(Q, P)
    return Q


def _encodeint(y):
    bits = [(y >> i) & 1 for i in range(_b)]
    return bytes(sum(bits[i * 8 + j] << j for j in range(8)) for i in range(_b // 8))


def _encodepoint(P):
    x, y = P
    bits = [(y >> i) & 1 for i in range(_b - 1)] + [x & 1]
    return bytes(sum(bits[i * 8 + j] << j for j in range(8)) for i in range(_b // 8))


def _bit(h, i):
    return (h[i // 8] >> (i % 8)) & 1


def _decodeint(s):
    return sum(2 ** i * _bit(s, i) for i in range(0, _b))


def _decodepoint(s):
    y = sum(2 ** i * _bit(s, i) for i in range(0, _b - 1))
    x = _xrecover(y)
    if x & 1 != _bit(s, _b - 1):
        x = _q - x
    P = [x, y]
    if not _isoncurve(P):
        raise ValueError("point not on curve")
    return P


def _isoncurve(P):
    x, y = P
    return (-x * x + y * y - 1 - _d * x * x * y * y) % _q == 0


def _Hint(m):
    h = _H(m)
    return sum(2 ** i * _bit(h, i) for i in range(2 * _b))


def ed25519_publickey(seed32):
    h = _H(seed32)
    a = 2 ** (_b - 2) + sum(2 ** i * _bit(h, i) for i in range(3, _b - 2))
    return _encodepoint(_scalarmult(_B, a))


def ed25519_sign(seed32, msg):
    h = _H(seed32)
    a = 2 ** (_b - 2) + sum(2 ** i * _bit(h, i) for i in range(3, _b - 2))
    pk = _encodepoint(_scalarmult(_B, a))
    r = _Hint(h[_b // 8:_b // 4] + msg)
    R = _scalarmult(_B, r)
    S = (r + _Hint(_encodepoint(R) + pk + msg) * a) % _l
    return _encodepoint(R) + _encodeint(S), pk


def ed25519_verify(pk_bytes, sig_bytes, msg):
    if len(sig_bytes) != 64 or len(pk_bytes) != 32:
        return False
    try:
        R = _decodepoint(sig_bytes[:32])
        A = _decodepoint(pk_bytes)
    except Exception:
        return False
    S = _decodeint(sig_bytes[32:])
    if S >= _l:
        return False
    h = _Hint(sig_bytes[:32] + pk_bytes + msg)
    return _scalarmult(_B, S) == _edwards(R, _scalarmult(A, h))


# --- Manifest -------------------------------------------------------------
def canonical_manifest_bytes(manifest):
    body = {k: v for k, v in manifest.items() if k != "signature"}
    return json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def build_manifest(file_bytes, version, seed32, created=""):
    files = {rel: sha256_hex(data) for rel, data in sorted(file_bytes.items())}
    manifest = {"version": int(version), "created": created, "files": files}
    sig, _pk = ed25519_sign(seed32, canonical_manifest_bytes(manifest))
    manifest["signature"] = sig.hex()
    return manifest


class UpdateRefused(Exception):
    """Raised for every verification failure; message names the cause."""


def verify_manifest(manifest, public_key_hex, installed_version):
    try:
        sig = bytes.fromhex(manifest["signature"])
        pk = bytes.fromhex(public_key_hex)
    except Exception:
        raise UpdateRefused("bad signature encoding")
    if not ed25519_verify(pk, sig, canonical_manifest_bytes(manifest)):
        raise UpdateRefused("bad Ed25519 signature")
    if int(manifest["version"]) <= int(installed_version):
        raise UpdateRefused(
            "downgrade refused: feed version %s <= installed %s"
            % (manifest["version"], installed_version))
    return True


def verify_and_stage(manifest, fetch, public_key_hex, installed_version, staging_dir):
    """fetch(relpath) -> bytes. Verifies signature, version, and every
    file hash before writing anything to staging_dir. Returns the list
    of staged relpaths. On any failure nothing is applied."""
    verify_manifest(manifest, public_key_hex, installed_version)
    os.makedirs(staging_dir, exist_ok=True)
    staged = []
    for rel, want in sorted(manifest["files"].items()):
        dest = _resolve_inside(staging_dir, rel)
        data = fetch(rel)
        if sha256_hex(data) != want:
            raise UpdateRefused("SHA-256 mismatch for %s" % rel)
        os.makedirs(os.path.dirname(dest) or staging_dir, exist_ok=True)
        with open(dest, "wb") as fh:
            fh.write(data)
        staged.append(rel)
    return staged


def apply_staged(staging_dir, target_dir, relpaths):
    """Atomically swap staged files into target_dir (os.replace per
    file, backups kept); roll back all swapped files on any failure."""
    # Fail-closed re-check (red-team P1-2): validate EVERY relpath before
    # any swap -- staged source must resolve inside staging_dir and the
    # destination must resolve strictly inside target_dir, following
    # symlinks on both sides. A traversal or symlink escape refuses the
    # whole apply with nothing swapped.
    resolved = []
    for rel in relpaths:
        src = _resolve_inside(staging_dir, rel)
        dest = _resolve_inside(target_dir, rel)
        resolved.append((rel, src, dest))
    backups = {}
    swapped = []
    try:
        for rel, src, dest in resolved:
            os.makedirs(os.path.dirname(dest) or target_dir, exist_ok=True)
            if os.path.exists(dest):
                fd, bak = tempfile.mkstemp(dir=target_dir)
                os.close(fd)
                shutil.copyfile(dest, bak)
                backups[rel] = bak
            os.replace(src, dest)
            swapped.append(rel)
    except Exception:
        for rel in swapped:
            dest = os.path.join(target_dir, rel)
            if rel in backups:
                os.replace(backups[rel], dest)
            elif os.path.exists(dest):
                os.remove(dest)
        raise UpdateRefused("apply failed; rolled back %d file(s)" % len(swapped))
    for bak in backups.values():
        if os.path.exists(bak):
            os.remove(bak)
    return swapped


def check_for_update(feed_url, timeout=3, allow_localhost=False):
    """Non-blocking offline behaviour: any network error returns
    {"status": "offline", ...} instead of raising, so app startup is
    never blocked by an unreachable feed. A non-HTTPS feed URL is
    refused ({"status": "refused", ...}), never fetched."""
    try:
        validate_feed_url(feed_url, allow_localhost=allow_localhost)
    except UpdateRefused as exc:
        return {"status": "refused", "error": str(exc)}
    url = feed_url.strip()
    if url.endswith("/"):
        url = url + "manifest.json"
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": "TeacherAudit-Updater/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return {"status": "ok", "manifest": json.loads(resp.read().decode("utf-8"))}
    except Exception as exc:  # offline, DNS, timeout, bad JSON on the wire
        return {"status": "offline", "error": str(exc)}
