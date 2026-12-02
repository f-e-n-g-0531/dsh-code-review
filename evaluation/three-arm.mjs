import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readLocal } from '../src/content.mjs';
import { loadEvaluationInputs } from './load-inputs.mjs';
import { incidentReportDigest, validateIncidentManifest, validateIncidentReport,
  validateFindingJudgements, summarizeIncidentObservations } from './incident-eval.mjs';

export const ARMS = Object.freeze(['single-pass', 'staged', 'no-plugin']);
const root = fileURLToPath(new URL('./', import.meta.url));
const states = ['completed', 'failed', 'cancelled', 'interrupted'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.trim().length > 0;
const exact = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));
const require = (ok, label) => { if (!ok) throw new Error('Invalid three-arm evaluation: ' + label); };
const readJson = async path => JSON.parse((await readLocal(root, path, { maxFileBytes: 65536 })).text);

// Read and hash-check the same before/after/contract tuple for all three arms.
async function fixedCases() {
  const manifest = await readJson('manifest.json'), gold = await readJson('three-arm-gold.json');
  require(manifest.kind === 'synthetic' && manifest.version === 1 && manifest.cases.length === 4 &&
    Object.keys(gold).length === 4, 'fixed manifest');
  const cases = [];
  for (const sample of manifest.cases) {
    await loadEvaluationInputs(root, sample);
    const expectations = gold[sample.id];
    require(Array.isArray(expectations) && expectations.some(item => item.kind === 'positive') ===
      sample.expectedRegression, 'fixed gold');
    const material = Object.fromEntries(sample.inputs.map(({ role, sha256 }) => [role, sha256]));
    cases.push({ id: sample.id, materialSha256: incidentReportDigest(material), expectations });
  }
  return cases;
}

export async function threeArmPlanTemplate() {
  return { version: 1, kind: 'offline-three-arm', observationKind: null, cohortRef: null,
    provider: null, model: null, runtimeVersion: null, cases: (await fixedCases()).map(c => ({
      id: c.id, materialSha256: c.materialSha256, snapshotId: null, baseRevision: null, targetRevision: null
    })) };
}

// A distinct artifact format: original answer plus a human transcription of
// candidate spans. No fake plugin report, protocol result or verification state.
function plainObservation(artifact) {
  require(exact(artifact, ['response', 'candidates', 'scopeStatus', 'normalizer', 'normalizationRef']) &&
    text(artifact.response) && artifact.response.length <= 2000000 &&
    text(artifact.normalizer) && text(artifact.normalizationRef) &&
    ['complete', 'incomplete', 'unknown'].includes(artifact.scopeStatus) &&
    Array.isArray(artifact.candidates) && artifact.candidates.length <= 10000, 'plain-response artifact');
  let previous = 0;
  for (const span of artifact.candidates) {
    require(exact(span, ['start', 'end']) && count(span.start) && count(span.end) && span.start >= previous &&
      span.end > span.start && span.end <= artifact.response.length &&
      text(artifact.response.slice(span.start, span.end)), 'plain-response candidate span');
    previous = span.end;
  }
  return { complete: artifact.scopeStatus === 'complete', findingCount: artifact.candidates.length };
}

export async function evaluateThreeArms(plan, runs) {
  const cases = await fixedCases();
  require(exact(plan, ['version', 'kind', 'observationKind', 'cohortRef', 'provider', 'model', 'runtimeVersion', 'cases']) &&
    plan.version === 1 && plan.kind === 'offline-three-arm' && ['fixture', 'captured'].includes(plan.observationKind) &&
    [plan.cohortRef, plan.provider, plan.model, plan.runtimeVersion].every(text) && Array.isArray(plan.cases) &&
    plan.cases.length === cases.length, 'preregistered plan');
  for (const [i, c] of cases.entries()) {
    const entry = plan.cases[i];
    require(exact(entry, ['id', 'materialSha256', 'snapshotId', 'baseRevision', 'targetRevision']) &&
      entry.id === c.id && entry.materialSha256 === c.materialSha256, 'fixed case/material fingerprints');
    c.identity = { snapshotId: entry.snapshotId, baseRevision: entry.baseRevision, targetRevision: entry.targetRevision,
      provider: plan.provider, model: plan.model, runtimeVersion: plan.runtimeVersion };
    c.adjudication = { status: 'confirmed', reviewer: 'synthetic-fixture-maintainers', judgementRef: 'three-arm-gold.json' };
    c.runIds = [...ARMS];
  }
  // Reuse the strict manifest identity and gold shape; this internal projection
  // is not exported as an incident corpus or represented as real business data.
  validateIncidentManifest({ version: 1, kind: 'real-incidents', cases: cases.map(({ materialSha256, ...c }) => c) });
  require(Array.isArray(runs) && runs.length <= cases.length * ARMS.length, 'run collection');
  const byCase = new Map(cases.map(c => [c.id, c])), observations = new Map();
  for (const run of runs) {
    require(exact(run, ['caseId', 'arm', 'identity', 'materialSha256', 'cohortRef', 'receiptRef', 'jobStatus',
      'artifact', 'calls', 'elapsedMs', 'judgements']), 'run fields');
    const c = byCase.get(run.caseId), key = JSON.stringify([run.caseId, run.arm]);
    require(c && ARMS.includes(run.arm) && !observations.has(key), 'unplanned/duplicate run');
    require(isDeepStrictEqual(run.identity, c.identity) && run.materialSha256 === c.materialSha256 &&
      run.cohortRef === plan.cohortRef && text(run.receiptRef), 'run identity/material/receipt');
    require(states.includes(run.jobStatus) && (run.elapsedMs === undefined ||
      Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0), 'run status/timing');
    require(run.calls === undefined || count(run.calls), 'model call count');
    const plain = run.arm === 'no-plugin', artifact = run.artifact;
    let complete = false, findingCount, calls = run.calls;
    if (artifact != null) {
      if (plain) {
        ({ complete, findingCount } = plainObservation(artifact));
      } else {
        ({ complete, findings: findingCount } = validateIncidentReport(artifact, c.identity));
        require(artifact.execution?.executionStrategy === run.arm, 'recorded plugin strategy');
        require(artifact.files.length <= 1 && artifact.files.every(file =>
          file.path === 'subject.mjs' && file.status !== 'excluded'), 'plugin report sample scope');
        if (run.arm === 'single-pass') {
          const proof = artifact.executionAssurance;
          complete = complete && proof?.mode === 'single-pass' && proof.independentVerification === false &&
            proof.protocolValid === true;
        }
        const observedCalls = artifact.modelCalls ?? artifact.diagnostics?.modelCalls;
        require(calls === undefined || observedCalls === undefined || observedCalls === calls, 'inconsistent model call count');
        calls = observedCalls ?? calls;
      }
    }
    if (run.arm !== 'staged') require(calls === undefined || calls <= 1, 'one-call limit');
    complete = complete && run.jobStatus === 'completed' && (run.arm === 'staged' || calls === 1);
    validateFindingJudgements(c, findingCount, artifact == null ? null : incidentReportDigest(artifact), run.judgements);
    observations.set(key, { complete, findingCount, calls, elapsedMs: run.elapsedMs, judgements: run.judgements,
      jobStatus: run.jobStatus });
  }
  const scores = Object.fromEntries(ARMS.map(arm => {
    const results = summarizeIncidentObservations(cases.map(c => ({ ...c, runIds: [arm] })),
      (c, runId) => observations.get(JSON.stringify([c.id, runId])));
    for (const row of results.runs) row.jobStatus = observations.get(JSON.stringify([row.caseId, arm]))?.jobStatus ?? 'missing';
    return [arm, results];
  }));
  const comparisonReady = Object.values(scores).every(({ operations, quality }) =>
    operations.completeRuns === operations.plannedRuns && quality.unresolved === 0);
  return { version: 1, kind: 'offline-three-arm-result', observationKind: plan.observationKind,
    cohortRef: plan.cohortRef, comparisonReady, scores };
}
