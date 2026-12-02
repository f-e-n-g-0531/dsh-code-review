import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmarkChangesLifecycle } from '../scripts/changes-lifecycle-benchmark.mjs';

const countFields = ['commands', 'treeQueries', 'metadataStdoutBytes', 'sourceStdoutBytes', 'localSourceBytes'];

test('offline lifecycle reports real capture, review and saved-job metrics without source or fixture paths', async () => {
  const benchmark = await benchmarkChangesLifecycle({ mockLatencyMs: 0 });
  assert.equal(benchmark.network, false);
  assert.equal(benchmark.mock, true);
  assert.equal(benchmark.samples.length, 1);
  const [sample] = benchmark.samples;
  assert.deepEqual(sample.order, ['preview', 'beforeSendRecapture', 'mockModel', 'afterReviewFreshness']);
  assert.deepEqual(sample.report, { status: 'completed', completedFiles: benchmark.fixtureFiles, outdated: false });
  assert.equal(sample.mockModel.calls, 1);
  assert.ok(sample.mockModel.userInputBytes > 0 && sample.mockModel.outputBytes > 0);
  const counters = [];
  for (const stage of ['preview', 'beforeSendRecapture', 'afterReviewFreshness']) {
    const capture = sample.captures[stage];
    assert.ok(Number.isFinite(capture.wallMs) && capture.wallMs >= 0);
    assert.ok(capture.phases['working-capture'].commands > 0);
    assert.ok(capture.phases['working-capture'].treeQueries > 0);
    assert.ok(capture.phases['working-capture'].sourceStdoutBytes > 0);
    assert.ok(capture.phases['working-recheck'].localSourceBytes > 0);
    counters.push(Object.values(capture.phases).map(phase => countFields.map(field => phase[field])));
  }
  assert.deepEqual(counters[1], counters[0]);
  assert.deepEqual(counters[2], counters[0]);
  for (const job of Object.values(sample.storage)) {
    assert.ok(job.committedWrites >= 3);
    assert.ok(job.finalRecordBytes > 0);
  }
  assert.ok(Number.isFinite(sample.storage.executeJob.afterExecuteUntilTerminalReadMs));
  assert.doesNotMatch(JSON.stringify(benchmark), /synthetic-lifecycle-source|dsh-changes-lifecycle-|a\.txt|snapshotId|jobId|previewId/);
});

test('working fixture mutation during the mock stream still yields a stale saved report', async () => {
  const { samples: [sample] } = await benchmarkChangesLifecycle({ mockLatencyMs: 0, changeAfterModel: true });
  assert.equal(sample.report.outdated, true);
  assert.equal(sample.report.completedFiles, 3);
  assert.equal(sample.mockModel.calls, 1);
});

test('invalid fixture and sample arguments fail rather than silently measuring nothing', async () => {
  await assert.rejects(benchmarkChangesLifecycle({ selected: [] }), /Unknown benchmark scenario/);
  await assert.rejects(benchmarkChangesLifecycle({ samples: 0 }), /1–20 samples/);
  await assert.rejects(benchmarkChangesLifecycle({ selected: ['svn-history'], changeAfterModel: true }), /working snapshots only/);
});
