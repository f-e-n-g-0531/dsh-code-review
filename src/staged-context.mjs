import { decode, hash, relativePath } from './content.mjs';
import { checked } from './process.mjs';
import { assertNonSecretPath } from './secret-path.mjs';
import { measureSnapshotCommand } from './snapshot-capture-metrics.mjs';

const EMPTY_BLOBS = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]);
const FLAGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

async function entryAt(root, name, options) {
  const args = ['ls-files', '--stage', '-z', '--', ':(top,literal)' + name, ':(top,literal,exclude)' + name + '/'];
  const read = args => measureSnapshotCommand(() => checked('git', [...FLAGS, ...args], { ...options, cwd: root, maxBytes: 64 * 1024 }), 'metadata');
  const raw = utf8(await read(args));
  if (!raw) throw new Error('Index context requires an existing tracked stage-zero file');
  if (!raw.endsWith('\0')) throw new Error('Incomplete index context entry');
  const entries = raw.slice(0, -1).split('\0').map(record => {
    const fields = /^(\d{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/.exec(record);
    if (!fields || fields[4] !== name) throw new Error('Index context lookup escaped its exact path');
    return { mode: fields[1], oid: fields[2], stage: fields[3] };
  });
  if (entries.length !== 1 || entries[0].stage !== '0') throw new Error('Index context has unresolved stages');
  const { mode, oid } = entries[0];
  if (!['100644', '100755'].includes(mode)) throw new Error('Index context requires a regular blob; links and submodules are excluded');
  if (EMPTY_BLOBS.has(oid)) {
    // ls-files --stage exposes intent-to-add as an empty blob. With -z,
    // --debug emits the path record first, then its fixed diagnostic fields.
    const debug = utf8(await read(args.toSpliced(2, 0, '--debug')));
    const body = debug.startsWith(raw) ? debug.slice(raw.length) : '';
    const flags = /^  ctime: [^\n]*\n  mtime: [^\n]*\n  dev: [^\n]*\n  uid: [^\n]*\n  size: [^\n]*\tflags: ([0-9a-f]{1,8})\r?\n$/i.exec(body);
    if (!flags) throw new Error('Cannot verify empty index context entry flags');
    if (Number.parseInt(flags[1], 16) & 0x20000000) throw new Error('Intent-to-add is not staged source context');
  }
  return { mode, oid };
}

// Object reads bypass working files, working encodings, and checkout/smudge
// filters. Verification repeats exact stage metadata, not worktree hashes.
export function stagedContextReader(root, options) {
  const captured = new Map();
  const identity = entry => entry.mode + ':' + entry.oid;
  async function read(rootAt, name, scoped = {}) {
    if (rootAt !== root) throw new Error('Index context repository changed');
    relativePath(name);
    assertNonSecretPath(name);
    const bound = { ...options, ...scoped };
    const maxBytes = Math.min(bound.maxFileBytes ?? 256 * 1024, 256 * 1024);
    const entry = await entryAt(root, name, bound);
    const entryId = identity(entry);
    if (captured.has(name) && captured.get(name) !== entryId) throw new Error('Index context entry changed during capture');
    const bytes = await measureSnapshotCommand(() => checked('git', [...FLAGS, 'cat-file', 'blob', entry.oid], { ...bound, cwd: root, maxBytes }), 'source');
    captured.set(name, entryId);
    return decode(bytes);
  }
  async function verify() {
    const entries = [...captured].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const [name, entryId] of entries) {
      if (identity(await entryAt(root, name, options)) !== entryId) throw new Error('Index context entry changed during capture');
    }
    return hash(JSON.stringify(entries));
  }
  return { read, verify };
}
