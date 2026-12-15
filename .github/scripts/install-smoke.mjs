#!/usr/bin/env node
/**
 * Prove the package works AS INSTALLED, not as checked out: pack it, install
 * the tarball into a scratch project with production dependencies only, and
 * run the CLI from there. This is the gate that would have caught 0.1.0,
 * which shipped with its schema validator's dependency declared as a
 * devDependency and crashed on startup for every npm/npx/pip/brew user.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, cpSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir, devNull } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[1], '..', '..', '..');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const scratch = mkdtempSync(join(tmpdir(), 'testguard-install-smoke-'));
const annotationRecovery = [];
try {
  const packDir = join(scratch, 'pack');
  mkdirSync(packDir);
  run(npm, ['pack', '--pack-destination', packDir, '--ignore-scripts'], root);
  const tgz = join(packDir, readdirSync(packDir).find((f) => f.endsWith('.tgz')));
  // The benchmark corpus (#258) carries whole subject projects; none of it ships.
  const packed = run('tar', ['-tzf', tgz], packDir).split('\n').filter(Boolean);
  const leaked = packed.filter((f) => /^package\/(corpus|fixtures|bench|test)\//.test(f));
  if (leaked.length) throw new Error(`the package carries repository-only files: ${leaked.slice(0, 5).join(', ')}`);

  const consumer = join(scratch, 'consumer');
  cpSync(join(root, 'fixtures', 'known-answer'), consumer, { recursive: true, filter: (s) => !/node_modules|\.flake-counter|\.testguard/.test(s) });
  run(npm, ['init', '-y'], consumer);
  run(npm, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', tgz], consumer);

  const bin = join(consumer, 'node_modules', '.bin', process.platform === 'win32' ? 'testguard.cmd' : 'testguard');
  const version = run(bin, ['--version'], consumer).trim();
  const nativeProject = join(scratch, 'native-node');
  mkdirSync(join(nativeProject, 'test'), { recursive: true });
  writeFileSync(join(nativeProject, 'package.json'), '{"type":"module"}');
  writeFileSync(join(nativeProject, 'test', 'native.test.mjs'), "import {test} from 'node:test';import assert from 'node:assert/strict';test('installed native runner',()=>assert.equal(2+2,4));");
  const installedNodeRunner = join(consumer, 'node_modules', 'testguard-cli', 'src', 'probe', 'runners', 'node-test.mjs');
  run(process.execPath, ['--input-type=module', '-e',
    `import {pathToFileURL} from 'node:url'; const {discoverTests,run}=await import(pathToFileURL(process.argv[1]));
     const projectDir=process.argv[2];const manifest=await discoverTests({projectDir,version:process.versions.node});
     if(JSON.stringify(manifest.files)!==JSON.stringify(['test/native.test.mjs']))throw new Error('installed native entry discovery failed');
     const result=await run({projectDir,files:manifest.files,budgetMs:5000});
     if(result.run.outcome!=='pass'||result.run.tests.passed!==1)throw new Error('production-only native Node runner failed');`,
    installedNodeRunner, nativeProject,
  ], consumer);
  const emptyProject = join(scratch, 'empty-adoption');
  mkdirSync(emptyProject);
  writeFileSync(join(emptyProject, 'testguard.claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }));
  const emptyStatus = JSON.parse(run(bin, ['probe', emptyProject, '--allow-empty', '--json'], consumer));
  if (emptyStatus.state !== 'no-claims' || emptyStatus.run || existsSync(join(emptyProject, '.testguard', 'evidence.json'))) throw new Error('installed empty-adoption probe invented verification evidence');
  const gateHelp = run(bin, ['gate', '--help'], consumer);
  if (!gateHelp.includes('--changed') || gateHelp.includes('--allow-empty')) throw new Error('installed command help is not command-specific');
  writeFileSync(join(emptyProject, 'vite.config.mjs'), "export default { base: '/', plugins: [{ configureServer(s) { s.middlewares.use('/__rooms', () => {}); const parts = '/__room'.split('/'); } }] };\n");
  const installedDiscovery = join(consumer, 'node_modules', 'testguard-cli', 'src', 'probe', 'runners', 'discovery.mjs');
  run(process.execPath, ['--input-type=module', '-e',
    "import { pathToFileURL } from 'node:url'; const { hashDiscoveryConfigs } = await import(pathToFileURL(process.argv[1])); hashDiscoveryConfigs(process.argv[2], ['vite.config.mjs']);",
    installedDiscovery, emptyProject,
  ], consumer);
  const installedRunner = join(consumer, 'node_modules', 'testguard-cli', 'src', 'probe', 'runners', 'shared.mjs');
  run(process.execPath, ['--input-type=module', '-e',
    `import { pathToFileURL } from 'node:url'; const { parseReport } = await import(pathToFileURL(process.argv[1]));
     const result = parseReport({ success: false, numTotalTests: 2, numFailedTests: 2, testResults: [{ name: 'test.mjs', status: 'failed', assertionResults: [
       { status: 'failed', failureMessages: ['AssertionError: expected /specify timed out/'] },
       { status: 'failed', failureMessages: ['Error: Test timed out in 1000ms.'] },
     ] }] }, 1);
     if (result.timeouts !== 1 || result.run.assertionFailures + (result.run.exceptionFailures ?? 0) !== 1) throw new Error('installed runner confuses assertion text with timeout identity');`,
    installedRunner,
  ], consumer);
  const claims = run(bin, ['claims', '.'], consumer);
  const draft = JSON.parse(run(bin, ['scaffold', 'src/redact.mjs', '--json'], consumer));
  const installedValidator = join(consumer, 'node_modules', 'testguard-cli', 'spec', 'lib', 'validate.mjs');
  const fixProject = join(scratch, 'scaffold-placeholder');
  mkdirSync(fixProject);
  writeFileSync(join(fixProject, 'placeholder.mjs'), 'export function guard(x) {\n if (!x) return false;\n}\n');
  const placeholderDraft = JSON.parse(run(bin, ['scaffold', 'placeholder.mjs', '--json'], fixProject));
  if (!placeholderDraft.claims.length || placeholderDraft.claims.some(claim => !/^TODO-CLAIM-[1-9][0-9]*$/.test(claim.id))) throw new Error('installed scaffold still emits finished file-derived default IDs');
  const claimsCheck = JSON.parse(run(bin, ['claims', consumer, '--json'], consumer));
  if (!claimsCheck.claims) throw new Error('installed claims inspection returned no claims');
  const candidateEvidence = join(root, 'spec', 'conformance', 'examples', 'evidence.json');
  const validatesCandidateEvidence = run(process.execPath, [
    '--input-type=module',
    '-e',
    `import { pathToFileURL } from 'node:url'; import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'; import { createHash } from 'node:crypto';
     const { validate } = await import(pathToFileURL(process.argv[1]));
     const candidate = JSON.parse(readFileSync(process.argv[2], 'utf8'));
     for (const r of candidate.records) {
       r.defenders.selectionSource = r.defenders.requested.length ? 'claim' : 'discovery';
       if (!r.defenders.requested.length) r.defenders.discovered = true;
     }
     candidate.run.workers = 1;
     candidate.run.measurements = { elapsedMs: 12, runnerMs: 9, overheadMs: 3, runnerInvocations: 6 };
     const result = validate('evidence', candidate);
     if (!result.ok) throw new Error(result.errors.map((error) => \`${'${error.path}: ${error.message}'}\`).join('; '));
     candidate.run.measurements.overheadMs = 4;
     if (validate('evidence', candidate).ok) throw new Error('installed package accepted inconsistent resource timing');
     candidate.run.measurements.overheadMs = 3;
     const claims = JSON.parse(readFileSync(process.argv[4], 'utf8'));
     claims.claims[0].faults[0].defendedBy = [];
     if (!validate('claims', claims).ok) throw new Error('installed package rejected a fault discovery override');
     claims.claims[0].faults[0].defendedBy = ['test/unit.test.mjs'];
     if (!validate('claims', claims).ok) throw new Error('installed package rejected a fault defender override');
     const { scaffoldFile } = await import(new URL('../../src/scaffold/scaffold.mjs', pathToFileURL(process.argv[1])));
     const admittedArgs = { projectDir: process.cwd(), file: 'missing-admitted-source.mjs', source: ['export function guard(x) {', '  if (!x) throw new Error("absent");', '}'].join(String.fromCharCode(10)) };
     const admitted = scaffoldFile({ ...admittedArgs, maxProposals: 10 });
     if (!validate('claims', admitted.doc).ok || admitted.stats.proposals < 1) throw new Error('installed scaffold did not scan admitted source');
     if (scaffoldFile({ ...admittedArgs, source: '', maxProposals: 0 }).stats.proposals !== 0) throw new Error('installed scaffold reread empty source');
     let refusedLimit = false;
     try { scaffoldFile({ ...admittedArgs, maxProposals: 0 }); } catch (error) { refusedLimit = error.message.includes('proposal limit'); }
     if (!refusedLimit) throw new Error('installed scaffold ignored proposal limit');
     for (const kind of ['spec', 'adr', 'annotation', 'comment', 'manual', 'doc', 'bug', 'incident', 'review', 'inferred']) {
       claims.claims[0].source.kind = kind; candidate.records[0].claim.source.kind = kind;
       if (!validate('claims', claims).ok || !validate('evidence', candidate).ok) throw new Error('installed package rejected a declared origin: ' + kind);
     }
     const { recordedOriginSummary } = await import(new URL('./origins.mjs', pathToFileURL(process.argv[1])));
     candidate.origins = recordedOriginSummary(candidate.records);
     if (!validate('evidence', candidate).ok) throw new Error('installed package rejected its recorded origin summary');
     const { buildBrief } = await import(new URL('../../src/brief/brief.mjs', pathToFileURL(process.argv[1])));
     const brief = buildBrief(candidate, undefined, { max: 0 });
     if (!validate('brief', brief).ok || brief.origins.records.total !== candidate.records.length || !brief.text.includes('declared origins, not authenticated independence')) throw new Error('installed brief lost full recorded origins or caveat');
     const oldKind = Object.keys(candidate.origins.claims.byKind).find((kind) => candidate.origins.claims.byKind[kind] > 0);
     candidate.origins.claims.byKind[oldKind]--; candidate.origins.claims.byKind.bug++;
     if (validate('evidence', candidate).ok) throw new Error('installed package accepted an invented origin split');
     delete candidate.origins;
     candidate.originPolicy = {
       state: 'unavailable', eligibleKinds: ['spec'],
       claims: new Set(candidate.records.map((r) => r.claim.id)).size,
       faults: candidate.records.length, ineligibleClaims: [],
       nonKilledFaults: [...new Map(candidate.records.filter((r) => r.verdict !== 'killed').map((r) => [JSON.stringify([r.claim.id, r.subject.id]), { claimId: r.claim.id, faultId: r.subject.id }])).values()],
       unavailableReasons: ['stale-inputs'],
     };
     if (!validate('evidence', candidate).ok) throw new Error('installed package rejected the unavailable origin policy contract');
     const policyBrief = buildBrief(candidate, undefined, { max: 0 });
     if (!validate('brief', policyBrief).ok || JSON.stringify(policyBrief.originPolicy) !== JSON.stringify(candidate.originPolicy) || !policyBrief.text.includes('not current freshness') || policyBrief.text.includes('Every probed claim is defended')) throw new Error('installed brief lost policy scope or invented capped defense');
     candidate.originPolicy.state = 'passed';
     if (validate('evidence', candidate).ok) throw new Error('installed package accepted an optimistic origin policy');
     delete candidate.originPolicy;
     const { originPolicyRequest } = await import(new URL('../../src/probe/origin-policy.mjs', pathToFileURL(process.argv[1])));
     if (JSON.stringify(originPolicyRequest({ 'require-origin': ['spec,bug', 'spec'] })) !== JSON.stringify(['bug', 'spec'])) throw new Error('installed candidate lost origin-policy request admission');
     let refusedPartialPolicy = false;
     try { originPolicyRequest({ 'require-origin': ['spec'], claim: ['C-1'] }); } catch (e) { refusedPartialPolicy = e instanceof TypeError; }
     if (!refusedPartialPolicy) throw new Error('installed candidate accepted a partial origin policy request');
     const { hashNativeTestUniverse } = await import(new URL('../../src/probe/universe.mjs', pathToFileURL(process.argv[1])));
     const { createDiscoveryManifest } = await import(new URL('../../src/probe/runners/discovery.mjs', pathToFileURL(process.argv[1])));
     const nativeManifest = createDiscoveryManifest({ runner: 'vitest', version: '1', files: ['test/a.test.mjs'] });
     const initialUniverse = hashNativeTestUniverse(new Map([[{ name: 'vitest' }, nativeManifest]]));
     const changedManifest = createDiscoveryManifest({ runner: 'vitest', version: '1', files: ['test/a.test.mjs', 'test/b.test.mjs'] });
     if (initialUniverse === hashNativeTestUniverse(new Map([[{ name: 'vitest' }, changedManifest]]))) throw new Error('installed package ignored native universe membership');
     const { originPolicyInputsFresh } = await import(new URL('../../src/probe/policy-freshness.mjs', pathToFileURL(process.argv[1])));
     if (originPolicyInputsFresh({ claims, evidence: candidate }) !== false) throw new Error('installed package admitted missing runtime policy bindings');
     const { main: candidateMain } = await import(new URL('../../src/cli.mjs', pathToFileURL(process.argv[1])));
     const policyErrors = [];
     const policyCode = await candidateMain(['probe', '--require-origin', 'spec', '--confirm', '1', '--claims', '/nonexistent/policy-smoke.claims.json'], { out: () => { throw new Error('invalid policy emitted output'); }, err: (s) => policyErrors.push(s) });
     if (policyCode !== 3 || !policyErrors.some((s) => s.includes('--require-origin'))) throw new Error('installed candidate lost CLI origin-policy admission');
     claims.claims[0].source.kind = 'authenticated'; candidate.records[0].claim.source.kind = 'authenticated';
     if (validate('claims', claims).ok || validate('evidence', candidate).ok) throw new Error('installed package accepted an unsupported origin');
     const gate = JSON.parse(readFileSync(process.argv[3], 'utf8'));
     gate.nested = [{ project: 'backend', files: ['backend/src/guard.mjs'] }]; gate.changed++;
     const nestedResult = validate('gate', gate);
     if (!nestedResult.ok) throw new Error('installed package rejected the nested-project gate contract');
     process.stdout.write('ok');`,
    installedValidator,
    candidateEvidence,
    join(root, 'spec', 'conformance', 'examples', 'gate.json'),
    join(root, 'spec', 'conformance', 'examples', 'claims.json'),
  ], consumer).trim();
  if (!draft.claims?.length) throw new Error('scaffold produced no claims from the installed tarball');
  const suppliedClaims = JSON.parse(readFileSync(join(consumer, 'testguard.claims.json'), 'utf8')).claims;
  let inferredDrafts = 0;
  for (const claim of draft.claims) {
    const supplied = suppliedClaims.find((c) => c.id === claim.id);
    if (supplied) {
      if (claim.statement !== supplied.statement || JSON.stringify(claim.source) !== JSON.stringify(supplied.source)) throw new Error('installed scaffold overwrote supplied intent');
    } else {
      inferredDrafts++;
      if (claim.source.kind !== 'inferred' || !claim.statement.includes('intended observable behavior')) throw new Error('installed scaffold lost inferred intent handoff');
    }
  }
  if (!inferredDrafts) throw new Error('installed smoke did not exercise a new inferred draft');
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`unexpected --version output: ${version}`);
  if (!/^\d+ claims in /.test(claims)) throw new Error(`claims did not list the fixture:\n${claims}`);
  if (validatesCandidateEvidence !== 'ok') throw new Error('installed package did not validate candidate-format evidence');
  const deps = Object.keys(JSON.parse(run(npm, ['ls', '--omit=dev', '--json', '--depth=0'], consumer)).dependencies ?? {});
  console.log(`install smoke OK — testguard ${version} runs from the installed tarball; consumer deps: ${deps.join(', ')}`);
} finally {
  for (const dir of annotationRecovery) rmSync(dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
