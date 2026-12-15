import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import HomeworkGuidance from './HomeworkGuidance';

/** The text a student actually sees: markup removed, entities decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ');
}

describe('HomeworkGuidance — rendered guidance text', () => {
  const text = visibleText(renderToStaticMarkup(createElement(HomeworkGuidance)));

  it('shows the example folder name with real quotation marks and dashes', () => {
    expect(text).toContain('“CHE 234 — Homework 2”');
  });

  it('contains no literal escape sequences or entity text', () => {
    expect(text).not.toMatch(/\\u[0-9a-fA-F]{4}/);
    expect(text).not.toContain('\\u');
    expect(text).not.toContain('&mdash;');
    expect(text).not.toContain('&#');
  });

  it('still states the whole-folder copy instruction', () => {
    expect(text).toContain('copy the whole homework folder');
    expect(text).toContain('project.json and project.backup.json');
    expect(text).toContain('Only the finished video you export goes to your teacher');
  });

  it('states the transfer principle, the return visit, and the marker cut length (Part B scope, 2026-12-06)', () => {
    expect(text).toContain('open this app in Chrome there and choose the copied folder');
    expect(text).toContain('in whatever way you normally move files (a USB stick, OneDrive, Google Drive)');
    expect(text).toContain('choose the same folder again and everything opens as you left it');
    expect(text).toContain('the new finished video gets the next number');
    expect(text).toContain('1 second before the click and 1 second after it, 2 seconds in total');
    expect(text).toContain('you never need to open them');
  });

  it('does not teach ordinary computing step by step (Part B locked scope)', () => {
    // No step-by-step USB route, no copy-back route, no OS-prompt instruction.
    expect(text).not.toContain('onto your USB stick');
    expect(text).not.toContain('from the stick onto');
    expect(text).not.toContain('copy the whole folder back');
    expect(text).not.toContain('choose Replace');
    expect(text).not.toContain('not on the stick');
    expect(text).not.toContain('over the older copy');
  });
});

describe('JSX text escape guard — the whole app', () => {
  const srcDir = fileURLToPath(new URL('..', import.meta.url));

  function tsxFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return tsxFiles(p);
      return e.name.endsWith('.tsx') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.test.tsx')
        ? [p]
        : [];
    });
  }

  it('no \\uXXXX escape sits in JSX text position in any .tsx file', () => {
    // An escape inside a quoted or template string is decoded by JavaScript
    // and is correct. An escape in JSX text (no quote or backtick before it
    // on its line) is shown to the student literally — that was the
    // 2026-12-06 defect in the recordings-panel guidance.
    const offenders: string[] = [];
    for (const file of tsxFiles(srcDir)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const m = line.match(/\\u[0-9a-fA-F]{4}/);
        if (!m || m.index === undefined) return;
        const before = line.slice(0, m.index);
        if (!/['"`]/.test(before)) {
          offenders.push(`${file.split('/src/')[1]}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the recordings panel section of App.tsx carries no literal escape at all in its JSX text', () => {
    const appSource = readFileSync(join(srcDir, 'App.tsx'), 'utf8');
    const start = appSource.indexOf('aria-label="Your recordings for this homework"');
    const end = appSource.indexOf('</section>', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = appSource.slice(start, end);
    // The missing-recording note in this section is JSX text; its dashes
    // must be real characters.
    expect(section).toContain('choose that copy instead — it will open with everything in it');
    expect(section).not.toMatch(/\\u[0-9a-fA-F]{4}/);
  });
});
