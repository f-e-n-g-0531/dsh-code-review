// Offline changes lifecycle benchmark: real local VCS, review service and durable jobs; no provider.
// Usage: node scripts/changes-lifecycle-benchmark.mjs [git-working|svn-working|svn-history|all] [samples]
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { registerBackgroundReview } from '../src/background-review.mjs';
import { checked } from '../src/process.mjs';
import { createReviewService } from '../src/service.mjs';
import { captureSnapshotWithMetrics } from '../src/snapshot.mjs';

const scenarios = ['git-working', 'svn-working', 'svn-history'];
const captureStages = ['preview', 'beforeSendRecapture', 'afterReviewFreshness'];
const fixtureFiles = ['a.txt', 'b.txt', 'c.txt'];
const fixtureMarker = 'synthetic-lifecycle-source';
const roundMs = value => Math.round(value * 100) / 100;
const elapsed = start => roundMs(performance.now() - start);

async function makeFixture(base, scenario) {
  const root = path.join(base, 'workspace');
  const write = version => Promise.all(fixtureFiles.map((file, i) => writeFile(path.join(root, file), `${fixtureMarker} ${i}: ${version}\n`)));
  if (scenario === 'git-working') {
    await mkdir(root);
    const git = (...args) => checked('git', args, { cwd: root });
    await git('init', '-q');
    await git('config', 'core.autocrlf', 'false');
    await git('config', 'core.hooksPath', path.join(base, 'no-hooks'));
    await write('before');
    await git('add', '--', ...fixtureFiles);
    await git('-c', 'user.name=Offline Benchmark', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    await write('after');
    return { root: await realpath(root), previewArgs: {} };
  }
  const repository = path.join(base, 'svn-repository');
  await checked('svnadmin', ['create', repository]);
  await checked('svn', ['checkout', '--non-interactive', pathToFileURL(repository).href, root]);
  const svn = (...args) => checked('svn', ['--non-interactive', ...args], { cwd: root });
  await write('before');
  await svn('add', ...fixtureFiles);
  await svn('commit', '-m', 'fixture before');
  await write('after');
  if (scenario === 'svn-history') await svn('commit', '-m', 'fixture after');
  return { root: await realpath(root), previewArgs: scenario === 'svn-history' ? { svnRevision: '2', svnAllowNetwork: false } : {} };
}

async function runSample(base, { root, previewArgs }, mockLatencyMs, changeAfterModel) {
  const directory = path.join(base, 'jobs');
  const captures = {}, snapshotIds = [], mockCalls = [], order = [];
  let previewServiceWallMs, executeServiceWallMs, executeReturned;
  const service = createReviewService({
    async *stream({ messages, signal, provider, model }) {
      assert.equal(provider, 'offline-fixture');
      assert.equal(model, 'local-stub');
      order.push('mockModel');
      const started = performance.now();
      const input = messages[0].content[0].text;
      const { reviews } = JSON.parse(input);
      assert.equal(reviews.length, fixtureFiles.length);
      if (mockLatencyMs) await delay(mockLatencyMs, undefined, { signal });
      const result = { findings: [], limitations: [], completion: { status: 'completed', gaps: [] }, assuranceNotes: [] };
      const { findings: _, ...globalResult } = result;
      const text = JSON.stringify({ ...globalResult, reviews: reviews.map(({ fileId }) => ({ fileId, ...result })) });
      mockCalls.push({ elapsedMs: elapsed(started), userInputBytes: Buffer.byteLength(input), outputBytes: Buffer.byteLength(text) });
      if (changeAfterModel) await writeFile(path.join(root, fixtureFiles[0]), 'changed during review\n');
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, {
    executionStrategy: 'single-pass', allowModelSending: true, authorize: async () => true,
    async capture(target, options) {
      assert.equal(target, root);
      const stage = captureStages[snapshotIds.length];
      assert.ok(stage, 'unexpected extra capture');
      order.push(stage);
      const started = performance.now();
      const { snapshot, metrics } = await captureSnapshotWithMetrics(target, options);
      captures[stage] = { wallMs: elapsed(started), phases: Object.fromEntries(Object.entries(metrics.phases).map(
        ([name, { elapsedMs, ...counts }]) => [name, { elapsedMs: roundMs(elapsedMs), ...counts }],
      )) };
      snapshotIds.push(snapshot.id);
      return snapshot;
    },
  });
  const tools = new Map();
  const jobs = registerBackgroundReview({ tools: { register: def => tools.set(def.name, def) }, on() {} }, {
    ...service,
    async preview(...args) {
      const started = performance.now();
      const result = await service.preview(...args);
      previewServiceWallMs = elapsed(started);
      return result;
    },
    async execute(...args) {
      const started = performance.now();
      const result = await service.execute(...args);
      executeServiceWallMs = elapsed(started);
      executeReturned = performance.now();
      return result;
    },
  }, { directory });
  const exec = { agent: { session: { header: { cwd: root, id: 'offline-benchmark' } }, options: { provider: 'offline-fixture', model: 'local-stub' } } };
  const call = async (name, args) => JSON.parse((await tools.get(`code_review_${name}`).execute(args, exec)).json);
  const run = async params => {
    const started = performance.now();
    const { jobId, waitRevision } = await call('start', params);
    const result = await call('wait', { jobId, after: waitRevision, waitFor: 'terminal', timeoutMs: 60000 });
    const backgroundWallMs = elapsed(started);
    const afterExecuteUntilTerminalReadMs = params.phase === 'execute' && executeReturned !== undefined ? elapsed(executeReturned) : undefined;
    assert.equal(result.status, 'completed', `${params.phase}: ${result.failure?.code ?? result.status}`);
    assert.equal(result.persistence, 'saved');
    const record = await readFile(path.join(directory, `${jobId}.json`), 'utf8');
    assert.equal(JSON.parse(record).status, 'completed');
    assert.deepEqual(JSON.parse(record).writeStats, result.writeStats);
    return { result, storage: { ...result.writeStats, finalRecordBytes: Buffer.byteLength(record), backgroundWallMs, afterExecuteUntilTerminalReadMs } };
  };
  try {
    const preview = await run({ phase: 'preview', previewArgs });
    assert.equal(preview.result.previewAvailability, 'available');
    assert.equal(mockCalls.length, 0, 'preview must not call the model');
    assert.equal(preview.result.resultSummary.filePage.total, fixtureFiles.length);
    const execution = await run({ phase: 'execute', confirmed: true, previewId: preview.result.resultSummary.previewId });
    const summary = execution.result.resultSummary;
    assert.equal(summary.status, 'completed');
    assert.equal(summary.coverage.completed, fixtureFiles.length);
    assert.equal(summary.modelCalls, 1);
    assert.deepEqual(order, ['preview', 'beforeSendRecapture', 'mockModel', 'afterReviewFreshness']);
    assert.equal(summary.snapshotId, snapshotIds[0]);
    assert.equal(snapshotIds[1], snapshotIds[0]);
    assert.equal(snapshotIds[2] !== snapshotIds[0], changeAfterModel);
    assert.equal(summary.outdated, changeAfterModel);
    return { previewServiceWallMs, executeServiceWallMs, captures, mockModel: { calls: mockCalls.length, ...mockCalls[0] },
      storage: { previewJob: preview.storage, executeJob: execution.storage },
      report: { status: summary.status, completedFiles: summary.coverage.completed, outdated: summary.outdated }, order };
  } finally {
    await jobs.dispose();
    service.dispose();
  }
}

export async function benchmarkChangesLifecycle({ selected = ['git-working'], samples = 1, mockLatencyMs = 20, changeAfterModel = false } = {}) {
  if (!Array.isArray(selected) || !selected.length || selected.some(scenario => !scenarios.includes(scenario))) throw new Error('Unknown benchmark scenario');
  if (!Number.isSafeInteger(samples) || samples < 1 || samples > 20) throw new Error('Expected 1–20 samples per scenario');
  if (!Number.isSafeInteger(mockLatencyMs) || mockLatencyMs < 0 || mockLatencyMs > 1000) throw new Error('Expected mock latency 0–1000 ms');
  if (changeAfterModel && selected.includes('svn-history')) throw new Error('Mutation control applies to working snapshots only');
  const measured = [];
  for (const scenario of selected) {
    for (let sample = 1; sample <= samples; sample++) {
      const prefix = 'dsh-changes-lifecycle-';
      const base = await mkdtemp(path.join(os.tmpdir(), prefix));
      try { measured.push({ scenario, sample, ...await runSample(base, await makeFixture(base, scenario), mockLatencyMs, changeAfterModel) }); }
      finally {
        assert.ok(path.basename(base).startsWith(prefix));
        await rm(base, { recursive: true, force: true });
      }
    }
  }
  const result = { mock: true, network: false, platform: process.platform, node: process.version, mockLatencyMs, fixtureFiles: fixtureFiles.length, samples: measured, limitations: [
    'Synthetic three-file single-pass changes fixtures and in-process model; not real-provider latency, quality, or production-scale performance. Fixture setup and cleanup are not timed.',
    'Capture counters cover instrumented adapter calls and successful stdout/local source reads, not all process or filesystem I/O. Phase times and service/background times overlap; do not sum them.',
    'Mock timing measures response preparation and synthetic delay before yielding chunks, not service parsing/checkpoint time or external network.',
    'Durable job JSON write counters exclude the separate private artifact file; execute tail includes final persistence, terminal wait/status and JSON parsing, not isolated disk time.',
  ] };
  assert.ok(!JSON.stringify(result).includes(fixtureMarker));
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [scenario = 'all', samples = '3', ...extra] = process.argv.slice(2);
  if (extra.length || !/^\d+$/.test(samples)) throw new Error('Usage: changes-lifecycle-benchmark.mjs [git-working|svn-working|svn-history|all] [samples]');
  const result = await benchmarkChangesLifecycle({ selected: scenario === 'all' ? scenarios : [scenario], samples: Number(samples) });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
