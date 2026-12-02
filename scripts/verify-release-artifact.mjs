import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import './verify-tag.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const dir = new URL('../release/', import.meta.url);
const name = `feng0531-dsh-code-review-${version}.tgz`;
const entries = await readdir(dir, { withFileTypes: true });
if (entries.length !== 2 || entries.some(entry => !entry.isFile() || ![name, 'SHA256SUMS.txt'].includes(entry.name))) {
  throw new Error('Expected exactly the versioned release archive and SHA256SUMS.txt');
}
const bytes = await readFile(new URL(name, dir));
const digest = createHash('sha256').update(bytes).digest('hex');
const manifest = await readFile(new URL('SHA256SUMS.txt', dir), 'utf8');
if (manifest !== `${digest}  ${name}\n`) throw new Error('Original release artifact checksum mismatch');
console.log(`Verified release artifact: ${name} (${bytes.length} bytes)`);
