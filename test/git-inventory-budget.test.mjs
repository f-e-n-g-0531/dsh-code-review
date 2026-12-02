import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checked } from '../src/process.mjs';
import { captureGit, GIT_INVENTORY_MAX_ENTRIES } from '../src/git.mjs';
import { captureGitHistory } from '../src/git-history.mjs';
import { captureSnapshot } from '../src/snapshot.mjs';
import { measureSnapshotCapture, snapshotCapturePhase } from '../src/snapshot-capture-metrics.mjs';

async function fixture(t) {
  const prefix = 'dsh-inventory-';
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { assert.ok(path.basename(root).startsWith(prefix)); await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const git = (...args) => checked('git', args, { cwd: root });
  const put = (name, text) => writeFile(path.join(root, name), text);
  await git('init', '-q');
  await git('config', 'user.name', 'Inventory Fixture');
  await git('config', 'user.email', 'inventory@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  return { root, git, put };
}

async function observe(capture) {
  const { snapshot, metrics } = await measureSnapshotCapture(() => snapshotCapturePhase('capture', async () => {
    try { return { value: await capture() }; } catch (error) { return { error }; }
  }));
  return { ...snapshot, ...metrics.phases.capture };
}

test('large tracked resource inventory allows exact Git selection without reading excluded bodies', async t => {
  const { root, git, put } = await fixture(t);
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, 'Test'));
  const selected = '[a].js';
  const assets = Array.from({ length: 211 }, (_, i) => 'asset-' + i + '.png');
  const names = [...assets, 'src/a.js', '.env', 'Test/blocked.js'];
  const payload = side => 'excluded ' + side + ': ' + 'x'.repeat(512);
  await Promise.all(names.map(name => put(name, payload('old'))));
  await put(selected, 'old');
  await git('add', '--all'); await git('commit', '-qm', 'before');
  const base = (await git('rev-parse', 'HEAD')).toString().trim();
  await Promise.all(names.map(name => put(name, payload('new'))));
  await put(selected, 'new');
  await put('untracked.js', payload('untracked'));
  const scopes = [
    { capture: o => captureGit(root, o), count: names.length + 2, local: 6, remote: 3 },
    { capture: o => captureGit(root, { ...o, changeScope: 'unstaged' }), count: names.length + 2, local: 6, remote: 3 },
    { capture: o => captureGit(root, { ...o, changeScope: 'staged' }), count: names.length + 1, local: 0, remote: 6 },
  ];
  for (const scope of scopes) {
    if (scope.local === 0) await git('add', '-u');
    const result = await observe(() => scope.capture({ selectedPaths: [selected], maxFiles: 1 }));
    assert.ifError(result.error);
    const { files, changeInventory } = result.value;
    assert.deepEqual(files.map(file => file.path), [selected]);
    assert.equal(files[0].right.text, 'new');
    assert.equal(changeInventory.total, scope.count);
    assert.equal(changeInventory.excluded.length, scope.count - 1);
    assert.equal(changeInventory.excluded.find(file => file.path === '.env').reasonCode, 'credential-path');
    assert.ok(changeInventory.excluded.every(file => file.eligibility === 'excluded' && !('left' in file) && !('right' in file)));
    assert.equal(result.localSourceBytes, scope.local);
    assert.equal(result.sourceStdoutBytes, scope.remote);
    assert.equal(result.value.id, (await scope.capture({ selectedPaths: [selected], maxFiles: 1 })).id);
    await assert.rejects(scope.capture({ selectedPaths: ['*.js'], maxFiles: 1 }), /not a current change/);
  }
  const autoWorking = await observe(() => captureGit(root, { maxFiles: 2 }));
  assert.ifError(autoWorking.error);
  assert.equal(autoWorking.value.files.length, 2);
  assert.equal(autoWorking.sourceStdoutBytes, 3 + payload('old').length);
  assert.equal(autoWorking.localSourceBytes, 2 * (3 + payload('new').length));
  const workingOver = await observe(() => captureGit(root, { autoExcludeNonCode: false }));
  assert.match(workingOver.error?.message, /Change count limit/);
  assert.equal(workingOver.treeQueries, 0);
  assert.equal(workingOver.sourceStdoutBytes, 0);
  assert.equal(workingOver.localSourceBytes, 0);
  const oldId = (await captureGit(root, { selectedPaths: [] })).id;
  await rename(path.join(root, 'untracked.js'), path.join(root, 'other-untracked.js'));
  assert.notEqual((await captureGit(root, { selectedPaths: [] })).id, oldId);
  await git('commit', '-qm', 'after');
  const target = (await git('rev-parse', 'HEAD')).toString().trim();
  for (const mode of [{ commit: target }, { baseRevision: base, targetRevision: target }]) {
    const result = await observe(() => captureGitHistory(root, { ...mode, selectedPaths: [selected], maxFiles: 1 }));
    assert.ifError(result.error);
    assert.deepEqual(result.value.files.map(file => file.path), [selected]);
    assert.equal(result.value.files[0].right.text, 'new');
    assert.equal(result.value.changeInventory.total, names.length + 1);
    assert.equal(result.value.changeInventory.excluded.length, names.length);
    assert.equal(result.sourceStdoutBytes, 6);
    assert.equal(result.localSourceBytes, 0);
    assert.equal(result.value.id, (await captureGitHistory(root, { ...mode, selectedPaths: [selected], maxFiles: 1 })).id);
    await assert.rejects(captureGitHistory(root, { ...mode, selectedPaths: ['*.js'] }), /not a historical change/);
  }
  const auto = await observe(() => captureGitHistory(root, { commit: target, maxFiles: 2 }));
  assert.ifError(auto.error);
  assert.equal(auto.value.files.length, 2);
  assert.equal(auto.sourceStdoutBytes, 6 + payload('old').length + payload('new').length);
  assert.equal(auto.value.changeInventory.excluded.filter(file => file.reasonCode === 'filtered-resource').length, assets.length);
  assert.equal(auto.value.changeInventory.excluded.filter(file => file.reasonCode === 'filtered-folder').length, 1);
  const over = await observe(() => captureGitHistory(root, { commit: target, autoExcludeNonCode: false }));
  assert.match(over.error?.message, /Historical change count limit/);
  assert.equal(over.sourceStdoutBytes, 0);
});

test('working Git source and metadata overflow fail before reads', async t => {
  const { root, git, put } = await fixture(t);
  // Exceed the command output budget in aggregate, not the Windows path limit.
  const names = Array.from({ length: 24 }, (_, i) => 'source-' + i + '.js');
  await Promise.all(names.map(name => put(name, 'before')));
  await git('add', '--all'); await git('commit', '-qm', 'before');
  await Promise.all(names.map(name => put(name, 'after')));
  const result = await observe(() => captureGit(root, { maxFiles: 1 }));
  assert.match(result.error?.message, /Change count limit/);
  assert.equal(result.treeQueries, 0);
  assert.equal(result.sourceStdoutBytes, 0);
  assert.equal(result.localSourceBytes, 0);
  const rootBytes = (await git('rev-parse', '--show-toplevel')).length;
  const statusBytes = (await git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')).length;
  assert.ok(statusBytes > rootBytes, 'fixture must overflow only the status output');
  const metadataLimit = await observe(() => captureGit(root, { selectedPaths: [], maxBytes: rootBytes }));
  assert.match(metadataLimit.error?.message, /inventory byte limit/);
  assert.equal(metadataLimit.sourceStdoutBytes, 0);
});

test('Git metadata count stays bounded even if no body is selected', async t => {
  const { root, git, put } = await fixture(t);
  await git('commit', '--allow-empty', '-qm', 'before');
  for (let i = 0; i < GIT_INVENTORY_MAX_ENTRIES + 1; i += 128) {
    await Promise.all(Array.from({ length: Math.min(128, GIT_INVENTORY_MAX_ENTRIES + 1 - i) }, (_, j) => put('r' + (i + j) + '.png', '')));
  }
  const working = await observe(() => captureGit(root, { selectedPaths: [] }));
  assert.match(working.error?.message, /inventory entry limit/);
  assert.equal(working.sourceStdoutBytes, 0);
  assert.equal(working.localSourceBytes, 0);
  await git('add', '--all'); await git('commit', '-qm', 'assets');
  const history = await observe(() => captureGitHistory(root, { commit: 'HEAD', selectedPaths: [] }));
  assert.match(history.error?.message, /inventory entry limit/);
  assert.equal(history.sourceStdoutBytes, 0);
});

test('compact Git exclusions cannot reenter through context, rules, dependencies or callers', async t => {
  const { root, git, put } = await fixture(t);
  await mkdir(path.join(root, 'src'));
  const assets = Array.from({ length: 201 }, (_, i) => 'res-' + i + '.png');
  await Promise.all(assets.map(name => put(name, 'old resource')));
  const target = 'src/main.js', excluded = 'src/ignored.js';
  const before = 'export const before = 1;', after = 'import "./ignored.js";';
  await put(target, before);
  await put(excluded, 'export const before = 2;');
  await put('rules.md', 'old rule');
  await put('src/rename-old.js', 'rename body');
  await git('add', '--all'); await git('commit', '-qm', 'before');
  await Promise.all(assets.map(name => put(name, 'new resource')));
  await put(target, after);
  await put(excluded, 'import "./main.js";');
  await put('rules.md', 'new rule');
  const selectedPaths = [target];
  await git('mv', '--', 'src/rename-old.js', 'src/rename-new.js');
  const renamed = (await captureGit(root, { selectedPaths })).changeInventory.excluded.find(file => file.path === 'src/rename-new.js');
  assert.equal(renamed.oldPath, 'src/rename-old.js');
  await assert.rejects(captureSnapshot(root, { selectedPaths, contextPaths: ['src/rename-old.js'] }), /Context path is an excluded/);
  await git('mv', '--', 'src/rename-new.js', 'src/rename-old.js');
  await assert.rejects(captureSnapshot(root, { selectedPaths, contextPaths: [excluded] }), /Context path is an excluded/);
  await assert.rejects(captureSnapshot(root, { selectedPaths, rulePaths: ['rules.md'] }), /Rule path is excluded/);
  const working = await captureSnapshot(root, { selectedPaths, autoContext: true, callerScopePaths: ['src'] });
  assert.deepEqual(working.context, []);
  assert.deepEqual(working.callerDiscovery.scanned.map(source => source.path), ['src/rename-old.js']);
  await rm(path.join(root, 'src', 'rename-old.js'));
  await git('commit', '-qam', 'after');
  const options = { commit: 'HEAD', selectedPaths: [target] };
  await assert.rejects(captureGitHistory(root, { ...options, contextPaths: [excluded] }), /context is excluded/);
  await assert.rejects(captureGitHistory(root, { ...options, oldContextPaths: [excluded] }), /Old context conflicts/);
  await assert.rejects(captureGitHistory(root, { ...options, rulePaths: ['rules.md'] }), /Rule path is excluded/);
  const result = await observe(() => captureGitHistory(root, { ...options, autoContext: true, callerScopePaths: ['src'] }));
  assert.ifError(result.error);
  assert.deepEqual(result.value.context, []);
  assert.deepEqual(result.value.callerDiscovery.scanned, []);
  assert.equal(result.sourceStdoutBytes, Buffer.byteLength(before + after));
});
