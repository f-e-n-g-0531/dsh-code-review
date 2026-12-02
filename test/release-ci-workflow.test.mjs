import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = () => readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const names = /^  (?:test|prepare-release|publish-npm|publish-github):$/m;
const jobs = async () => (await workflow()).split(names);

const has = (text, ...parts) => parts.forEach(part => assert.ok(text.includes(part), 'Missing: ' + part));
const lacks = (text, ...parts) => parts.forEach(part => assert.ok(!text.includes(part), 'Unexpected: ' + part));
const ordered = (text, ...parts) => {
  let previous = -1;
  for (const part of parts) {
    const index = text.indexOf(part);
    assert.ok(index > previous, 'Missing or out of order: ' + part);
    previous = index;
  }
};

test('frozen tag package check stays in one read-only test cell', async () => {
  const [header, matrix] = await jobs();
  has(header, "format('release-{0}', github.ref)", 'cancel-in-progress: false');
  has(matrix, "if: github.event_name != 'workflow_dispatch' || !inputs.publish", 'contents: read',
    'name: Verify frozen-tag package install', "matrix.os == 'ubuntu-latest' && matrix.node == 24");
  lacks(matrix, 'environment:', 'contents: write', 'NPM_AUTOMATION_TOKEN', 'npm publish', 'gh release create');
});

test('build once and gate two independent deployments on one preserved artifact', async () => {
  const [, , prepare, npm, github] = await jobs();
  has(prepare, 'inputs.publish', '&& github.run_attempt == 1', 'verify-release-ci.mjs',
    'RELEASE_CI_RUN_ID: ${{ inputs.ci_run_id }}', 'verify-installed.mjs', 'actions/upload-artifact@v4');
  assert.equal(prepare.split('npm pack').length - 1, 1);
  lacks(prepare, 'environment:', 'contents: write', 'NODE_AUTH_TOKEN', 'npm publish', 'gh release create');
  has(npm, ['needs: prepare-release', '    environment: npm-release'].join('\n'),
    ['name: Publish npm', '        if: github.run_attempt == 1', '        env:', '          NODE_AUTH_TOKEN: ${{ secrets.NPM_AUTOMATION_TOKEN }}'].join('\n'));
  ordered(npm, 'actions/download-artifact@v4', 'verify-release-artifact.mjs', 'check-npm-version-absent.mjs', 'npm publish', 'verify-published.mjs');
  lacks(npm, 'contents: write', 'npm pack', 'gh release create');
  has(github, ['needs: [prepare-release, publish-npm]', '    environment: code-review-release'].join('\n'), 'contents: write');
  ordered(github, 'actions/download-artifact@v4', 'verify-release-artifact.mjs', 'verify-published.mjs',
    'check-github-release.mjs', 'gh release create', 'gh release download', 'cmp release/SHA256SUMS.txt');
  lacks(github, 'npm pack', 'npm publish', 'NODE_AUTH_TOKEN', 'NPM_AUTOMATION_TOKEN', 'always()');
  for (const section of [npm, github]) {
    has(section, 'actions: read', 'github-token: ${{ github.token }}', 'run-id: ${{ github.run_id }}');
  }
  for (const section of [prepare, npm, github]) {
    has(section, 'name: release-${{ github.ref_name }}-${{ github.run_id }}', 'ref: ${{ github.sha }}', 'persist-credentials: false');
  }
});
