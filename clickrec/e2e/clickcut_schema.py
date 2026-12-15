"""Strict validator for ClickCut SerializedProjectSession v1 (.clickcut.json).

Matches the exact TypeScript schema and runtime invariants in:
- clickcut/src/types/project.ts (SerializedProjectSession, SerializedTakeState, ProjectSettings, Marker, Segment)
- clickcut/src/storage/sessionStore.ts (parseProjectJson)
- clickcut/src/core/timeline.ts (buildSegmentsFromMarkers for segmentRule: 'alternating')
"""

from __future__ import annotations

import json
import math
from typing import Any

VALID_SORT_MODES = frozenset({"obs_filename", "file_modified", "manual"})
VALID_PADDING_MODES = frozenset({"symmetric-all", "edge-only", "asymmetric"})
VALID_MARKER_SOURCES = frozenset({"auto", "manual"})
VALID_SEGMENT_ROLES = frozenset({"bookend-start", "middle", "bookend-end"})
VALID_MEDIA_EXTENSIONS = (".mp4", ".webm")


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def validate_clickcut_session(
    data: Any,
    *,
    expected_filename: str | None = None,
    min_markers: int = 0,
) -> list[str]:
    """Validate a parsed .clickcut.json object against ClickCut v1 contracts.

    Returns a list of human-readable schema violation strings (empty means valid).
    """
    errors: list[str] = []

    if not isinstance(data, dict):
        return [f"Root JSON value must be an object, got {type(data).__name__}"]

    # Top-level fields
    version = data.get("version")
    if not (_is_strict_int(version) and version == 1):
        errors.append(f"version must be strict integer 1, got {version!r}")

    saved_at = data.get("savedAt")
    if not (_is_finite_number(saved_at) and saved_at > 0):
        errors.append(f"savedAt must be a finite positive number, got {saved_at!r}")

    sort_mode = data.get("sortMode")
    if sort_mode not in VALID_SORT_MODES:
        errors.append(
            f"sortMode must be one of {sorted(VALID_SORT_MODES)}, got {sort_mode!r}"
        )

    trim_applied = data.get("trimApplied")
    if not isinstance(trim_applied, bool):
        errors.append(f"trimApplied must be a boolean, got {trim_applied!r}")

    # Settings validation
    settings = data.get("settings")
    if not isinstance(settings, dict):
        errors.append(f"settings must be an object, got {type(settings).__name__}")
    else:
        seg_rule = settings.get("segmentRule")
        if seg_rule != "alternating":
            errors.append(
                f"settings.segmentRule must be 'alternating', got {seg_rule!r}"
            )

        pad_mode = settings.get("paddingMode")
        if pad_mode not in VALID_PADDING_MODES:
            errors.append(
                f"settings.paddingMode must be one of {sorted(VALID_PADDING_MODES)}, "
                f"got {pad_mode!r}"
            )

        for key in ("globalClickPaddingSec", "preClickPaddingSec", "postClickPaddingSec"):
            val = settings.get(key)
            if not (_is_finite_number(val) and val >= 0):
                errors.append(
                    f"settings.{key} must be a finite number >= 0, got {val!r}"
                )

        default_hpf = settings.get("defaultHpfCutoffHz")
        if not (_is_finite_number(default_hpf) and default_hpf > 0):
            errors.append(
                f"settings.defaultHpfCutoffHz must be a finite number > 0, got {default_hpf!r}"
            )

        default_track = settings.get("defaultAudioTrackIndex")
        if not (_is_strict_int(default_track) and default_track >= 0):
            errors.append(
                f"settings.defaultAudioTrackIndex must be an int >= 0, got {default_track!r}"
            )

    # Takes validation
    takes = data.get("takes")
    if not isinstance(takes, list) or len(takes) == 0:
        errors.append("takes must be a non-empty array")
        return errors

    take0 = takes[0]
    if not isinstance(take0, dict):
        errors.append(f"takes[0] must be an object, got {type(take0).__name__}")
        return errors

    filename = take0.get("filename")
    if not isinstance(filename, str) or not filename.strip():
        errors.append(f"takes[0].filename must be a non-empty string, got {filename!r}")
    else:
        if not filename.lower().endswith(VALID_MEDIA_EXTENSIONS):
            errors.append(
                f"takes[0].filename must end with .mp4 or .webm, got {filename!r}"
            )
        if expected_filename is not None and filename != expected_filename:
            errors.append(
                f"takes[0].filename mismatch: expected {expected_filename!r}, got {filename!r}"
            )

    file_size = take0.get("fileSize")
    if not (_is_strict_int(file_size) and file_size > 0):
        errors.append(f"takes[0].fileSize must be a strict int > 0, got {file_size!r}")

    track_idx = take0.get("selectedAudioTrackIndex")
    if not (_is_strict_int(track_idx) and track_idx >= 0):
        errors.append(
            f"takes[0].selectedAudioTrackIndex must be a strict int >= 0, got {track_idx!r}"
        )

    sensitivity = take0.get("sensitivity")
    if not (_is_finite_number(sensitivity) and 0.0 <= sensitivity <= 1.0):
        errors.append(
            f"takes[0].sensitivity must be a finite number in [0, 1], got {sensitivity!r}"
        )

    hpf_cutoff = take0.get("hpfCutoffHz")
    if not (_is_finite_number(hpf_cutoff) and hpf_cutoff > 0):
        errors.append(
            f"takes[0].hpfCutoffHz must be a finite number > 0, got {hpf_cutoff!r}"
        )

    click_pad = take0.get("clickPaddingSec")
    if not (_is_finite_number(click_pad) and click_pad >= 0):
        errors.append(
            f"takes[0].clickPaddingSec must be a finite number >= 0, got {click_pad!r}"
        )

    # Markers validation
    markers = take0.get("markers")
    markers_valid = True
    if not isinstance(markers, list):
        errors.append(f"takes[0].markers must be an array, got {type(markers).__name__}")
        markers_valid = False
    else:
        if len(markers) < min_markers:
            errors.append(
                f"takes[0].markers length must be >= {min_markers}, got {len(markers)}"
            )
        prev_time: float | None = None
        for idx, marker in enumerate(markers):
            if not isinstance(marker, dict):
                errors.append(f"takes[0].markers[{idx}] must be an object")
                markers_valid = False
                continue
            mid = marker.get("id")
            if not isinstance(mid, str) or not mid.strip():
                errors.append(f"takes[0].markers[{idx}].id must be a non-empty string")
            mtime = marker.get("time")
            if not (_is_finite_number(mtime) and mtime >= 0):
                errors.append(
                    f"takes[0].markers[{idx}].time must be a finite number >= 0, got {mtime!r}"
                )
                markers_valid = False
            else:
                if prev_time is not None and mtime < prev_time:
                    errors.append(
                        f"takes[0].markers[{idx}].time ({mtime}) is less than previous "
                        f"marker time ({prev_time}); markers must be monotonically non-decreasing"
                    )
                prev_time = float(mtime)
            msource = marker.get("source")
            if msource not in VALID_MARKER_SOURCES:
                errors.append(
                    f"takes[0].markers[{idx}].source must be 'auto' or 'manual', got {msource!r}"
                )
            for opt_key in ("crestFactor", "peak"):
                if opt_key in marker and marker[opt_key] is not None:
                    if not _is_finite_number(marker[opt_key]):
                        errors.append(
                            f"takes[0].markers[{idx}].{opt_key} must be a finite number"
                        )

    # Segments validation
    segments = take0.get("segments")
    if not isinstance(segments, list) or len(segments) == 0:
        errors.append("takes[0].segments must be a non-empty array")
        return errors

    prev_start: float | None = None
    segments_struct_valid = True
    for idx, seg in enumerate(segments):
        if not isinstance(seg, dict):
            errors.append(f"takes[0].segments[{idx}] must be an object")
            segments_struct_valid = False
            continue
        sid = seg.get("id")
        if not isinstance(sid, str) or not sid.strip():
            errors.append(f"takes[0].segments[{idx}].id must be a non-empty string")
        start = seg.get("start")
        end = seg.get("end")
        if not (_is_finite_number(start) and start >= 0):
            errors.append(
                f"takes[0].segments[{idx}].start must be a finite number >= 0, got {start!r}"
            )
            segments_struct_valid = False
        if not (_is_finite_number(end) and end >= 0):
            errors.append(
                f"takes[0].segments[{idx}].end must be a finite number >= 0, got {end!r}"
            )
            segments_struct_valid = False
        if _is_finite_number(start) and _is_finite_number(end):
            if end < start:
                errors.append(
                    f"takes[0].segments[{idx}].end ({end}) < start ({start})"
                )
            if prev_start is not None and start < prev_start - 1e-6:
                errors.append(
                    f"takes[0].segments[{idx}].start ({start}) is out of order (< {prev_start})"
                )
            prev_start = float(start)
        role = seg.get("role")
        if role not in VALID_SEGMENT_ROLES:
            errors.append(
                f"takes[0].segments[{idx}].role must be one of {sorted(VALID_SEGMENT_ROLES)}, "
                f"got {role!r}"
            )
            segments_struct_valid = False
        excluded = seg.get("excluded")
        if not isinstance(excluded, bool):
            errors.append(
                f"takes[0].segments[{idx}].excluded must be a boolean, got {excluded!r}"
            )
            segments_struct_valid = False

    # Alternating rule consistency check (matching clickcut/src/core/timeline.ts)
    if markers_valid and segments_struct_valid:
        n_markers = len(markers)
        if n_markers == 0:
            if len(segments) != 1:
                errors.append(
                    f"0 markers under 'alternating' rule must produce 1 segment, got {len(segments)}"
                )
            else:
                if segments[0]["role"] != "middle":
                    errors.append(
                        f"0-marker segment[0].role must be 'middle', got {segments[0]['role']!r}"
                    )
                if segments[0]["excluded"] is not False:
                    errors.append(
                        "0-marker segment[0].excluded must be False"
                    )
        elif n_markers == 1:
            if len(segments) != 2:
                errors.append(
                    f"1 marker under 'alternating' rule must produce 2 segments, got {len(segments)}"
                )
            else:
                if segments[0]["role"] != "bookend-start" or segments[0]["excluded"] is not True:
                    errors.append(
                        "1-marker segment[0] must have role='bookend-start' and excluded=True"
                    )
                if segments[1]["role"] != "middle" or segments[1]["excluded"] is not False:
                    errors.append(
                        "1-marker segment[1] must have role='middle' and excluded=False"
                    )
        else:
            expected_count = n_markers + 1
            if len(segments) != expected_count:
                errors.append(
                    f"{n_markers} markers under 'alternating' rule must produce "
                    f"{expected_count} segments, got {len(segments)}"
                )
            else:
                if segments[0]["role"] != "bookend-start" or segments[0]["excluded"] is not True:
                    errors.append(
                        "segments[0] must have role='bookend-start' and excluded=True"
                    )
                for j in range(1, n_markers):
                    expected_excl = (j - 1) % 2 == 1
                    if segments[j]["role"] != "middle":
                        errors.append(
                            f"segments[{j}].role must be 'middle', got {segments[j]['role']!r}"
                        )
                    if segments[j]["excluded"] is not expected_excl:
                        errors.append(
                            f"segments[{j}].excluded must be {expected_excl} for alternating rule, "
                            f"got {segments[j]['excluded']!r}"
                        )
                if segments[-1]["role"] != "bookend-end" or segments[-1]["excluded"] is not True:
                    errors.append(
                        "last segment must have role='bookend-end' and excluded=True"
                    )

    return errors


def parse_and_validate_clickcut_json(
    raw_text: str,
    *,
    expected_filename: str | None = None,
    min_markers: int = 0,
) -> tuple[dict[str, Any] | None, list[str]]:
    """Parse raw JSON text and validate against ClickCut v1 schema."""
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        return None, [f"Invalid JSON: {exc}"]
    errors = validate_clickcut_session(
        parsed,
        expected_filename=expected_filename,
        min_markers=min_markers,
    )
    return (parsed if isinstance(parsed, dict) else None), errors
