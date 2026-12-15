import { describe, expect, it } from 'vitest';
import {
  closedNameForBase,
  counterFromRecordingFileName,
  filePrefixFromFolderName,
  intermediateNameForBase,
  recordingBaseName,
} from './takeNaming';

describe('filePrefixFromFolderName', () => {
  it('joins the words of "CHE 234 - Homework 2" in camel case, keeping the acronym and digits', () => {
    expect(filePrefixFromFolderName('CHE 234 - Homework 2')).toBe('CHE234Homework2');
  });

  it('capitalises a single lower-case word', () => {
    expect(filePrefixFromFolderName('recordings')).toBe('Recordings');
  });

  it('joins lower-case words with each first letter capitalised', () => {
    expect(filePrefixFromFolderName('my homework')).toBe('MyHomework');
  });

  it('keeps the rest of each word in its given case', () => {
    expect(filePrefixFromFolderName('CHE homework')).toBe('CHEHomework');
    expect(filePrefixFromFolderName('Homework TWO')).toBe('HomeworkTWO');
  });

  it('treats illegal file-name characters as word boundaries and removes them', () => {
    expect(filePrefixFromFolderName('CHE 234: Homework 2?')).toBe('CHE234Homework2');
    expect(filePrefixFromFolderName('a/b\\c*d"e<f>g|h')).toBe('ABCDEFGH');
  });

  it('removes underscores and control characters rather than keeping them as separators in the name', () => {
    expect(filePrefixFromFolderName('my_homeworkfiles')).toBe('MyHomeworkFiles');
  });

  it('falls back to "Recording" when nothing usable remains', () => {
    expect(filePrefixFromFolderName('')).toBe('Recording');
    expect(filePrefixFromFolderName(' - *? ')).toBe('Recording');
  });
});

describe('recordingBaseName', () => {
  it('separates the counter from the prefix with one dash', () => {
    expect(recordingBaseName('CHE 234 - Homework 2', 1)).toBe('CHE234Homework2-1');
    expect(recordingBaseName('CHE 234 - Homework 2', 2)).toBe('CHE234Homework2-2');
    expect(recordingBaseName('recordings', 1)).toBe('Recordings-1');
    expect(recordingBaseName('my homework', 1)).toBe('MyHomework-1');
    expect(recordingBaseName('???', 1)).toBe('Recording-1');
  });
});

describe('intermediate and closed names', () => {
  it('share the same base name; closing changes only the extension', () => {
    const base = recordingBaseName('CHE 234 - Homework 2', 3);
    expect(intermediateNameForBase(base)).toBe('CHE234Homework2-3.partial.webm');
    expect(closedNameForBase(base)).toBe('CHE234Homework2-3.mp4');
  });
});

describe('counterFromRecordingFileName', () => {
  it('reads the counter from closed and intermediate names', () => {
    expect(counterFromRecordingFileName('CHE234Homework2-12.mp4')).toBe(12);
    expect(counterFromRecordingFileName('CHE234Homework2-7.partial.webm')).toBe(7);
  });

  it('returns null for names with no counter (the old take-id names)', () => {
    expect(counterFromRecordingFileName('take-m3k2x-1-ab12cd34.mp4')).toBeNull();
    expect(counterFromRecordingFileName('plain.mp4')).toBeNull();
  });
});
