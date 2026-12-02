import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureSnapshot, captureSnapshotWithMetrics } from '../src/snapshot.mjs';
import { createReviewService } from '../src/service.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
function repo(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'review-index-context-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), text);
  };
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'core.autocrlf', 'false');
  git(cwd, 'config', 'user.name', 'Index Context Fixture');
  git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  write('src/main.js', "import './dep.js';\nexport const main = 'HEAD_MAIN';\n");
  write('src/dep.js', "import './nested.js';\nexport const dep = 'INDEX_DEP';\n");
  write('src/nested.js', "export const nested = 'INDEX_NESTED';\n");
  write('src/explicit.js', "export const note = 'INDEX_EXPLICIT';\n");
  write('rules.md', '# INDEX_RULE\n');
  write('clients/use.js', "import '../src/main.js';\nconst matched = 'INDEX_CALLER';\n");
  write('clients/other.js', "const nonMatch = 'INDEX_NONMATCH';\n");
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '-qm', 'base');
  write('src/main.js', "import './dep.js';\nexport const main = 'INDEX_MAIN';\n");
  git(cwd, 'add', '--', 'src/main.js');
  write('src/main.js', "import './worktree.js';\nexport const main = 'WORKTREE_MAIN';\n");
  write('src/explicit.js', 'WORKTREE_EXPLICIT\n');
  write('src/dep.js', 'WORKTREE_DEP\n');
  write('src/nested.js', 'WORKTREE_NESTED\n');
  write('rules.md', '# WORKTREE_RULE\n');
  write('clients/use.js', 'WORKTREE_CALLER\n');
  write('clients/other.js', "import '../src/main.js';\nconst match = 'WORKTREE_WRONG_CALLER';\n");
  return { cwd, write };
}
const strict = { changeScope: 'staged', stagedContext: 'index', selectedPaths: ['src/main.js'], contextPaths: ['src/explicit.js'], rulePaths: ['rules.md'], autoContext: true, callerScopePaths: ['clients'] };

test('only index context text and navigation reach the approved model request', async t => {
  const { cwd, write } = repo(t);
  const { snapshot, metrics } = await captureSnapshotWithMetrics(cwd, strict);
  assert.equal(snapshot.stagedContext, 'index');
  assert.deepEqual(snapshot.context.map(c => c.path).sort(), ['clients/use.js', 'src/dep.js', 'src/explicit.js', 'src/nested.js']);
  assert.equal(snapshot.autoContext.candidates.find(c => c.path === 'src/nested.js').depth, 2);
  assert.deepEqual(snapshot.callerDiscovery.capturedPaths, ['clients/use.js']);
  assert.equal(snapshot.callerDiscovery.scanned.length, 2);
  assert.equal(metrics.phases['working-context'].localSourceBytes, 0);
  assert.equal(metrics.phases['working-recheck'].localSourceBytes, 0);
  assert.match(snapshot.rules[0].text, /INDEX_RULE/);
  let sent, calls = 0;
  const service = createReviewService({ async *stream(request) {
    const data = request.messages[0].content[0].text;
    sent = JSON.parse(data);
    for (const marker of ['INDEX_MAIN','INDEX_EXPLICIT','INDEX_DEP','INDEX_NESTED','INDEX_CALLER','INDEX_RULE']) assert.match(data, new RegExp(marker));
    assert.doesNotMatch(data, /WORKTREE_|INDEX_NONMATCH/);
    calls++;
    yield { type: 'text-delta', text: JSON.stringify({ reviews: sent.reviews.map(({fileId}) => ({ fileId, findings: [], limitations: [], completion: { status: 'completed', gaps: [] }, assuranceNotes: [] })), limitations: [], completion: {status: 'completed', gaps: []}, assuranceNotes: [] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }, { executionStrategy: 'single-pass', allowModelSending: true, authorize: async () => true });
  t.after(() => service.dispose());
  const exec = { agent: { session: { header: { cwd } }, options: { provider: 'fixture', model: 'offline' } }, signal: new AbortController().signal };
  const p = await service.preview(strict, exec);
  assert.equal(p.stagedContext, 'index');
  assert.match(p.notice, /不回退工作区/);
  assert.equal(calls, 0);
  await assert.rejects(service.execute({ previewId: p.previewId, confirmed: false }, exec));
  assert.equal(calls, 0);
  write('src/explicit.js', 'WORKTREE_DRIFT\n');
  const report = (await service.execute({ previewId: p.previewId, confirmed: true }, exec)).report;
  assert.equal(calls, 1);
  assert.equal(report.status, 'completed');
  assert.equal(report.outdated, false);
  assert.equal(report.stagedContext, 'index');
  assert.equal(sent.stagedContext, 'index');
  const stale = await service.preview({ changeScope: 'staged', stagedContext: 'index', contextPaths: ['src/main.js'] }, exec);
  git(cwd, 'update-index', '--chmod=+x', '--', 'src/main.js');
  await assert.rejects(service.execute({ previewId: stale.previewId, confirmed: true }, exec), /Files changed since preview/);
  assert.equal(calls, 1);
});

test('omission preserves worktree context; strict mode fails closed for unsupported input', async t => {
  const { cwd, write } = repo(t);
  const args = { changeScope: 'staged', contextPaths: ['src/explicit.js'], rulePaths: ['rules.md'] };
  const legacy = await captureSnapshot(cwd, args);
  assert.equal(legacy.stagedContext, undefined);
  assert.match(legacy.context[0].text, /WORKTREE_EXPLICIT/);
  assert.match(legacy.rules[0].text, /WORKTREE_RULE/);
  for (const changeScope of [undefined, 'worktree', 'unstaged']) {
    await assert.rejects(captureSnapshot(cwd, { stagedContext: 'index', changeScope }), /staged Git working-copy/);
  }
  await assert.rejects(captureSnapshot(cwd, { ...strict, commit: 'HEAD' }), /working-copy comparison/);
  await assert.rejects(captureSnapshot(cwd, { ...strict, reviewMode: 'project' }), /staged Git working-copy/);
  const exact = contextPaths => captureSnapshot(cwd, { changeScope: 'staged', stagedContext: 'index', contextPaths });
  write('src/untracked.js', 'WORKTREE_UNTRACKED\n');
  await assert.rejects(exact(['src/untracked.js']), /tracked stage-zero/);
  await assert.rejects(exact(['src']), /tracked stage-zero/);
  git(cwd, 'add', '-N', '--', 'src/untracked.js');
  await assert.rejects(exact(['src/untracked.js']), /Intent-to-add/);
  write('src/empty.js', '');
  git(cwd, 'add', '--', 'src/empty.js');
  assert.equal((await exact(['src/empty.js'])).context[0].text, '');
  const blob = git(cwd, 'rev-parse', 'HEAD:src/explicit.js').toString().trim();
  git(cwd, 'update-index', '--add', '--cacheinfo', `120000,${blob},src/untracked.js`);
  await assert.rejects(exact(['src/untracked.js']), /excluded or blocked change|regular blob/);
  execFileSync('git', ['update-index', '--index-info'], { cwd, input: `100644 ${blob} 1\tsrc/conflict.js\n100644 ${blob} 2\tsrc/conflict.js\n`, stdio: ['pipe', 'pipe', 'pipe'] });
  await assert.rejects(exact(['src/conflict.js']), /excluded or blocked change|unresolved stages/);
});
