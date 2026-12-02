import { readFile } from 'node:fs/promises';

const { name, version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const url = 'https://registry.npmjs.org/' + encodeURIComponent(name) + '/' + encodeURIComponent(version);
const result = await fetch(url, { headers: { 'Cache-Control': 'no-cache' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
if (result.status !== 404) throw new Error(`npm version absence was not confirmed (HTTP ${result.status}); do not publish`);
console.log('Public npm version does not exist');
