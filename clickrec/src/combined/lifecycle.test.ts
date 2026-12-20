import { describe, expect, it } from 'vitest';
import {
  closedFileFor,
  findOrphanIntermediates,
  formatHomeworkExportName,
  formatMainOnlyExportName,
  intermediateFileFor,
  nextExportNumber,
  planRecovery,
  recoveredTakeRecord,
  sanitizeExportBaseName,
  verifyClosedFile,
} from './lifecycle';
import { createProjectManifest, type ProjectFormat } from './project';

const format: ProjectFormat = {
  resolution: '1080p30',
  width: 1920,
  height: 1080,
  fps: 30,
  layout: 'pip-br',
};

describe('orphan intermediate recovery', () => {
  it('finds intermediates with no matching closed MP4', () => {
    const files = [
      intermediateFileFor('take-a'),
      closedFileFor('take-a'), // closed: not an orphan
      intermediateFileFor('take-b'), // orphan
      'project.json',
    ];
    expect(findOrphanIntermediates(files)).toEqual([intermediateFileFor('take-b')]);
  });

  it('plans an automatic close for each orphan, flagging manifest membership', () => {
    const manifest = createProjectManifest('H', format, 'p1', 0);
    const plan = planRecovery(
      [intermediateFileFor('take-b'), intermediateFileFor('take-c')],
      manifest,
    );
    expect(plan).toHaveLength(2);
    expect(plan[0]).toEqual({
      takeId: 'take-b',
      intermediateFile: intermediateFileFor('take-b'),
      closedFile: closedFileFor('take-b'),
      inManifest: false,
    });
    const record = recoveredTakeRecord(plan[0], 999, 42, 1234);
    expect(record.status).toBe('recovered');
    expect(record.closedFile).toBe(closedFileFor('take-b'));
  });

  it('verifies a closed file by size and read-back duration', () => {
    expect(verifyClosedFile({ sizeBytes: 100, durationSec: 100.4 }, 100).ok).toBe(true);
    expect(verifyClosedFile({ sizeBytes: 0, durationSec: 100 }, 100).ok).toBe(false);
    expect(verifyClosedFile({ sizeBytes: 100, durationSec: null }, 100).ok).toBe(false);
    const bad = verifyClosedFile({ sizeBytes: 100, durationSec: 40 }, 100);
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(' ')).toContain('does not match');
  });
});

describe('dual export naming', () => {
  it('sanitizes base names, strips accidental suffixes/extensions, and formats unmistakable PiP vs Main-Only names', () => {
    expect(sanitizeExportBaseName('CHE 234 HW 2.mp4')).toBe('CHE 234 HW 2');
    expect(
      sanitizeExportBaseName('CHE 234 HW 2 — SUBMIT FOR HOMEWORK (with PiP) 3.mp4'),
    ).toBe('CHE 234 HW 2');
    expect(
      sanitizeExportBaseName('CHE 234 HW 2 — Main Screen Only (NO PiP - do not submit) 2'),
    ).toBe('CHE 234 HW 2');
    expect(sanitizeExportBaseName('///:*?   ', 'FallbackName')).toBe('FallbackName');

    expect(formatHomeworkExportName('CHE 234 HW 2', 1)).toBe(
      'CHE 234 HW 2 — SUBMIT FOR HOMEWORK (with PiP) 1.mp4',
    );
    expect(formatMainOnlyExportName('CHE 234 HW 2', 1)).toBe(
      'CHE 234 HW 2 — Main Screen Only (NO PiP - do not submit) 1.mp4',
    );
  });

  it('picks the next free shared counter across both PiP and Main-Only filenames', () => {
    expect(nextExportNumber([], 'HW2')).toBe(1);
    expect(
      nextExportNumber(['HW2 — SUBMIT FOR HOMEWORK (with PiP) 1.mp4'], 'HW2'),
    ).toBe(2);
    expect(
      nextExportNumber(
        [
          'hw2 — submit for homework (with pip) 1.mp4',
          'HW2 — Main Screen Only (NO PiP - do not submit) 2.mp4',
        ],
        'HW2',
      ),
    ).toBe(3);
  });
});
