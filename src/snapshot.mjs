import { createSvnCaptureBudget } from './svn-capture-budget.mjs';
import { captureSvnDependencyChain } from './svn-dependency-chain.mjs';
import { createSvnNavigationBudget } from './svn-navigation-budget.mjs';
import { captureSvnExplicitContext } from './svn-explicit-context.mjs';
import { captureDependencyChain } from './dependency-chain.mjs';
import { captureSvnCallers } from './svn-caller-capture.mjs';
import { captureCallers } from './caller-capture.mjs';
import { validateCallerScopes } from './caller-index.mjs';
import { bindBusinessRequirement, validateBusinessRequirement } from './business-requirement.mjs';
import { gitContextIndex, svnContextIndex } from './tracked-context.mjs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { captureGitHistory } from './git-history.mjs';
import { captureGit } from './git.mjs';
import { stagedContextReader } from './staged-context.mjs';
import { captureProjectRules } from './project-rules.mjs';
import { captureSvn } from './svn.mjs';
import { captureSvnHistory } from './svn-history.mjs';
import { readLocal, relativePath, hash } from './content.mjs';
import { CHANGE_SCOPES } from './git-change-scope.mjs';
import { measureSnapshotCapture, measureSnapshotLocalSource, snapshotCapturePhase } from './snapshot-capture-metrics.mjs';

export async function detectVcs(cwd) {
  let current = await realpath(cwd);
  for (;;) {
    const found = [];
    for (const type of ['git', 'svn']) {
      try { await lstat(path.join(current, '.' + type)); found.push(type); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (found.length > 1) throw new Error('Ambiguous VCS root');
    if (found.length) return found[0];
    const parent = path.dirname(current);
    if (parent === current) throw new Error('No Git or SVN working copy found');
    current = parent;
  }
}

function validateSnapshotOptions(options) {
  validateBusinessRequirement(options.businessRequirement);
  const { rulePaths = [], contextPaths = [], maxContextFiles = 20, maxSnapshotBytes = 4 * 1024 * 1024 } = options;
  for (const value of [maxContextFiles, maxSnapshotBytes]) if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid snapshot limit');
  if (!Array.isArray(contextPaths) || contextPaths.length > maxContextFiles) throw new Error('Context file limit exceeded');
  for (const name of contextPaths) relativePath(name);
  if (options.autoContext !== undefined && typeof options.autoContext !== 'boolean') throw new Error('Invalid autoContext option');
  if (options.callerScopePaths !== undefined) validateCallerScopes(options.callerScopePaths);
  if (options.oldContextPaths !== undefined && (!Array.isArray(options.oldContextPaths) || options.oldContextPaths.length > 20 || new Set(options.oldContextPaths).size !== options.oldContextPaths.length)) throw new Error('Invalid old context paths');
  for (const name of options.oldContextPaths ?? []) relativePath(name);
  return { rulePaths, contextPaths, maxContextFiles, maxSnapshotBytes };
}

// Separate internal entry; observation is not a public option or part of snapshot identity.
export function captureSnapshotWithMetrics(cwd, options = {}) {
  return measureSnapshotCapture(() => captureSnapshot(cwd, options));
}

export async function captureSnapshot(cwd, options = {}) {
  const { rulePaths, contextPaths, maxContextFiles, maxSnapshotBytes } = validateSnapshotOptions(options);

  const type = await snapshotCapturePhase('detect-vcs', () => detectVcs(cwd));
  if (options.stagedContext !== undefined && (options.stagedContext !== 'index' || options.changeScope !== 'staged' || type !== 'git' || (options.reviewMode !== undefined && options.reviewMode !== 'changes'))) {
    throw new Error('stagedContext=index requires a staged Git working-copy changes review');
  }
  if (options.changeScope !== undefined) {
    if (typeof options.changeScope !== 'string' || !CHANGE_SCOPES.includes(options.changeScope)) throw new Error('Invalid changeScope; expected worktree, staged or unstaged');
    if (['commit', 'baseRevision', 'targetRevision', 'svnRevision', 'svnBaseRevision', 'svnTargetRevision', 'svnBasePath', 'svnTargetPath'].some(key => options[key] !== undefined)) throw new Error('changeScope applies to Git working-copy comparison only');
    if (type !== 'git') throw new Error('changeScope requires a Git working copy');
  }
  const replacementOptions = options.svnReplacementBaseRevision !== undefined || options.svnReplacementAllowNetwork !== undefined;
  if (replacementOptions) {
    if (type !== 'svn' || ['svnRevision', 'svnBaseRevision', 'svnTargetRevision', 'svnBasePath', 'svnTargetPath', 'commit', 'baseRevision', 'targetRevision'].some(key => options[key] !== undefined)) throw new Error('Replacement repository baseline requires SVN working-copy mode');
    if (typeof options.svnReplacementBaseRevision !== 'string' || !/^(0|[1-9][0-9]*)$/.test(options.svnReplacementBaseRevision) || !Number.isSafeInteger(Number(options.svnReplacementBaseRevision))) throw new Error('Replacement baseline requires fixed numeric revision');
    if (options.svnReplacementAllowNetwork !== undefined && typeof options.svnReplacementAllowNetwork !== 'boolean') throw new Error('Invalid replacement network permission');
  }
  if (options.svnEffectiveMergeinfo !== undefined && type !== 'svn') throw new Error('Effective SVN mergeinfo requires SVN repository');
  if (['svnRevision', 'svnBaseRevision', 'svnTargetRevision', 'svnAllowNetwork', 'svnBasePath', 'svnTargetPath'].some(key => options[key] !== undefined)) {
    if (type !== 'svn') throw new Error('SVN revision parameters require SVN working copy');
    return bindBusinessRequirement(await snapshotCapturePhase('svn-history', () => captureSvnHistory(cwd, options)), options.businessRequirement);
  }
  if (options.oldContextPaths !== undefined && (type !== 'git' || !['commit', 'baseRevision', 'targetRevision'].some(k => options[k] !== undefined))) throw new Error('Old context requires Git historical review');
  if (['commit', 'baseRevision', 'targetRevision'].some(k => options[k] !== undefined)) {
    if (type !== 'git') throw new Error('Git revision review is unsupported on SVN');
    return bindBusinessRequirement(await snapshotCapturePhase('git-history', () => captureGitHistory(cwd, options)), options.businessRequirement);
  }

  if (type === 'svn') {
    const budget = createSvnCaptureBudget(options.signal);
    options = { ...options, signal: budget.signal, svnCaptureBudget: budget };
  }
  const capture = type === 'git' ? captureGit : captureSvn;
  const snapshot = await snapshotCapturePhase('working-capture', () => capture(cwd, options));
  const indexReader = options.stagedContext === 'index' ? stagedContextReader(snapshot.root, options) : undefined;
  const changedPaths = new Map(snapshot.files.map(file => [file.path, file]));
  const excludedChangedPaths = new Set();
  for (const file of snapshot.changeInventory?.excluded ?? []) {
    if (!changedPaths.has(file.path)) {
      excludedChangedPaths.add(file.path);
      changedPaths.set(file.path, file);
    }
  }
  for (const file of [...(indexReader ? snapshot.files : []), ...(snapshot.changeInventory?.excluded ?? [])]) {
    if (file.oldPath && !changedPaths.has(file.oldPath)) {
      excludedChangedPaths.add(file.oldPath);
      changedPaths.set(file.oldPath, { path: file.oldPath, eligibility: 'excluded' });
    }
  }
  const ruleOptions = {
    signal: options.signal,
    files: [...changedPaths.values()],
    ...(indexReader ? { read: async (root, name, scope) => {
      const item = await indexReader.read(root, name, scope);
      const changed = changedPaths.get(name);
      if (changed && changed.right?.hash !== item.hash) throw new Error('Index rule differs from staged change');
      return item;
    } } : {}),
  };
  const captured = await snapshotCapturePhase('working-context', async () => {
    if (!Array.isArray(rulePaths) || rulePaths.some(name => contextPaths.includes(name))) throw new Error('Rule paths must be separate from context paths');
    for (const name of contextPaths) {
      const changed = changedPaths.get(name);
      if (changed && changed.eligibility !== 'reviewable') throw new Error('Context path is an excluded or blocked change');
    }
    const rules = await captureProjectRules(snapshot.root, rulePaths, ruleOptions);
    const adapters = { read: indexReader?.read, excludedChangedPaths };
    const navigationBudget = type === 'svn' ? createSvnNavigationBudget(options.signal) : undefined;
    const navigationOptions = navigationBudget ? { ...options, signal: navigationBudget.signal, svnNavigationBudget: navigationBudget } : options;

    const context = [];
    let autoContext, index, verifyDependencies, explicitSeeds = [], indexOptions = options;
    if (options.autoContext === true && type === 'git') {
      const chain = await captureDependencyChain(snapshot.root, snapshot.files, options, adapters);
      explicitSeeds = chain.explicitSeeds;
      context.push(...chain.context);
      autoContext = chain.autoContext;
      index = chain.index;
      indexOptions = chain.indexOptions;
    } else if (options.autoContext === true) {
      const chain = await captureSvnDependencyChain(snapshot.root, snapshot.files, navigationOptions);
      explicitSeeds = chain.explicitSeeds;
      context.push(...chain.context);
      autoContext = chain.autoContext;
      indexOptions = chain.indexOptions;
      verifyDependencies = chain.verify;
    }
    let verifyExplicit;
    if (type === 'svn' && options.autoContext !== true && contextPaths.length) {
      const explicit = await captureSvnExplicitContext(snapshot.root, [...new Set(contextPaths)].filter(name => !snapshot.files.some(f => f.path === name)).sort(), navigationOptions);
      explicitSeeds = explicit.context;
      verifyExplicit = explicit.verify;
      indexOptions = explicit.options;
    }

    for (const name of [...new Set(contextPaths)].sort()) {
      const changed = changedPaths.get(name);
      if (changed) {
        if (changed.eligibility !== 'reviewable') throw new Error('Context path is an excluded or blocked change');
        if (changed.rightExists === false) throw new Error('Deleted path cannot be working context');
        if (changed.specialData) throw new Error('SVN link records cannot be working source context');
        if (indexReader && (await indexReader.read(snapshot.root, name)).hash !== changed.right.hash) throw new Error('Index context differs from staged change');
        context.push({ path: name, ...changed.right, ...(changed.eolMapping?.new ? { eolMapping: structuredClone(changed.eolMapping.new) } : {}) });
      } else {
        const seed = explicitSeeds.find(c => c.path === name);
        const item = indexReader ? (seed ?? { path: name, ...await indexReader.read(snapshot.root, name, indexOptions) })
          : type === 'svn' && options.autoContext !== true && seed ? structuredClone(seed)
          : { path: name, ...await measureSnapshotLocalSource(() => readLocal(snapshot.root, name, indexOptions)) };
        if (seed && seed.hash !== item.hash) throw new Error('Explicit dependency seed changed during capture');
        if (seed?.eolMapping) item.eolMapping = structuredClone(seed.eolMapping);
        if (seed?.keywordMapping) item.keywordMapping = structuredClone(seed.keywordMapping);
        context.push(item);
      }
    }

    let callerDiscovery, verifyCallers;
    if (options.callerScopePaths !== undefined) {
      const callers = type === 'git'
        ? await captureCallers(snapshot.root, snapshot.files, options.callerScopePaths, options, adapters)
        : await captureSvnCallers(snapshot.root, snapshot.files, options.callerScopePaths, navigationOptions);
      verifyCallers = callers.verify;
      callerDiscovery = { ...callers.discovery, capturedPaths: [] };
      for (const item of callers.context) {
        const present = context.find(c => c.path === item.path);
        const matches = callerDiscovery.candidates.filter(c => c.fromPath === item.path);
        if (present && present.hash !== item.hash) throw new Error('Caller context changed during capture');
        if (!present && context.length >= Math.min(maxContextFiles, 20)) {
          for (const candidate of matches) { candidate.status = 'blocked'; candidate.captureReason = 'Context file limit exceeded'; }
          continue;
        }
        if (!present) context.push(item);
        callerDiscovery.capturedPaths.push(item.path);
        for (const candidate of matches) candidate.status = 'captured';
      }
    }

    return { context, callerDiscovery, autoContext, rules, index, indexOptions, verifyExplicit, verifyDependencies, verifyCallers };
  });
  const { context, callerDiscovery, autoContext, rules, index, indexOptions, verifyExplicit, verifyDependencies, verifyCallers } = captured;
  let stagedContextIdentity;
  await snapshotCapturePhase('working-recheck', async () => {
    // Re-capture verifies both selected sides while collecting explicit context.
    if ((await capture(cwd, indexOptions)).id !== snapshot.id) throw new Error('Snapshot changed while collecting context');
    for (const item of indexReader ? [] : context) {
      // Overlapping staged context reuses the approved index side, not local bytes.
      // The same-side re-capture above verifies its content and index identity,
      // including when the working file differs or no longer exists.
      if (type === 'git' && snapshot.changeScope === 'staged' && snapshot.files.some(file => file.path === item.path)) continue;
      if ((await measureSnapshotLocalSource(() => readLocal(snapshot.root, item.path, indexOptions))).hash !== item.hash) throw new Error('Context changed during capture');
    }
    if (index && (await (type === 'git' ? gitContextIndex : svnContextIndex)(snapshot.root, indexOptions)).fingerprint !== index.fingerprint) throw new Error('Tracked context index changed during capture');
    if (!indexReader) {
      const verifiedRules = await captureProjectRules(snapshot.root, rulePaths, ruleOptions);
      if (JSON.stringify(verifiedRules) !== JSON.stringify(rules)) throw new Error('Rules changed during capture');
    }
    if (verifyExplicit) await verifyExplicit();
    if (verifyDependencies) await verifyDependencies();
    if (verifyCallers) await verifyCallers();
    if (indexReader) stagedContextIdentity = await indexReader.verify();
  });

  const result = { ...snapshot, ...(indexReader ? { stagedContext: 'index', stagedContextIdentity } : {}), context, ...(callerDiscovery ? { callerDiscovery } : {}), ...(autoContext ? { autoContext } : {}), ...(rules.length ? { rules } : {}) };
  delete result.id;
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > maxSnapshotBytes) throw new Error('Snapshot size limit exceeded');
  return bindBusinessRequirement({ ...result, id: hash(serialized) }, options.businessRequirement);
}
