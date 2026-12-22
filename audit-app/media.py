#!/usr/bin/env python3
"""Media handling for the teacher audit app (BT-5 Phase C split).

Extracted from web.py (2026-12-13): yt-dlp discovery, the video
format/source records, stale-video refresh, wall video proxies and
the YouTube download. Names and signatures are unchanged; web.py
re-exports them, so existing callers and tests are unaffected.
Helpers that tests monkeypatch on the web module (notably
find_ytdlp) and web-resident helpers are resolved through the web
module at call time, never bound at import time. Python 3
standard library only.
"""

import os
import shutil
import struct
import subprocess
import threading
from pathlib import Path

import audit
import web as _web


def __getattr__(name):
    return getattr(_web, name)


def find_ytdlp():
    import shutil as _sh
    found = _sh.which("yt-dlp")
    if found:
        return found
    for cand in _web.YTDLP_CANDIDATES:
        if _web.Path(cand).exists():
            return cand
    return None


# The format tag of the wall videos the app downloads now
# (v39). It is recorded per file in video-format.json; a file
# whose recorded tag differs — or which has no entry, as every
# pre-v39 download has not — is re-downloaded once by the
# automatic pass. Bump the tag whenever the download format
# changes in a way that makes existing files wrong.
VIDEO_FORMAT_TAG = "sdr1"

# SDR first (v39): bv* alone ranks HDR formats first, and a
# browser playing the downloaded file does not tone-map HDR
# the way YouTube's player does — the picture came out
# excessively bright. The unfiltered selector remains as the
# last resort, so a video with no SDR format still downloads.
YTDLP_FORMAT = (
    "bv*[height<=480][dynamic_range='SDR']+ba"
    "/b[height<=480][dynamic_range='SDR']"
    "/bv*[height<=480]+ba/b[height<=480]/b")


def _video_format_store(cfg):
    return _web.read_json_file(_web._state_file(cfg, "video-format.json"), {})


def _video_format_current(cfg, path):
    """True when the video file at path is recorded as downloaded
    under the current format tag (v39)."""
    return _video_format_store(cfg).get(_web.Path(path).name) \
        == VIDEO_FORMAT_TAG


def _record_video_format(cfg, path):
    store = _video_format_store(cfg)
    if store.get(_web.Path(path).name) != VIDEO_FORMAT_TAG:
        store[_web.Path(path).name] = VIDEO_FORMAT_TAG
        _web.write_json_atomic(_web._state_file(cfg, "video-format.json"), store)


def _forget_video_format(cfg, path):
    store = _video_format_store(cfg)
    if _web.Path(path).name in store:
        del store[_web.Path(path).name]
        _web.write_json_atomic(_web._state_file(cfg, "video-format.json"), store)


# The source record of the wall videos (v73): the YouTube
# video ID each downloaded file came from, kept in
# video-source.json beside video-format.json. Before v73 a
# unit's video was downloaded once, from the first
# submission's link, and a later attempt carrying a
# different video was still cross-checked against the
# first one, because nothing recorded which video the
# file on disk actually was.

def _video_source_store(cfg):
    return _web.read_json_file(_web._state_file(cfg, "video-source.json"), {})


def _record_video_source(cfg, path, vid):
    if not vid:
        return
    store = _video_source_store(cfg)
    if store.get(_web.Path(path).name) != vid:
        store[_web.Path(path).name] = vid
        _web.write_json_atomic(_web._state_file(cfg, "video-source.json"), store)


def _forget_video_source(cfg, path):
    store = _video_source_store(cfg)
    if _web.Path(path).name in store:
        del store[_web.Path(path).name]
        _web.write_json_atomic(_web._state_file(cfg, "video-source.json"), store)


def _video_source_current(cfg, path, vid):
    """True when the file at path is recorded as downloaded
    from the video ID vid (v73). A link that does not parse
    to an ID makes no claim, so the file stands; a file
    with no source record — every pre-v73 download — is
    not current for any link, so it is fetched once more
    under v73 and recorded."""
    if not vid:
        return True
    return _video_source_store(cfg).get(_web.Path(path).name) == vid


def _refresh_stale_video(cfg, path, youtube_url=None):
    """Delete a downloaded video that no longer stands for
    what it would be checked against, and report whether a
    re-download is owed: its recorded format tag is not the
    current one (v39), or — when the link it belongs to is
    given — its recorded source is not that link's video
    (v73; a file with no source record, every pre-v73
    download, is stale for any link). A failed delete is
    left alone: the file stays and the next pass tries
    again."""
    try:
        if path.exists() and (
                not _video_format_current(cfg, path)
                or not _video_source_current(
                    cfg, path,
                    audit.youtube_video_id(youtube_url)
                    if youtube_url else None)):
            path.unlink()
            _forget_video_format(cfg, path)
            _forget_video_source(cfg, path)
            # v69: the wall proxy belongs to the deleted
            # original; it goes with it, so a tile can never
            # play a stale take's proxy after a re-download.
            proxy = video_proxy_path(path)
            if proxy.exists():
                proxy.unlink()
            sprite = video_sprite_path(path)
            if sprite.exists():
                sprite.unlink()
            return True
    except OSError:
        pass
    return False


# ------------------------------------------------- wall proxies (v69)
#
# A low-resolution copy of each wall video, made by the app's
# ffmpeg (audit.find_ffmpeg): at most 640 px wide (never
# upscaled), frame rate capped at 30, H.264/AAC in MP4 for
# maximum browser compatibility, audio at 48 kbit/s (speech
# stays listenable for the tile that owns the audio). The
# wall's tiles play the proxy when one exists — a screenful
# of tiles decoding and fetching the full 480p originals for
# a whole session is the sustained load under which tiles
# degraded — and the zoom view always plays the original.
# Generation is background work: it never blocks a download
# or a check, a failed generation leaves the original in
# use, and nothing about a check changes — the check-input
# fingerprint covers the original video file only, so a
# proxy appearing invalidates no stored check. Without
# ffmpeg there are no proxies and the wall plays the
# originals, exactly as before v69.

PROXY_SUFFIX = ".proxy.mp4"
PROXY_MAX_WIDTH = 640
PROXY_MAX_FPS = 30


def video_proxy_path(video_path):
    """The proxy file belonging to one video file: the same
    folder, the same stem, a .proxy.mp4 name — so the media
    routes serve it like any other video file, and the
    cleanup attempt glob (*.mp4*) reaches it with its
    original."""
    p = _web.Path(video_path)
    return p.with_name(p.stem + PROXY_SUFFIX)


def _video_fps(path):
    """The frame rate of a video file's first video stream,
    via ffprobe, or None when it cannot be read."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        proc = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=r_frame_rate",
             "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=60)
        text = (proc.stdout or "").strip().splitlines()
        if not text:
            return None
        num, _, den = text[0].partition("/")
        rate = float(num) / float(den or 1)
        return rate if rate > 0 else None
    except Exception:  # noqa: BLE001 - advisory only
        return None


def make_video_proxy(video_path, ffmpeg=None):
    """Generate one video's wall proxy synchronously; returns
    the proxy path, or None when generation is impossible or
    fails (ffmpeg missing, an unreadable source, a non-zero
    exit). An up-to-date proxy (at least as new as its
    original) is left alone and returned. The encode goes to
    a temporary name and is renamed over the destination, so
    a tile never plays a half-written proxy."""
    src = _web.Path(video_path)
    if not src.exists() or src.name.endswith(PROXY_SUFFIX):
        return None
    ffmpeg = ffmpeg or audit.find_ffmpeg()
    if not ffmpeg:
        return None
    dst = video_proxy_path(src)
    try:
        if dst.exists() \
                and dst.stat().st_mtime >= src.stat().st_mtime:
            return dst
    except OSError:
        return None
    filters = [f"scale='min({PROXY_MAX_WIDTH},iw)':-2"]
    fps = _video_fps(src)
    if fps and fps > PROXY_MAX_FPS:
        filters.append(f"fps={PROXY_MAX_FPS}")
    filters.append("format=yuv420p")
    tmp = dst.with_name(dst.stem + ".tmp.mp4")
    cmd = [ffmpeg, "-y", "-v", "error", "-i", str(src),
           "-vf", ",".join(filters),
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "32",
           "-c:a", "aac", "-b:a", "48k",
           "-movflags", "+faststart", str(tmp)]
    try:
        proc = subprocess.run(cmd, capture_output=True,
                              text=True, timeout=3600)
        if proc.returncode != 0 or not tmp.exists() \
                or tmp.stat().st_size == 0:
            raise ValueError(
                f"ffmpeg exited {proc.returncode}: "
                f"{(proc.stderr or '')[-200:]}")
        os.replace(tmp, dst)
    except Exception:  # noqa: BLE001 - the original stays in use
        try:
            tmp.unlink()
        except OSError:
            pass
        return None
    return dst


_PROXY_INFLIGHT = set()
_PROXY_LOCK = threading.Lock()
_PROXY_SEMA = threading.Semaphore(2)


def _proxy_fresh(video_path):
    """True when a usable proxy exists for the video: present
    and at least as new as the original it was made from."""
    src = _web.Path(video_path)
    dst = video_proxy_path(src)
    try:
        return dst.exists() \
            and dst.stat().st_mtime >= src.stat().st_mtime
    except OSError:
        return False


def ensure_video_proxy(cfg, video_path):
    """Queue background generation of one video's wall proxy
    (v69). Returns True when a generation was queued. Never
    blocks: the encode runs on a daemon thread, at most two
    at a time, and a video already queued is not queued
    twice. A failure is silent — the original stays in use
    and the next pass queues it again."""
    src = _web.Path(video_path)
    if src.name.endswith(PROXY_SUFFIX) or not src.exists() \
            or _proxy_fresh(src):
        return False
    key = str(src)
    with _PROXY_LOCK:
        if key in _PROXY_INFLIGHT:
            return False
        _PROXY_INFLIGHT.add(key)

    def run():
        try:
            with _PROXY_SEMA:
                make_video_proxy(src)
        except Exception:  # noqa: BLE001 - background, advisory
            pass
        finally:
            with _PROXY_LOCK:
                _PROXY_INFLIGHT.discard(key)

    threading.Thread(target=run, daemon=True).start()
    return True


def queue_missing_proxies(cfg):
    """Queue proxies for every downloaded video that lacks a
    fresh one (v69): the videos folder (unit and attempt
    takes) and the demo folder. Returns how many were
    queued. Called by the automatic pass, so videos
    downloaded before v69 gain proxies without the teacher
    doing anything."""
    n = 0
    for folder in (audit.data_dir(cfg) / "videos", _web.demo_dir(cfg)):
        try:
            files = sorted(folder.glob("*.mp4")) \
                if folder.exists() else []
        except OSError:
            files = []
        for f in files:
            if ensure_video_proxy(cfg, f):
                n += 1
            ensure_video_sprite(cfg, f)
    return n


def _proxy_url_for(video_path, route_prefix):
    """The media URL of a video file's wall proxy when a fresh
    one exists, else None (v69)."""
    if _proxy_fresh(video_path):
        return f"{route_prefix}/{video_proxy_path(video_path).name}"
    return None


# scrub filmstrip sprites (P8)
SPRITE_SUFFIX, SPRITE_COLS, SPRITE_ROWS = ".sprite.jpg", 6, 6
SPRITE_COUNT, SPRITE_FRAME_W, SPRITE_FRAME_H = 36, 160, 90
_SPRITE_INFLIGHT, _SPRITE_LOCK, _SPRITE_SEMA = set(), threading.Lock(), threading.Semaphore(2)

def video_sprite_path(video_path):
    p = _web.Path(video_path)
    return p.with_name(p.stem + SPRITE_SUFFIX)

def _video_duration(path):
    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            proc = subprocess.run([ffprobe, "-v", "error", "-show_entries", "format=duration",
                "-of", "csv=p=0", str(path)], capture_output=True, text=True, timeout=60)
            lines = (proc.stdout or "").strip().splitlines()
            if lines and float(lines[0].strip()) > 0:
                return float(lines[0].strip())
        except Exception:  # noqa: BLE001
            pass
    kfs = mp4_keyframes(path)
    return float(kfs[-1]) if (kfs and kfs[-1] > 0) else None

def _sprite_fresh(video_path):
    src, dst = _web.Path(video_path), video_sprite_path(video_path)
    try:
        return dst.exists() and dst.stat().st_size > 0 and dst.stat().st_mtime >= src.stat().st_mtime
    except OSError:
        return False

def make_video_sprite(video_path, ffmpeg=None):
    src = _web.Path(video_path)
    if not src.exists() or src.name.endswith(PROXY_SUFFIX) or src.name.endswith(SPRITE_SUFFIX):
        return None
    if _sprite_fresh(src):
        return video_sprite_path(src)
    ffmpeg = ffmpeg or audit.find_ffmpeg()
    dur = _video_duration(src) if ffmpeg else None
    if not ffmpeg or not dur or dur <= 0:
        return None
    dst = video_sprite_path(src)
    vf = (f"fps={SPRITE_COUNT / max(dur, 0.2):.6f},scale={SPRITE_FRAME_W}:{SPRITE_FRAME_H}"
          f":force_original_aspect_ratio=decrease,pad={SPRITE_FRAME_W}:{SPRITE_FRAME_H}:(ow-iw)/2:(oh-ih)/2:black,"
          f"tile={SPRITE_COLS}x{SPRITE_ROWS}")
    tmp = dst.with_name(dst.stem + ".tmp.jpg")
    try:
        proc = subprocess.run([ffmpeg, "-y", "-v", "error", "-i", str(src), "-vf", vf,
            "-frames:v", "1", "-q:v", "6", str(tmp)], capture_output=True, text=True, timeout=300)
        if proc.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
            raise ValueError(f"ffmpeg exited {proc.returncode}")
        os.replace(tmp, dst)
    except Exception:  # noqa: BLE001
        try:
            tmp.unlink()
        except OSError:
            pass
        return None
    return dst

def ensure_video_sprite(cfg, video_path):
    src = _web.Path(video_path)
    if src.name.endswith(PROXY_SUFFIX) or src.name.endswith(SPRITE_SUFFIX) or not src.exists() or _sprite_fresh(src):
        return False
    key = str(src)
    with _SPRITE_LOCK:
        if key in _SPRITE_INFLIGHT:
            return False
        _SPRITE_INFLIGHT.add(key)
    def run():
        try:
            with _SPRITE_SEMA:
                make_video_sprite(src)
        except Exception:  # noqa: BLE001
            pass
        finally:
            with _SPRITE_LOCK:
                _SPRITE_INFLIGHT.discard(key)
    threading.Thread(target=run, daemon=True).start()
    return True

def queue_missing_sprites(cfg):
    n = 0
    for folder in (audit.data_dir(cfg) / "videos", _web.demo_dir(cfg)):
        try:
            files = sorted(folder.glob("*.mp4")) if folder.exists() else []
        except OSError:
            files = []
        for f in files:
            if ensure_video_sprite(cfg, f):
                n += 1
    return n

def _sprite_info_for(video_path, route_prefix):
    if _sprite_fresh(video_path):
        return {"url": f"{route_prefix}/{video_sprite_path(video_path).name}", "cols": SPRITE_COLS,
                "rows": SPRITE_ROWS, "count": SPRITE_COUNT, "w": SPRITE_FRAME_W, "h": SPRITE_FRAME_H}
    return None


_KF_CACHE_MAX = 512
_KF_CACHE = {}
_KF_CACHE_LOCK = threading.Lock()


def _iter_mp4_boxes(fh, start, end):
    """Yield (box_type_bytes, payload_start, box_end) for ISO BMFF boxes in [start, end)."""
    pos = start
    while pos + 8 <= end:
        fh.seek(pos)
        hdr = fh.read(8)
        if len(hdr) < 8:
            break
        size, btype = struct.unpack(">I4s", hdr)
        hdr_len = 8
        if size == 1:
            ext = fh.read(8)
            if len(ext) < 8:
                break
            size = struct.unpack(">Q", ext)[0]
            hdr_len = 16
        elif size == 0:
            size = end - pos
        if size < hdr_len:
            break
        box_end = min(pos + size, end)
        yield btype, pos + hdr_len, box_end
        if box_end <= pos:
            break
        pos = box_end


def _parse_mp4_keyframes(path):
    """Pure-Python MP4 sync-sample (stss) keyframe extractor (stdlib struct only).

    Seeks past mdat so large files parse in ~1-2 ms. Returns a sorted list of
    keyframe timestamps in seconds for the first video track, or [] for
    fragmented MP4s, non-MP4s (WebM/MKV), or unreadable files.
    """
    try:
        file_size = path.stat().st_size
    except OSError:
        return []
    if file_size < 16:
        return []
    try:
        with open(path, "rb") as fh:
            moov_span = None
            has_moof = False
            for btype, pstart, bend in _iter_mp4_boxes(fh, 0, file_size):
                if btype == b"moov":
                    moov_span = (pstart, bend)
                elif btype == b"moof":
                    has_moof = True
            if moov_span is None:
                return []
            for ttype, tpstart, tbend in _iter_mp4_boxes(fh, moov_span[0], moov_span[1]):
                if ttype != b"trak":
                    continue
                mdia_span = None
                for ctype, cpstart, cbend in _iter_mp4_boxes(fh, tpstart, tbend):
                    if ctype == b"mdia":
                        mdia_span = (cpstart, cbend)
                        break
                if mdia_span is None:
                    continue
                timescale = 0
                is_video = False
                minf_span = None
                for mtype, mpstart, mbend in _iter_mp4_boxes(fh, mdia_span[0], mdia_span[1]):
                    if mtype == b"mdhd":
                        fh.seek(mpstart)
                        raw = fh.read(min(32, mbend - mpstart))
                        if len(raw) >= 16:
                            ver = raw[0]
                            if ver == 0 and len(raw) >= 16:
                                timescale = struct.unpack(">I", raw[12:16])[0]
                            elif ver == 1 and len(raw) >= 24:
                                timescale = struct.unpack(">I", raw[20:24])[0]
                    elif mtype == b"hdlr":
                        fh.seek(mpstart)
                        raw = fh.read(min(12, mbend - mpstart))
                        if len(raw) >= 12 and raw[8:12] == b"vide":
                            is_video = True
                    elif mtype == b"minf":
                        minf_span = (mpstart, mbend)
                if not is_video or timescale <= 0 or minf_span is None:
                    continue
                stbl_span = None
                for ntype, npstart, nbend in _iter_mp4_boxes(fh, minf_span[0], minf_span[1]):
                    if ntype == b"stbl":
                        stbl_span = (npstart, nbend)
                        break
                if stbl_span is None:
                    continue
                stts_entries = []
                stss_indices = None
                for stype, spstart, sbend in _iter_mp4_boxes(fh, stbl_span[0], stbl_span[1]):
                    if stype == b"stts":
                        fh.seek(spstart)
                        hdr = fh.read(8)
                        if len(hdr) < 8:
                            continue
                        count = struct.unpack(">I", hdr[4:8])[0]
                        max_entries = max(0, (sbend - spstart - 8) // 8)
                        count = min(count, max_entries)
                        buf = fh.read(count * 8)
                        for i in range(0, len(buf) - 7, 8):
                            sc, sd = struct.unpack(">II", buf[i:i + 8])
                            stts_entries.append((sc, sd))
                    elif stype == b"stss":
                        fh.seek(spstart)
                        hdr = fh.read(8)
                        if len(hdr) < 8:
                            continue
                        count = struct.unpack(">I", hdr[4:8])[0]
                        max_entries = max(0, (sbend - spstart - 8) // 4)
                        count = min(count, max_entries)
                        buf = fh.read(count * 4)
                        stss_indices = [
                            struct.unpack(">I", buf[i:i + 4])[0]
                            for i in range(0, len(buf) - 3, 4)
                        ]
                if not stts_entries or not stss_indices:
                    return []
                if has_moof and len(stss_indices) == 0:
                    return []
                targets = sorted(set(i for i in stss_indices if i >= 1))
                if not targets:
                    return []
                keyframes = []
                t_idx = 0
                sample_no = 1
                pts = 0
                for sc, sd in stts_entries:
                    if t_idx >= len(targets):
                        break
                    end_sample = sample_no + sc
                    while t_idx < len(targets) and targets[t_idx] < end_sample:
                        offset = targets[t_idx] - sample_no
                        kf_pts = pts + offset * sd
                        keyframes.append(round(kf_pts / timescale, 6))
                        t_idx += 1
                    pts += sc * sd
                    sample_no = end_sample
                return keyframes
    except (OSError, struct.error, ValueError):
        return []
    return []


def mp4_keyframes(video_path):
    """Return cached sorted MP4 keyframe timestamps (seconds), or [] on fallback."""
    if not video_path:
        return []
    p = Path(video_path)
    try:
        st = p.stat()
    except OSError:
        return []
    ckey = (str(p), st.st_mtime_ns, st.st_size)
    with _KF_CACHE_LOCK:
        hit = _KF_CACHE.get(ckey)
        if hit is not None:
            return list(hit)
    kfs = _parse_mp4_keyframes(p)
    with _KF_CACHE_LOCK:
        if len(_KF_CACHE) >= _KF_CACHE_MAX:
            _KF_CACHE.pop(next(iter(_KF_CACHE)))
        _KF_CACHE[ckey] = tuple(kfs)
    return kfs


def _proxy_keyframes_for(video_path):
    """Return cached MP4 keyframe timestamps for a fresh wall proxy, else []."""
    if _proxy_fresh(video_path):
        return mp4_keyframes(video_proxy_path(video_path))
    return []


def download_youtube_medium(cfg, user_id, youtube_url):
    """Download one YouTube video at medium resolution (at most 480 px
    high, SDR, merged to MP4) into the data folder's videos/
    directory. Tries the visionos client first, then android (the
    order verified on this network: visionos returns the full
    format list)."""
    import subprocess
    # v55: the link comes from the student's submission HTML and is
    # attacker-controlled. Accept only a link that parses as a
    # YouTube video, download the canonical watch address built
    # from its ID, and put "--" before it: a value beginning with
    # "-" would otherwise be read by yt-dlp as its own options
    # (e.g. --exec), and a non-YouTube address would be fetched by
    # its generic extractor.
    vid = audit.youtube_video_id(youtube_url)
    if not vid:
        raise ValueError(
            f"not a YouTube video link: {str(youtube_url)[:80]!r}")
    youtube_url = f"https://www.youtube.com/watch?v={vid}"
    ytdlp = _web.find_ytdlp()
    if not ytdlp:
        raise ValueError(
            "yt-dlp is not installed on this computer. Install it "
            "with: uv tool install yt-dlp — then restart the app.")
    videos_dir = audit.data_dir(cfg) / "videos"
    videos_dir.mkdir(exist_ok=True)
    safe_id = str(user_id).replace(":", "_")
    out_tmpl = str(videos_dir / f"{safe_id}.%(ext)s")
    target = videos_dir / f"{safe_id}.mp4"
    ffmpeg = audit.find_ffmpeg()
    ffmpeg_args = ["--ffmpeg-location", str(ffmpeg)] if ffmpeg else []
    errors = []
    for client in ("visionos", "android", None):
        client_args = (
            ["--extractor-args", f"youtube:player_client={client}"]
            if client else []
        )
        cmd = [ytdlp, "--no-playlist", "--no-warnings",
               *client_args,
               *ffmpeg_args,
               "-f", YTDLP_FORMAT,
               "--merge-output-format", "mp4", "-o", out_tmpl,
               "--", youtube_url]
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              timeout=1200)
        if proc.returncode == 0 and target.exists():
            _record_video_format(cfg, target)
            _record_video_source(cfg, target, vid)
            # v69: the wall proxy is queued in the background;
            # the download itself never waits for the encode.
            ensure_video_proxy(cfg, target)
            ensure_video_sprite(cfg, target)
            return {"file": str(target), "bytes": target.stat().st_size,
                    "client": client or "default"}
        errors.append(f"{client or 'default'}: {(proc.stderr or proc.stdout)[-300:]}")
    raise ValueError("download failed — " + " | ".join(errors))


