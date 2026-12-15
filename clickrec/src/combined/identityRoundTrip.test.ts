/**
 * Round-trip proof for embedded take identity: a real MP4 is muxed
 * with the take id in its metadata tags (the same mediabunny call the
 * close path makes), the file is then treated as renamed, and the
 * identity read back from the file itself re-matches the take — with
 * its timeline segments untouched.
 */
import { describe, expect, it } from 'vitest';
import { ALL_FORMATS, BlobSource, BufferTarget, Input, Mp4OutputFormat, Output } from 'mediabunny';
import { decodeTakeIdTag, encodeTakeIdTag, matchFilesToTakes } from './identity';
import { createProjectManifest, type ProjectFormat } from './project';
import { insertTakeIntoTimeline } from './editState';

const FORMAT: ProjectFormat = {
  resolution: '1080p30',
  width: 1920,
  height: 1080,
  fps: 30,
  layout: 'pip-br',
};

async function muxTaggedMp4(takeId: string): Promise<Uint8Array> {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  output.setMetadataTags({ comment: encodeTakeIdTag(takeId) });
  await output.start();
  await output.finalize();
  if (!target.buffer) throw new Error('no output buffer');
  return new Uint8Array(target.buffer);
}

describe('embedded take identity round-trip', () => {
  it('writes the take id into a real MP4 and reads it back after a rename', async () => {
    const bytes = await muxTaggedMp4('take-roundtrip-1');
    const input = new Input({
      source: new BlobSource(new Blob([bytes as BlobPart], { type: 'video/mp4' })),
      formats: ALL_FORMATS,
    });
    const tags = await input.getMetadataTags();
    expect(decodeTakeIdTag(tags)).toBe('take-roundtrip-1');
  });

  it('a renamed file re-matches its take and the cuts stay in place', async () => {
    const bytes = await muxTaggedMp4('take-roundtrip-2');
    const input = new Input({
      source: new BlobSource(new Blob([bytes as BlobPart], { type: 'video/mp4' })),
      formats: ALL_FORMATS,
    });
    const embeddedId = decodeTakeIdTag(await input.getMetadataTags()) ?? undefined;

    let manifest = createProjectManifest('HW2', FORMAT, 'project-rt', 1000);
    manifest = {
      ...manifest,
      takes: [
        {
          id: 'take-roundtrip-2',
          intermediateFile: 'take-roundtrip-2.partial.webm',
          closedFile: 'take-roundtrip-2.mp4',
          durationSec: 42,
          sizeBytes: bytes.byteLength,
          status: 'closed',
          createdAt: 1000,
        },
      ],
    };
    manifest = {
      ...manifest,
      timeline: insertTakeIntoTimeline([], 'take-roundtrip-2', [
        { startSec: 0, endSec: 10 },
        { startSec: 20, endSec: 42 },
      ]),
    };

    const matches = matchFilesToTakes(manifest.takes, [
      {
        name: 'Introduction renamed by student.mp4',
        sizeBytes: bytes.byteLength,
        durationSec: 42,
        embeddedId,
      },
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe('found');
    expect(matches[0].renamed).toBe(true);
    expect(matches[0].matchedBy).toBe('embeddedId');
    // The timeline references the take id, not the filename, so the
    // rename leaves every cut exactly where it was.
    expect(manifest.timeline.map((s) => [s.startSec, s.endSec])).toEqual([
      [0, 10],
      [20, 42],
    ]);
  });
});
