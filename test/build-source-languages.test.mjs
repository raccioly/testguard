// @req FR-08
// Java and Kotlin stay recognized in KNOWN_SOURCE so the gate reports them as
// known unsupported languages rather than silently skipping them as non-source.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceClassifier, unsupportedLanguage, languageName, KNOWN_SOURCE, SOURCE_EXT } from '../src/gate/languages.mjs';

let dir;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-build-src-'))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('language recognition for gate reporting', () => {
  it('java and kotlin are in KNOWN_SOURCE and not in always-probeable SOURCE_EXT', () => {
    expect(KNOWN_SOURCE.map((l) => l.id)).toEqual(expect.arrayContaining(['java', 'kotlin']));
    expect(SOURCE_EXT.has('.java')).toBe(false);
    expect(SOURCE_EXT.has('.kt')).toBe(false);
  });

  it('names known languages cleanly', () => {
    expect(languageName('java')).toBe('Java');
    expect(languageName('kotlin')).toBe('Kotlin');
    expect(languageName('apex')).toBe('Apex');
  });

  it('reports Java and Kotlin as known unsupported languages', () => {
    expect(unsupportedLanguage('src/main/java/demo/Discount.java')?.id).toBe('java');
    expect(unsupportedLanguage('app/Service.kt')?.id).toBe('kotlin');
  });
});

describe('sourceClassifier', () => {
  it('treats JS/TS/Python as probeable and other recognized source files as unsupported', () => {
    const c = sourceClassifier(dir);
    for (const file of ['src/a.ts', 'src/a.mjs', 'tool.py']) {
      expect(c.probeable(file)).toBe(true);
      expect(c.unsupported(file)).toBeNull();
    }
    for (const file of ['src/main/java/demo/Discount.java', 'force-app/main/default/classes/A.cls', 'cmd/main.go', 'lib/Thing.scala']) {
      expect(c.probeable(file), file).toBe(false);
      expect(c.unsupported(file), file).not.toBeNull();
    }
  });
});

