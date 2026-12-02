// 0 = absent; 3 = existing formal release, verify in place without replacing it.
const { GITHUB_REPOSITORY: repository, GITHUB_REF_NAME: tag, GH_TOKEN: token } = process.env;
if (!repository || !/^v[0-9]+[.][0-9]+[.][0-9]+$/.test(tag ?? '') || !token) throw new Error('Missing release identity');
const url = `https://api.github.com/repos/${repository}/releases`;
const options = { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, redirect: 'error' };
const check = relative => fetch(relative, { ...options, signal: AbortSignal.timeout(30000) });
const result = await check(`${url}/tags/${tag}`);
if (result.ok) {
  const release = await result.json();
  if (release.tag_name !== tag || release.draft !== false || release.prerelease !== false) throw new Error('Conflicting GitHub Release');
  console.log('Formal release already exists; verify its assets without modifying it');
  process.exitCode = 3;
} else {
  if (result.status !== 404) throw new Error(`Cannot verify GitHub Release status (HTTP ${result.status})`);
  // The tag endpoint can omit drafts. The release job has contents:write;
  // enumerate releases (including drafts) before allowing a new mutation.
  let complete = false;
  for (let page = 1; page <= 20; page++) {
    const response = await check(`${url}?per_page=100&page=${page}`);
    if (!response.ok) throw new Error(`Cannot verify release inventory (HTTP ${response.status})`);
    const releases = await response.json();
    if (!Array.isArray(releases) || releases.length > 100) throw new Error('Unexpected release inventory');
    if (releases.some(release => release.tag_name === tag)) throw new Error('Existing draft or conflicting release; inspect before creating another release');
    const link = response.headers.get('link') ?? '';
    if (!link.includes('rel="next"')) { complete = true; break; }
  }
  if (!complete) throw new Error('Release inventory exceeds verification limit');
}
