// 0.27.0 shipped a computed import() in a module every command imports. The import closure of every claim became
// indeterminate, an indeterminate closure is selected by any change, and a one-line packaging change ran the scoped
// self-probe for 25 minutes. TestGuard's own entry points must have a complete closure.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createImportResolver } from '../src/probe/imports.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const entries = [...new Set([...(typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {})), 'cli/testguard.mjs'])];

describe("the import closure of TestGuard's own entry points", () => {
  for (const entry of entries) {
    it(`${entry} is complete: no computed import() or require() selects every claim on any change`, () => {
      const closure = createImportResolver(ROOT).closure([resolve(ROOT, entry)]);
      expect({ status: closure.status, issues: closure.issues ?? [] }).toEqual({ status: 'complete', issues: [] });
    });
  }
});
