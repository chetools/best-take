import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import SavedClipsFooter from './SavedClipsFooter';

const LABEL = 'Edit and export these recordings';

function renderFooter(takeCount: number): string {
  return renderToStaticMarkup(
    createElement(SavedClipsFooter, {
      takeCount,
      onEdit: () => undefined,
      onOpenDifferentFolder: () => undefined,
    }),
  );
}

describe('SavedClipsFooter — the single Edit & Export route in the Record view', () => {
  it('renders exactly one panel-switch control with the agreed label', () => {
    const html = renderFooter(2);
    expect(html.split(LABEL).length - 1).toBe(1);
    expect(html).toContain('saved-clips-footer');
  });

  it('is enabled when the project has recordings', () => {
    const html = renderFooter(2);
    expect(html).not.toContain('disabled=');
    expect(html).not.toContain('Nothing recorded yet');
  });

  it('stays in place, disabled, with its reason stated when there are no recordings', () => {
    const html = renderFooter(0);
    expect(html.split(LABEL).length - 1).toBe(1);
    expect(html).toContain('disabled=');
    expect(html).toContain('Nothing recorded yet');
  });

  it('keeps the different-folder control, which is a different control', () => {
    expect(renderFooter(0)).toContain('Open a different folder');
  });
});

describe('Record view structure in App.tsx', () => {
  const appSource = readFileSync(
    fileURLToPath(new URL('../App.tsx', import.meta.url)),
    'utf8',
  );

  it('has no top/general panel-switch nav any more', () => {
    expect(appSource).not.toContain('Best Take panels');
    expect(appSource).not.toContain('aria-pressed={activePanel');
  });

  it('mounts the Saved clips footer exactly once', () => {
    expect(appSource.split('<SavedClipsFooter').length - 1).toBe(1);
  });

  it('has exactly one Record-view control that switches to the Edit & Export panel', () => {
    // The only setActivePanel('cutexport') call in the Record view is the
    // one handed to the Saved clips footer.
    expect(appSource.split("setActivePanel('cutexport')").length - 1).toBe(1);
    expect(appSource).toContain("onEdit={() => setActivePanel('cutexport')}");
  });
});
