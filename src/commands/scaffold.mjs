import { existsSync } from 'node:fs';
import { join, resolve, relative, basename, extname } from 'node:path';
import { scaffoldFile } from '../scaffold/scaffold.mjs';
import { loadClaims, defaultClaimsPath } from '../claims/load.mjs';
import { writeSpecDoc } from '../evidence/writer.mjs';
import { PreconditionError } from '../probe/worktree.mjs';

export async function scaffoldCommand({ projectDir, file, files = file ? [file] : [], values, version }, io) {
  if (files.length > 1) { io.err('scaffold accepts one source file'); return 3; }
  if (!file) {
    io.err('usage: testguard scaffold <source-file> [--claim <ID>] [--out <path>] [--json]');
    return 3;
  }
  if (values.claim?.length > 1 || values.claim?.[0]?.includes(',')) {
    io.err('scaffold accepts exactly one --claim <ID>');
    return 3;
  }
  const claimId = values.claim?.[0]?.trim();
  if (values.claim && !claimId) {
    io.err('--claim must name one claim id');
    return 3;
  }
  const abs = resolve(file);
  if (!existsSync(abs)) throw new PreconditionError(`no such file: ${file}`, 'file-missing');
  const rel = relative(projectDir, abs);
  if (rel.startsWith('..')) throw new PreconditionError(`${file} is outside the project directory ${projectDir}`, 'path-outside-project');

  const claimsPath = values.claims ? resolve(values.claims) : defaultClaimsPath(projectDir);
  const existingClaims = existsSync(claimsPath) ? loadClaims(claimsPath) : undefined;
  const { doc, stats } = scaffoldFile({ projectDir, file: rel, claimId, existingClaims, toolVersion: version });

  if (stats.unsupported) {
    // Say what TestGuard cannot do, and stop: an empty draft or a "no test
    // file imports this module" line would name the wrong cause. Exit stays 0,
    // as for any scaffold that proposes nothing. The note goes to stderr so
    // `--json` stdout stays one parseable claims document.
    const { extension, language } = stats.unsupported;
    io.err(`scaffold has no producers for ${extension}${language ? ` (${language})` : ''}: nothing was proposed. Write faults by hand (see Writing claims) and declare defendedBy, because TestGuard cannot discover defenders for ${extension} files.`);
    if (values.json) io.out(JSON.stringify(doc, null, 2));
    return 0;
  }
  if (values.json) {
    io.out(JSON.stringify(doc, null, 2));
    return 0;
  }
  const outPath = values.out ? resolve(values.out) : join(projectDir, '.testguard', `scaffold-${basename(rel, extname(rel))}.json`);
  writeSpecDoc('claims', outPath, doc);
  const shapes = Object.entries(stats.byClass).map(([k, v]) => `${v} ${k}`).join(', ');
  io.out(`${stats.proposals} proposed fault${stats.proposals === 1 ? '' : 's'} in ${stats.claims} draft claim${stats.claims === 1 ? '' : 's'} for ${rel}${shapes ? ` — ${shapes}` : ''}`);
  io.out(stats.defendedBy.length ? `defendedBy prefilled from imports: ${stats.defendedBy.join(', ')}`
    : 'no test file imports this module; probing the draft as-is will report NOCOVER');
  io.out(`draft: ${outPath}`);
  io.out('Next: supply intended observable behavior in each TODO statement, drop proposals that do not express the intended claim, then review before moving the claims into testguard.claims.json.');
  return 0;
}
