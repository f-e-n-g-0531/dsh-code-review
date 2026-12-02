import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.mjs';
import { checked } from '../src/process.mjs';

test('registered preview discloses host limits without treating an estimate as an exact count', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-host-capacity-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => checked('git', args, { cwd });
  await git('init', '-q');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'user.name', 'Fixture');
  await writeFile(path.join(cwd, 'sample.js'), 'export const value = 1;\n');
  await git('add', 'sample.js');
  await git('commit', '-qm', 'base');
  await writeFile(path.join(cwd, 'sample.js'), 'export const value = 2;\n');

  const definitions = new Map(), disposers = [];
  const exec = {
    agent: { session: { header: { id: 'capacity-owner', cwd } }, options: { provider: 'mock', model: 'tiny' } },
    signal: new AbortController().signal,
  };
  let metadataCalls = 0;
  apply({
    tools: { register: definition => definitions.set(definition.name, definition) },
    workingDirectory: { ensure: async () => cwd },
    llm: {
      async resolveModelInfo(provider, model, signal) {
        assert.equal(provider, 'mock');
        assert.equal(model, 'tiny');
        assert.ok(signal);
        metadataCalls++;
        return { context: { contextWindow: 2048, maxOutputTokens: 512 }, defaultMaxTokens: 300 };
      },
      async *stream() { assert.fail('preview must not send'); },
    },
    tokenMeter: { estimateMessage() { assert.fail('heuristic must not drive admission'); } },
    on(event, callback) { if (event === 'dispose') disposers.push(callback); },
  });
  t.after(async () => { for (const cb of disposers) await cb(); });
  const result = await definitions.get('code_review_preview').execute({}, exec);
  const { plan } = JSON.parse(result.json);
  assert.equal(metadataCalls, 1);
  assert.equal(plan.executionStrategy, 'single-pass');
  assert.equal(plan.capacity.logicalBytes, 'fits');
  assert.equal(plan.capacity.modelContext.contextWindowTokens, 2048);
  assert.equal(plan.capacity.modelContext.inputTokens, null);
  assert.equal(plan.tokenFits, 'unknown');
  assert.equal(plan.capacity.output.requestedTokens, 300);
  assert.equal(plan.capacity.output.responseFits, 'unknown');
  assert.equal(plan.maximumCalls, 1);
});
