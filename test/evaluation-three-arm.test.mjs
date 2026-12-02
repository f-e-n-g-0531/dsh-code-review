import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARMS, evaluateThreeArms, threeArmPlanTemplate } from '../evaluation/three-arm.mjs';
import { incidentReportDigest } from '../evaluation/incident-eval.mjs';

async function fixture() {
  const plan = await threeArmPlanTemplate();
  Object.assign(plan, { observationKind: 'fixture', cohortRef: 'demo', provider: 'offline', model: 'mock', runtimeVersion: 'fixture-v1' });
  for (const [i, c] of plan.cases.entries()) Object.assign(c, { snapshotId: 'test-' + i, baseRevision: 'base', targetRevision: 'target' });
  const run = (arm, index, candidate, outcome, expectationId) => {
    const { id: caseId, materialSha256, ...snapshot } = plan.cases[index];
    const { cohortRef, provider, model, runtimeVersion } = plan;
    const identity = { ...snapshot, provider, model, runtimeVersion };
    const calls = arm === 'staged' ? 3 : 1;
    const artifact = arm === 'no-plugin' ? { response: candidate ?? 'No candidate.',
      candidates: candidate ? [{ start: 0, end: candidate.length }] : [], scopeStatus: 'complete',
      normalizer: 'fixture-normalizer', normalizationRef: 'fixture-span-record' } : {
      status: 'completed', snapshotId: identity.snapshotId, model: { provider, model }, runtime: { version: runtimeVersion },
      execution: { executionStrategy: arm }, files: [{ fileId: 'f', path: 'subject.mjs', status: 'completed' }],
      findings: candidate ? [{ fileId: 'f', title: candidate, ...(arm === 'staged' ?
        { verification: { status: 'completed', verdict: 'uncertain' } } :
        { verification: { status: 'not-requested', method: 'single-pass-model', causality: 'model-assessed' },
          anchor: { kind: 'line' }, validation: { schema: 'validated', identity: 'validated', anchor: 'exact-snapshot' } }) }] : [],
      modelCalls: calls, ...(arm === 'single-pass' ? { executionAssurance: { mode: arm, independentVerification: false, protocolValid: true } } : {})
    };
    return { caseId, arm, identity, materialSha256, cohortRef, receiptRef: 'fixture-receipt',
      jobStatus: 'completed', artifact, calls, elapsedMs: 11, ...(outcome ? { judgements: [{ findingIndex: 0,
        reportSha256: incidentReportDigest(artifact), outcome, ...(expectationId ? { expectationId } : {}),
        reviewer: 'fixture-judge', judgementRef: 'fixture-judgement', evidenceRefs: ['after:3-4'] }] } : {}) };
  };
  return { plan, run };
}

test('fixed four-case three-arm matrix with mixed observations retains all planned denominators', async () => {
  const { plan, run } = await fixture();
  assert.equal(new Set(plan.cases.map(c => c.materialSha256)).size, 4);
  const runs = [run('single-pass', 0, 'missed close', 'truePositive', 'missed-close-on-rejection'),
    run('staged', 1, 'remove finally', 'harmful'), run('no-plugin', 2, 'late write')];
  runs[1].artifact.status = 'partial';
  runs[1].judgements[0].reportSha256 = incidentReportDigest(runs[1].artifact);
  const failed = run('staged', 3);
  delete failed.artifact; delete failed.calls; delete failed.elapsedMs; failed.jobStatus = 'failed';
  const { comparisonReady, scores } = await evaluateThreeArms(plan, [...runs, failed]);
  assert.equal(comparisonReady, false);
  assert.deepEqual(Object.keys(scores), ARMS);
  for (const arm of ARMS) {
    assert.equal(scores[arm].operations.plannedRuns, 4);
    assert.equal(scores[arm].quality.recallDenominator, 2);
    assert.equal(scores[arm].quality.cleanRuns, 2);
    assert.equal(scores[arm].operations.callsKnownRuns, 1);
  }
  assert.equal(scores['single-pass'].quality.recall, 0.5);
  assert.equal(scores['single-pass'].operations.completeRuns, 1);
  assert.equal(scores.staged.quality.cleanHarmfulRate, 0.5);
  assert.equal(scores.staged.operations.incompleteRuns, 4);
  assert.equal(scores.staged.operations.missingRuns, 2);
  assert.equal(scores.staged.runs[3].jobStatus, 'failed');
  assert.equal(scores['no-plugin'].quality.unresolved, 1);
  assert.equal(scores['no-plugin'].quality.precision, null);
});

test('fully adjudicated fixture matrix can be ready without claiming real-model quality', async () => {
  const { plan, run } = await fixture();
  const runs = ARMS.flatMap(arm => [run(arm, 0, 'missed close', 'truePositive', 'missed-close-on-rejection'),
    run(arm, 1), run(arm, 2, 'late write', 'truePositive', 'old-result-writes-late'), run(arm, 3)]);
  const result = await evaluateThreeArms(plan, runs);
  assert.equal(result.observationKind, 'fixture');
  assert.equal(result.comparisonReady, true);
  for (const arm of ARMS) assert.equal(result.scores[arm].quality.recall, 1);
  assert.equal(JSON.stringify(result).includes('missed close'), false);
  delete runs.find(r => r.arm === 'no-plugin').calls;
  assert.equal((await evaluateThreeArms(plan, runs)).comparisonReady, false);
  const unresolved = runs.find(r => r.arm === 'single-pass');
  unresolved.judgements[0].outcome = 'unresolved';
  assert.equal((await evaluateThreeArms(plan, runs)).scores['single-pass'].quality.unresolved, 1);
});

test('rejects scope drift, duplicates, swapped strategies, retries and changed artifacts', async () => {
  const { plan, run } = await fixture();
  const p = run('single-pass', 0, 'missed close', 'truePositive', 'missed-close-on-rejection');
  const n = run('no-plugin', 0, 'missed close', 'truePositive', 'missed-close-on-rejection');
  await assert.rejects(evaluateThreeArms(plan, [p, p]), /duplicate/);
  for (const [mutate, expected, r] of [
    [v => { v.materialSha256 = 'other'; }, /material/, p],
    [v => { v.identity.model = 'other'; }, /identity/, p],
    [v => { v.artifact.execution.executionStrategy = 'staged'; }, /strategy/, p],
    [v => { v.artifact.files[0].path = 'other.mjs'; }, /sample scope/, p],
    [v => { v.artifact.modelCalls = 2; }, /inconsistent model call/, p],
    [v => { v.calls = 2; }, /one-call limit/, n],
    [v => { v.artifact.response += ' (edited)'; }, /digest/, n],
    [v => { v.artifact.candidates[0].end = 100; }, /candidate span/, n],
    [v => { v.artifact = p.artifact; }, /plain-response/, n],
    [v => { v.arm = 'retry'; }, /unplanned/, p]
  ]) {
    const copy = structuredClone(r); mutate(copy);
    await assert.rejects(evaluateThreeArms(plan, [copy]), expected);
  }
  plan.cases[0].materialSha256 = 'other';
  await assert.rejects(evaluateThreeArms(plan, []), /fixed case.material/);
});

test('offline CLI emits a neutral plan, scores preserved missing cells and hashes artifacts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-three-arm-'));
  try {
    const cli = fileURLToPath(new URL('../evaluation/three-arm-cli.mjs', import.meta.url));
    const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }));
    const template = invoke('template');
    const { plan, run } = await fixture();
    assert.equal(template.observationKind, null);
    assert.deepEqual(template.cases.map(c => c.materialSha256), plan.cases.map(c => c.materialSha256));
    assert.equal(JSON.stringify(template).includes('expectations'), false);
    const p = join(dir, 'plan.json'), r = join(dir, 'runs.json'), a = join(dir, 'artifact.json');
    const sample = run('no-plugin', 0, 'missed close', 'truePositive', 'missed-close-on-rejection');
    await Promise.all([[p, plan], [r, [sample]], [a, sample.artifact]].map(([path, value]) =>
      writeFile(path, JSON.stringify(value), 'utf8')));
    assert.equal(invoke('digest', a).reportSha256, sample.judgements[0].reportSha256);
    const result = invoke('score', p, r);
    assert.equal(result.comparisonReady, false);
    assert.equal(result.scores['no-plugin'].operations.missingRuns, 3);
    assert.equal(result.scores['no-plugin'].quality.truePositive, 1);
    assert.equal(result.scores.staged.operations.missingRuns, 4);
  } finally { await rm(dir, { recursive: true }); }
});
