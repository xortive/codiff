// @ts-check

const { execFileSync } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { resolveRangeRefs } = require('./git-state/commit.cjs');
const {
  decodeReviewSource,
  decodeResolvedReviewSource,
  formatReviewSourceIdentity,
} = require('../core/lib/review-source-codec.cjs');

/**
 * @typedef {import('../core/types.ts').ReviewSource} ReviewSource
 * @typedef {import('../core/types.ts').CodiffLaunchOptions} CodiffLaunchOptions
 * @typedef {{key: string; repositoryRoot: string; sourceKey: string; planDirectory?: string; range?: Extract<ReviewSource, {type: 'range'}>}} WindowIdentity
 */

/** @param {string} path */
const getRealPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** @param {string} repositoryPath */
const resolveRepositoryRoot = (repositoryPath) => {
  const resolvedPath = resolve(repositoryPath);

  try {
    return getRealPath(
      execFileSync('git', ['-C', resolvedPath, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
      }).trim(),
    );
  } catch {
    return getRealPath(resolvedPath);
  }
};

/** @param {string} repositoryRoot @param {string} ref */
const resolveCommitRef = (repositoryRoot, ref) => {
  try {
    return execFileSync('git', ['-C', repositoryRoot, 'rev-parse', '--verify', `${ref}^{commit}`], {
      encoding: 'utf8',
    })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
};

/** @param {string} repositoryRoot */
const hasWorkingTreeChanges = (repositoryRoot) => {
  try {
    return Boolean(
      execFileSync(
        'git',
        ['-C', repositoryRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
        { encoding: 'utf8' },
      ),
    );
  } catch {
    return false;
  }
};

/** @param {string} repositoryRoot @param {string} baseRef @param {string} headRef */
const resolveMergeBase = (repositoryRoot, baseRef, headRef) => {
  try {
    return execFileSync('git', ['-C', repositoryRoot, 'merge-base', baseRef, headRef], {
      encoding: 'utf8',
    })
      .trim()
      .toLowerCase();
  } catch {
    return null;
  }
};

/** @param {string} repositoryRoot @param {ReviewSource} [source] */
const getSourceKey = (repositoryRoot, source = { type: 'working-tree' }) => {
  if (source.type === 'working-tree') {
    return getResolvedSourceKey(source);
  }

  if (source.type === 'commit') {
    const commit = resolveCommitRef(repositoryRoot, source.ref);
    return commit
      ? formatReviewSourceIdentity({ sha: commit, type: /** @type {const} */ ('commit') })
      : null;
  }

  if (source.type === 'branch') {
    const head = resolveCommitRef(repositoryRoot, 'HEAD');
    const target = resolveCommitRef(repositoryRoot, source.ref);
    const nextBase = target && head ? resolveMergeBase(repositoryRoot, target, head) : null;
    return nextBase && head
      ? formatReviewSourceIdentity({
          baseSha: nextBase,
          headSha: head,
          ref: source.ref,
          type: /** @type {const} */ ('branch-diff'),
        })
      : null;
  }

  if (source.type === 'branch-diff') {
    const base = resolveCommitRef(repositoryRoot, source.baseSha);
    const head = resolveCommitRef(repositoryRoot, source.headSha);
    return base && head
      ? formatReviewSourceIdentity({ ...source, baseSha: base, headSha: head })
      : null;
  }

  if (source.type === 'branch-working-tree') {
    if (
      typeof source.baseSha === 'string' &&
      typeof source.headSha === 'string' &&
      source.baseSha &&
      source.headSha
    ) {
      const base = resolveCommitRef(repositoryRoot, source.baseSha);
      const head = resolveCommitRef(repositoryRoot, source.headSha);
      return base && head
        ? formatReviewSourceIdentity({ ...source, baseSha: base, headSha: head })
        : null;
    }

    const head = resolveCommitRef(repositoryRoot, 'HEAD');
    const target = resolveCommitRef(repositoryRoot, source.ref);
    const nextBase = target && head ? resolveMergeBase(repositoryRoot, target, head) : null;
    return nextBase && head
      ? formatReviewSourceIdentity({
          baseSha: nextBase,
          headSha: head,
          ref: source.ref,
          type: /** @type {const} */ ('branch-working-tree'),
        })
      : null;
  }

  const decoded = decodeReviewSource(source);
  return decoded ? formatReviewSourceIdentity(decoded) : null;
};

/** @param {import('../core/types.ts').ResolvedReviewSource} source */
const getResolvedSourceKey = (source) => {
  if (source.type === 'range') {
    return source.resolved
      ? `range:${JSON.stringify([source.base, source.head, source.symmetric, source.resolved.oldRef, source.resolved.newRef])}`
      : null;
  }
  const resolved = decodeResolvedReviewSource(source);
  return resolved ? formatReviewSourceIdentity(resolved) : null;
};

/**
 * @param {string} repositoryPath
 * @param {Partial<CodiffLaunchOptions>} [launchOptions]
 * @returns {Promise<WindowIdentity | null>}
 */
const getWindowIdentity = async (repositoryPath, launchOptions = {}) => {
  if (launchOptions.planFile) {
    const planPath = getRealPath(launchOptions.planFile);
    const resultPath = launchOptions.planResultFile
      ? getRealPath(launchOptions.planResultFile)
      : 'standalone';
    return {
      key: `plan:${planPath}\0${resultPath}`,
      planDirectory: dirname(planPath),
      repositoryRoot: getRealPath(repositoryPath),
      sourceKey: `plan:${planPath}`,
    };
  }
  const repositoryRoot = resolveRepositoryRoot(repositoryPath);
  const source = launchOptions.source;
  if (source?.type === 'range') {
    const resolved = await resolveRangeRefs(repositoryRoot, source).catch(() => undefined);
    if (!resolved) return null;
    const range = { ...source, resolved };
    const identity = getWindowIdentityForRepositoryState({ root: repositoryRoot, source: range });
    return identity && { ...identity, range };
  }
  const implicitWalkthroughHead =
    launchOptions.walkthrough &&
    !launchOptions.walkthroughFile &&
    !launchOptions.source &&
    !hasWorkingTreeChanges(repositoryRoot)
      ? resolveCommitRef(repositoryRoot, 'HEAD')
      : null;
  const sourceKey = implicitWalkthroughHead
    ? `commit:${implicitWalkthroughHead}`
    : getSourceKey(repositoryRoot, source);
  return sourceKey
    ? {
        key: `${repositoryRoot}\0${sourceKey}`,
        repositoryRoot,
        sourceKey,
      }
    : null;
};


/**
 * @param {Pick<import('../core/types.ts').RepositoryState, 'root' | 'source'>} state
 * @returns {WindowIdentity | null}
 */
const getWindowIdentityForRepositoryState = (state) => {
  const repositoryRoot = getRealPath(state.root);
  const sourceKey = getResolvedSourceKey(state.source);
  return sourceKey
    ? {
        key: `${repositoryRoot}\0${sourceKey}`,
        repositoryRoot,
        sourceKey,
      }
    : null;
};

/**
 * Working-tree windows survive checkouts. Bind review material to the branch
 * it came from, or to the commit when HEAD is detached.
 * @param {WindowIdentity | null} identity
 * @param {string | null} [branch] Branch captured when the review was read.
 */
const getReviewHandoffKey = (identity, branch) => {
  if (!identity) return undefined;
  if (
    identity.sourceKey !== 'working-tree' &&
    !identity.sourceKey.startsWith('branch-working-tree:')
  ) {
    return identity.key;
  }
  if (branch === undefined) {
    try {
      branch = execFileSync(
        'git',
        ['-C', identity.repositoryRoot, 'symbolic-ref', '--short', 'HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
    } catch {
      branch = null;
    }
  }
  if (branch) return `${identity.key}\0branch:${branch}`;
  const head = resolveCommitRef(identity.repositoryRoot, 'HEAD');
  return head ? `${identity.key}\0detached:${head}` : undefined;
};

/**
 * Retarget one independent viewport after it resolves a new review source.
 * Existing viewports are intentionally left untouched, even when this creates
 * multiple viewports with the same working-tree identity.
 *
 * @param {number} webContentsId
 * @param {{root: string; source: import('../core/types.ts').ResolvedReviewSource}} state
 * @param {{identities: Map<number, WindowIdentity | null>, launchOptions: Map<number, CodiffLaunchOptions>, repositories: Map<number, string>}} stores
 */
const storeResolvedWindowState = (webContentsId, state, stores) => {
  stores.repositories.set(webContentsId, state.root);
  const launchOptions = stores.launchOptions.get(webContentsId);
  if (launchOptions) {
    stores.launchOptions.set(webContentsId, {
      ...launchOptions,
      source: state.source,
    });
  }
  const identity = getWindowIdentityForRepositoryState(state);
  if (identity) {
    stores.identities.set(webContentsId, identity);
  }
  return identity;
};

/**
 * @param {WindowIdentity | null} identity
 * @param {ReadonlyMap<number, WindowIdentity | null>} existingIdentities
 */
const findMatchingWindowIdentity = (identity, existingIdentities) => {
  if (!identity) {
    return null;
  }

  for (const [id, existingIdentity] of existingIdentities) {
    if (existingIdentity?.key === identity.key) {
      return id;
    }
  }

  return null;
};

module.exports = {
  findMatchingWindowIdentity,
  getReviewHandoffKey,
  getWindowIdentity,
  getWindowIdentityForRepositoryState,
  storeResolvedWindowState,
};
