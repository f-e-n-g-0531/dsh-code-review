import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { checked } from '../src/process.mjs';
import { createReviewService } from '../src/service.mjs';
import { reviewToolOutput } from '../src/tool-view.mjs';

test('large Git preview and report disclose exclusions without sending excluded rows', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dsh-large-change-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => checked('git', args, { cwd });
  await git('init', '-q');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(cwd, 'main.js'), 'const before = 1;\n');
  await git('add', '.');
  await git('commit', '-qm', 'base');
  await mkdir(path.join(cwd, 'textures'));
  const excluded = 201;
  await Promise.all(Array.from({ length: excluded }, (_, i) =>
    writeFile(path.join(cwd, 'textures', ` excluded-${i}.png`), 'EXCLUDED_BODY')));
  await writeFile(path.join(cwd, 'main.js'), 'const after = 2;\n');
  await git('add', '.');
  await git('commit', '-qm', 'large change');

  let calls = 0;
  const service = createReviewService({ async *stream(request) {
    calls++;
    const text = request.messages[0].content[0].text;
    assert.doesNotMatch(text, /EXCLUDED_BODY|excluded-0/);
    const input = JSON.parse(text);
    assert.equal(input.reviews.length, 1);
    const completion = { status: 'completed', gaps: [] };
    yield { type: 'text-delta', text: JSON.stringify({
      reviews: input.reviews.map(({ fileId }) => ({ fileId, findings: [], limitations: [], completion })),
      limitations: [], completion,
    }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }, { executionStrategy: 'auto', allowModelSending: true, authorize: async () => true });
  t.after(() => service.dispose());
  const exec = { agent: { session: { header: { id: 'fixture', cwd } }, options: { provider: 'mock', model: 'local' } },
    signal: new AbortController().signal };
  const preview = await service.preview({ commit: 'HEAD' }, exec);
  assert.equal(calls, 0);
  assert.deepEqual(preview.files.map(file => file.path), ['main.js']);
  assert.deepEqual(preview.changeInventory, {
    total: excluded + 1, excludedCount: excluded, exclusions: [{ code: 'filtered-resource', count: excluded }],
  });
  const rendered = reviewToolOutput.render({}, { json: JSON.stringify({ resultSummary: preview }), markdown: 'preview' });
  assert.deepEqual(JSON.parse(rendered[0].text.split('\n\n')[1]).changeInventory, preview.changeInventory);
  const { report, markdown, technicalMarkdown } = await service.execute({ previewId: preview.previewId, confirmed: true }, exec);
  assert.equal(calls, 1);
  assert.equal(report.status, 'completed');
  assert.equal(report.coverage.completed, 1);
  assert.equal(preview.size.excludedFileCount, excluded);
  assert.equal(report.size.excludedFileCount, excluded);
  assert.deepEqual(report.changeInventory, preview.changeInventory);
  for (const text of [markdown, technicalMarkdown]) assert.match(text, /201 项未纳入正文审核（资源后缀 201）/);
});
