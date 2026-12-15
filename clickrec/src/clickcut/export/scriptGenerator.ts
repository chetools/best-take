import { computeKeptIntervals } from '../core/timeline';
import { ProjectSettings, Take } from '../types/project';

export interface CutlistTakeEntry {
  index: number;
  filename: string;
  durationSec: number;
  audioTrackIndex: number;
  keptIntervals: Array<{ start: number; end: number }>;
  markersSec: number[];
}

export interface CutlistDocument {
  schemaVersion: 1;
  generatedAt: string;
  outputFilename: string;
  settings: {
    segmentRule: ProjectSettings['segmentRule'];
    paddingMode: ProjectSettings['paddingMode'];
    globalClickPaddingSec: number;
    preClickPaddingSec: number;
    postClickPaddingSec: number;
  };
  takes: CutlistTakeEntry[];
}

export function buildCutlistDocument(
  takes: Take[],
  settings: ProjectSettings,
  outputFilename = 'clickcut_export.mp4',
): CutlistDocument {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    outputFilename,
    settings: {
      segmentRule: settings.segmentRule,
      paddingMode: settings.paddingMode,
      globalClickPaddingSec: settings.globalClickPaddingSec,
      preClickPaddingSec: settings.preClickPaddingSec,
      postClickPaddingSec: settings.postClickPaddingSec,
    },
    takes: takes.map((take, index) => ({
      index,
      filename: take.filename,
      durationSec: Number(take.duration.toFixed(4)),
      audioTrackIndex: take.selectedAudioTrackIndex,
      keptIntervals: computeKeptIntervals(take, settings).map((iv) => ({
        start: Number(iv.start.toFixed(4)),
        end: Number(iv.end.toFixed(4)),
      })),
      markersSec: take.markers.map((m) => Number(m.time.toFixed(4))),
    })),
  };
}

function quotePosixSingle(str: string): string {
  return `'${str.replace(/'/g, `'"'"'`)}'`;
}

function quotePowerShellSingle(str: string): string {
  return `'${str.replace(/'/g, `''`)}'`;
}

export function generateMacLinuxScript(cutlist: CutlistDocument): string {
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    '# ClickCut Native Fallback Export Script (macOS / Linux)',
    '# Place this script and cutlist.json in the same directory as your OBS takes.',
    '',
    `OUT_FILE=${quotePosixSingle(cutlist.outputFilename)}`,
    'TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clickcut.XXXXXX")"',
    'trap \'rm -rf "$TMP_DIR"\' EXIT',
    'CONCAT_LIST="$TMP_DIR/concat.txt"',
    ': > "$CONCAT_LIST"',
    '',
    'HAS_SMARTCUT=0',
    'if command -v smartcut >/dev/null 2>&1; then',
    '  HAS_SMARTCUT=1',
    'fi',
    'if ! command -v ffmpeg >/dev/null 2>&1; then',
    '  echo "Error: ffmpeg is required on PATH." >&2',
    '  exit 1',
    'fi',
    '',
    'seg_idx=0',
    'cut_segment() {',
    '  local src="$1"',
    '  local start="$2"',
    '  local end="$3"',
    '  local audio_idx="$4"',
    '  local seg_out',
    '  seg_out="$(printf "%s/seg_%04d.mp4" "$TMP_DIR" "$seg_idx")"',
    '  seg_idx=$((seg_idx + 1))',
    '  if [[ ! -f "$src" ]]; then',
    '    echo "Missing input file: $src" >&2',
    '    exit 1',
    '  fi',
    '  if [[ "$HAS_SMARTCUT" -eq 1 && "$audio_idx" -eq 0 ]]; then',
    '    echo "[smartcut] $src [$start -> $end]"',
    '    smartcut "$src" "$seg_out" --keep "${start},${end}"',
    '  else',
    '    echo "[ffmpeg]   $src [$start -> $end] (audio track $audio_idx)"',
    '    ffmpeg -hide_banner -loglevel warning -y \\',
    '      -ss "$start" -to "$end" -i "$src" \\',
    '      -map 0:v:0 -map "0:a:${audio_idx}?" \\',
    '      -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p \\',
    '      -c:a aac -ar 48000 -ac 2 -b:a 160k \\',
    '      -avoid_negative_ts make_zero "$seg_out"',
    '  fi',
    '  printf "file \'%s\'\\n" "$seg_out" >> "$CONCAT_LIST"',
    '}',
    '',
  ];

  for (const take of cutlist.takes) {
    for (const iv of take.keptIntervals) {
      lines.push(
        `cut_segment ${quotePosixSingle(take.filename)} ${iv.start.toFixed(4)} ${iv.end.toFixed(4)} ${take.audioTrackIndex}`,
      );
    }
  }

  lines.push(
    '',
    'if [[ ! -s "$CONCAT_LIST" ]]; then',
    '  echo "Error: no kept segments to export." >&2',
    '  exit 1',
    'fi',
    '',
    'echo "Stitching final MP4 -> $OUT_FILE"',
    'ffmpeg -hide_banner -loglevel warning -y -f concat -safe 0 -i "$CONCAT_LIST" \\',
    '  -c:v copy -c:a aac -ar 48000 -ac 2 -b:a 160k -movflags +faststart "$OUT_FILE"',
    'echo "Done! Wrote $OUT_FILE"',
    '',
  );

  return lines.join('\n');
}

export function generateWindowsPowerShellScript(cutlist: CutlistDocument): string {
  const lines: string[] = [
    '$ErrorActionPreference = "Stop"',
    '# ClickCut Native Fallback Export Script (Windows PowerShell)',
    '# Place this script and cutlist.json in the same directory as your OBS takes.',
    '',
    `$OutFile = ${quotePowerShellSingle(cutlist.outputFilename)}`,
    '$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("clickcut_" + [System.Guid]::NewGuid().ToString("N"))',
    'New-Item -ItemType Directory -Path $TmpDir | Out-Null',
    '$ConcatFile = Join-Path $TmpDir "concat.txt"',
    '$HasSmartcut = [bool](Get-Command smartcut -ErrorAction SilentlyContinue)',
    'if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {',
    '  Write-Error "ffmpeg is required on PATH. Install via: winget install Gyan.FFmpeg"',
    '  exit 1',
    '}',
    '',
    '$Script:SegIdx = 0',
    'function Invoke-CutSegment {',
    '  param([string]$Src, [string]$Start, [string]$End, [int]$AudioIdx)',
    '  if (-not (Test-Path -LiteralPath $Src)) {',
    '    throw "Missing input file: $Src"',
    '  }',
    '  $segOut = Join-Path $TmpDir ("seg_{0:D4}.mp4" -f $Script:SegIdx)',
    '  $Script:SegIdx++',
    '  if ($HasSmartcut -and $AudioIdx -eq 0) {',
    '    Write-Host "[smartcut] $Src [$Start -> $End]"',
    '    & smartcut $Src $segOut --keep "$Start,$End"',
    '  } else {',
    '    Write-Host "[ffmpeg]   $Src [$Start -> $End] (audio track $AudioIdx)"',
    '    & ffmpeg -hide_banner -loglevel warning -y -ss $Start -to $End -i $Src `',
    '      -map 0:v:0 -map "0:a:${AudioIdx}?" `',
    '      -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p `',
    '      -c:a aac -ar 48000 -ac 2 -b:a 160k `',
    '      -avoid_negative_ts make_zero $segOut',
    '  }',
    '  if ($LASTEXITCODE -ne 0) { throw "Segment export failed for $Src" }',
    '  $escaped = $segOut.Replace("\'", "\'\\\'\'")',
    '  Add-Content -Path $ConcatFile -Value "file \'$escaped\'" -Encoding UTF8',
    '}',
    '',
    'try {',
  ];

  for (const take of cutlist.takes) {
    for (const iv of take.keptIntervals) {
      lines.push(
        `  Invoke-CutSegment -Src ${quotePowerShellSingle(take.filename)} -Start "${iv.start.toFixed(4)}" -End "${iv.end.toFixed(4)}" -AudioIdx ${take.audioTrackIndex}`,
      );
    }
  }

  lines.push(
    '  if (-not (Test-Path $ConcatFile)) { throw "No kept segments to export." }',
    '  Write-Host "Stitching final MP4 -> $OutFile"',
    '  & ffmpeg -hide_banner -loglevel warning -y -f concat -safe 0 -i $ConcatFile `',
    '    -c:v copy -c:a aac -ar 48000 -ac 2 -b:a 160k -movflags +faststart $OutFile',
    '  if ($LASTEXITCODE -ne 0) { throw "Final stitch failed." }',
    '  Write-Host "Done! Wrote $OutFile"',
    '} finally {',
    '  Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue',
    '}',
    '',
  );

  return lines.join('\n');
}

// IEEE 802.3 CRC32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  content: string | Uint8Array;
  unixPermissions?: number;
}

/**
 * Generates a clean standard ZIP archive (method 0 = STORE) with valid CRC-32
 * checksums and Unix mode bits so `export_mac_linux.sh` arrives executable.
 */
export function createUncompressedZip(entries: ZipEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes =
      typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const sum = crc32(dataBytes);
    const size = dataBytes.byteLength;

    // Local File Header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5421, true); // mod date
    lv.setUint32(14, sum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, dataBytes);

    // Central Directory File Header (46 bytes + name)
    const cdfh = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdfh.buffer);
    const mode = entry.unixPermissions ?? 0o100644;
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true); // Unix creator + v2.0
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true); // UTF-8
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, (mode << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    cdfh.set(nameBytes, 46);

    centralParts.push(cdfh);
    offset += lfh.byteLength + dataBytes.byteLength;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalBytes = offset + centralSize + eocd.byteLength;
  const archive = new Uint8Array(totalBytes);
  let pos = 0;
  for (const p of localParts) {
    archive.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    archive.set(p, pos);
    pos += p.byteLength;
  }
  archive.set(eocd, pos);
  return archive;
}

export function generateScriptBundle(
  takes: Take[],
  settings: ProjectSettings,
  outputFilename = 'clickcut_export.mp4',
): {
  cutlistJson: string;
  bashScript: string;
  powershellScript: string;
  zipBytes: Uint8Array;
} {
  const cutlist = buildCutlistDocument(takes, settings, outputFilename);
  const cutlistJson = `${JSON.stringify(cutlist, null, 2)}\n`;
  const bashScript = generateMacLinuxScript(cutlist);
  const powershellScript = generateWindowsPowerShellScript(cutlist);
  const zipBytes = createUncompressedZip([
    { name: 'cutlist.json', content: cutlistJson },
    { name: 'export_mac_linux.sh', content: bashScript, unixPermissions: 0o100755 },
    { name: 'export_windows.ps1', content: powershellScript },
  ]);

  return { cutlistJson, bashScript, powershellScript, zipBytes };
}
