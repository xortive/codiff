import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodiffConfig } from '../config/types.ts';
import { HISTORY_PAGE_SIZE } from '../lib/app-constants.ts';
import type {
  RepositoryLoadError,
  ReviewComment,
  ReviewIdentity,
  SourceSession,
} from '../lib/app-types.ts';
import {
  getDiffSectionLineCount,
  getFailedSectionLoadState,
  isPatchOnlyDiffSection,
  shouldLoadDiffSectionContents,
} from '../lib/diff.ts';
import { sortFiles } from '../lib/files.ts';
import {
  getChangedPaths,
  haveChangedFiles,
  writeReloadSelection,
} from '../lib/reload-selection.ts';
import { reconcileRepositoryRefresh } from '../lib/repository-refresh.ts';
import type { RepositoryReviewBootstrap } from '../lib/repository-review-bootstrap.ts';
import { resolveReviewCommandTarget } from '../lib/review-command-target.ts';
import { diffRangesMatch } from '../lib/review-comment-target.ts';
import {
  getInitialReviewCommentsFromState,
  getPendingPullRequestReviewComments,
  getReviewCommentsFromState,
  isDraftFromEarlierRevision,
  isProviderReviewCommentPosition,
  isReviewDraft,
  mergeReviewComments,
  reviewCommentRegionSectionPrefix,
  toProviderSubmittedReviewComment,
  toPullRequestExistingReviewComment,
} from '../lib/review-comments.ts';
import { orderReviewCommitStack, reviewCommitRange } from '../lib/review-commit-stack.ts';
import {
  createReviewContentRun,
  type ReviewContentRun,
  type ReviewContentTransport,
} from '../lib/review-content.ts';
import {
  suggestReviewComparison,
  versionOptionHeadSha,
  versionOptionLabelText,
} from '../lib/review-history.ts';
import { getFileReviewIdentity, updateReviewIdentityViewed } from '../lib/review-identity.ts';
import { classifyTargetComparisonReviewStructure } from '../lib/review-strategy.ts';
import {
  getHistorySource,
  getRefreshSource,
  getRepositoryLoadError,
  getSourceKey,
  getSourceLabel,
  getSourceRevisionKey,
  supportsLazyDiffContent,
  usesViewedFileState,
} from '../lib/source.ts';
import { readViewedForState, reviewProgressChange, writeViewed } from '../lib/viewed.ts';
import {
  buildSharedReviewSnapshot,
  ReviewSurface,
  type ProviderReviewOutcome,
  type ReviewMode,
  type ReviewSurfaceCapabilities,
  type ReviewSurfaceCommandBridge,
  type ReviewWalkthroughStatus,
} from '../ReviewSurface.tsx';
import type {
  ChangedFile,
  CodiffLaunchOptions,
  CodiffPreferences,
  CodiffUpdateStatus,
  DiffComparisonView,
  EvolutionUnitId,
  GitSha,
  GitIdentity,
  HistoryEntry,
  NarrativeWalkthrough,
  NarrativeWalkthroughResult,
  OpenReviewSourceKind,
  PullRequestExistingReviewComment,
  RepositoryState,
  ReviewCommitEvolution,
  ReviewCommitListEntry,
  ReviewSource,
  ReviewVersionEvolutionProgress,
  ReviewVersionId,
  ReviewVersionOption,
  TargetComparisonReviewStructure,
  VersionComparisonReviewStructure,
  DiffSection,
} from '../types.ts';
import { OpenReviewSourceDialog } from './components/OpenReviewSourceDialog.tsx';
import { OpenReviewSourceMenu } from './components/OpenReviewSourceMenu.tsx';
import {
  EarlierReviewDrafts,
  RepositoryChangeBanner,
  RepositoryLoadErrorPanel,
  RepositoryRefreshBanner,
  type RepositoryRefreshStatus,
  ReviewCommentsLoadBanner,
  ReviewSourceLoading,
  UpdatePill,
  WalkthroughOutdatedBanner,
} from './components/Panels.tsx';
import { ReviewRequestSidebar } from './components/ReviewRequestSidebar.tsx';
import { WalkthroughProgress } from './components/walkthrough/WalkthroughProgress.tsx';
import type { WalkthroughFileError } from './components/WalkthroughFileError.tsx';
import { useAppCommands } from './hooks/useAppCommands.ts';
import { useAppReviewComments } from './hooks/useAppReviewComments.ts';
import { useAppWalkthrough } from './hooks/useAppWalkthrough.ts';
import { createCodeEditingStore, useUnsavedCodeEditsGuard } from './hooks/useCodeEditing.ts';
import { useDocumentAppearance } from './hooks/useDocumentAppearance.ts';
import { usePullRequestViewedSync } from './hooks/usePullRequestViewedSync.ts';
import { useReviewProjects } from './hooks/useReviewProjects.ts';
import { useReviewFileState } from './hooks/useReviewState.ts';

const portableSurfaceCommandIds = new Set([
  'diff-search',
  'file-filter',
  'sidebar-history',
  'sidebar-tree',
  'sidebar-walkthrough',
  'toggle-sidebar',
  'toggle-word-wrap',
]);
const defaultReviewCommentsPrefix = '# Address these Review Comments';

const createDiffContentRequestOwner = () => {
  const requestIds = new Set<string>();
  let revisionRequest = 0;

  const readRevisionContent: ReviewContentTransport = (request) => {
    revisionRequest += 1;
    const requestId = `revision-content:${revisionRequest}`;
    requestIds.add(requestId);
    return window.codiff
      .readRevisionContent({ ...request, requestId })
      .finally(() => requestIds.delete(requestId));
  };

  return {
    add: (requestId: string) => requestIds.add(requestId),
    cancelAll: () => {
      for (const requestId of requestIds) {
        window.codiff.cancelDiffContentRequest(requestId);
      }
      requestIds.clear();
    },
    delete: (requestId: string) => requestIds.delete(requestId),
    readRevisionContent,
  };
};

type ReviewAuthoringMode = 'local-notes' | 'provider-comments' | 'read-only';

const getProviderMutationDestination = (
  source: RepositoryState['source'],
): 'github' | 'gitlab' | null =>
  source.type === 'pull-request' && (source.provider === 'github' || source.provider === 'gitlab')
    ? source.provider
    : null;

const getReviewAuthoringMode = (source: RepositoryState['source']): ReviewAuthoringMode =>
  getProviderMutationDestination(source)
    ? 'provider-comments'
    : source.type === 'pull-request'
      ? 'read-only'
      : 'local-notes';

const getPendingCommentsLabel = (mode: ReviewAuthoringMode) =>
  mode === 'provider-comments' ? 'Copy Pending Review Comments' : 'Copy Review Notes';

const getPendingCommentsPrefix = (mode: ReviewAuthoringMode, configuredPrefix: string) =>
  configuredPrefix === defaultReviewCommentsPrefix
    ? mode === 'provider-comments'
      ? '# Address these Pending Review Comments'
      : '# Address these Review Notes'
    : configuredPrefix;

const toPullRequestReviewEvent = (
  outcome: ProviderReviewOutcome,
): 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES' => {
  switch (outcome) {
    case 'approve':
      return 'APPROVE';
    case 'comment':
      return 'COMMENT';
    case 'request-changes':
      return 'REQUEST_CHANGES';
  }
};

export const toMergeRequestCommit = (entry: HistoryEntry): ReviewCommitListEntry => ({
  authoredAt: new Date(entry.committedAt).toISOString(),
  authorName: entry.author,
  ...(entry.diffStat ? { diffStat: entry.diffStat } : {}),
  parentShas: entry.parentShas,
  sha: entry.sha,
  shortSha: entry.sha.slice(0, 8),
  subject: entry.subject,
});

export const toMergeRequestCommits = (
  entries: ReadonlyArray<HistoryEntry>,
): ReadonlyArray<ReviewCommitListEntry> =>
  orderReviewCommitStack(entries.filter((entry) => entry.scope !== 'base')).map(
    toMergeRequestCommit,
  );

const getTargetBaseSha = (state: RepositoryState): GitSha | null => {
  for (const file of state.files) {
    for (const section of file.sections) {
      const base = section.range?.base;
      if (base && 'sha' in base) {
        return base.sha;
      }
    }
  }
  return null;
};

const projectReleasedWalkthroughSource = (
  source: RepositoryState['source'],
): NarrativeWalkthrough['source'] => {
  if (source.type !== 'pull-request') {
    return source;
  }
  return {
    ...(source.author !== undefined ? { author: source.author } : {}),
    ...(source.canEditDescription !== undefined
      ? { canEditDescription: source.canEditDescription }
      : {}),
    ...(source.canEditReviewers !== undefined ? { canEditReviewers: source.canEditReviewers } : {}),
    ...(source.canEditTitle !== undefined ? { canEditTitle: source.canEditTitle } : {}),
    ...(source.description !== undefined ? { description: source.description } : {}),
    ...(source.headSha !== undefined ? { headSha: source.headSha } : {}),
    ...(source.host !== undefined ? { host: source.host } : {}),
    ...(source.mergeState !== undefined ? { mergeState: source.mergeState } : {}),
    ...(source.number !== undefined ? { number: source.number } : {}),
    ...(source.owner !== undefined ? { owner: source.owner } : {}),
    ...(source.projectPath !== undefined ? { projectPath: source.projectPath } : {}),
    ...(source.provider !== undefined ? { provider: source.provider } : {}),
    ...(source.repo !== undefined ? { repo: source.repo } : {}),
    ...(source.reviewers !== undefined ? { reviewers: source.reviewers } : {}),
    ...(source.reviewStatus !== undefined ? { reviewStatus: source.reviewStatus } : {}),
    ...(source.title !== undefined ? { title: source.title } : {}),
    type: 'pull-request',
    url: source.url,
  };
};

const createPlaceholderWalkthrough = (
  state: RepositoryState,
  title: string,
  agent: NarrativeWalkthrough['agent'],
): NarrativeWalkthrough => ({
  agent,
  chapters: [],
  focus: 'Generate a walkthrough to review this change in narrative order.',
  generatedAt: new Date(state.generatedAt).toISOString(),
  kind: 'narrative',
  repo: { branch: state.branch, root: state.root },
  source: projectReleasedWalkthroughSource(state.source),
  support: [],
  title,
  version: 4,
});

const hydrateSectionFromContents = (
  file: ChangedFile,
  section: DiffSection,
  contents: Awaited<ReturnType<ReviewContentRun['resolveSectionContents']>>,
): DiffSection => {
  const { summary: _summary, ...rest } = section;
  const loadedSection: DiffSection = {
    ...rest,
    binary: false,
    loadState: 'ready',
    newFile: contents.newFile,
    oldFile: contents.oldFile ?? undefined,
  };
  const lineCount = getDiffSectionLineCount(file, loadedSection);
  return lineCount.countable
    ? {
        ...loadedSection,
        lineCount: { additions: lineCount.additions, deletions: lineCount.deletions },
      }
    : loadedSection;
};

type ReviewContentHydrationRequest = { file: ChangedFile; section: DiffSection };

const hydrateReviewContentRequests = async (
  run: ReviewContentRun,
  requests: ReadonlyArray<ReviewContentHydrationRequest>,
): Promise<
  ReadonlyArray<{
    contents?: Awaited<ReturnType<ReviewContentRun['resolveSectionContents']>>;
    request: ReviewContentHydrationRequest;
  }>
> => {
  if (requests.length === 0) {
    return [];
  }
  try {
    const contents = await run.resolveSectionContentsBatch(requests);
    return requests.map((request, index) => ({ contents: contents[index]!, request }));
  } catch {
    if (requests.length === 1) {
      return [{ request: requests[0]! }];
    }
    const midpoint = Math.ceil(requests.length / 2);
    const [left, right] = await Promise.all([
      hydrateReviewContentRequests(run, requests.slice(0, midpoint)),
      hydrateReviewContentRequests(run, requests.slice(midpoint)),
    ]);
    return [...left, ...right];
  }
};

const getReviewContentRunKey = (state: RepositoryState) =>
  `${state.root}:${getSourceRevisionKey(state.source)}:${state.files
    .map((file) => `${file.path}:${file.fingerprint}`)
    .join('|')}`;
const getPreferencesFromConfig = ({ settings }: CodiffConfig): CodiffPreferences => ({
  ...settings,
});

const getCollapsedViewedPaths = (
  files: ReadonlyArray<ChangedFile>,
  viewedFiles: Readonly<Record<string, string>>,
) =>
  new Set(
    files.filter((file) => viewedFiles[file.path] === file.fingerprint).map((file) => file.path),
  );

const mergeStateReviewComments = (
  state: RepositoryState,
  currentComments: ReadonlyArray<ReviewComment>,
) => mergeReviewComments(getReviewCommentsFromState(state), currentComments.filter(isReviewDraft));

const getReviewCommentRegionKey = (comment: PullRequestExistingReviewComment) => {
  const position = comment.position;
  if (!position || !isProviderReviewCommentPosition(position)) {
    return null;
  }
  return `${encodeURIComponent(comment.filePath)}:${position.range.base.sha}:${position.range.head.sha}`;
};

const createReviewCommentRegionFile = (
  state: RepositoryState,
  comment: PullRequestExistingReviewComment,
): ChangedFile | null => {
  const key = getReviewCommentRegionKey(comment);
  const position = comment.position;
  if (
    !key ||
    !position ||
    (comment.anchor !== 'file' && (comment.lineNumber == null || comment.side == null))
  ) {
    return null;
  }
  const currentFile = state.files.find((file) => file.path === comment.filePath);
  if (currentFile?.sections.some((section) => diffRangesMatch(section.range, position.range))) {
    return null;
  }

  const id = `${reviewCommentRegionSectionPrefix}${key}`;
  return {
    fingerprint: id,
    ...(currentFile?.oldPath ? { oldPath: currentFile.oldPath } : {}),
    path: comment.filePath,
    sections: [
      {
        binary: false,
        id,
        kind: 'pull-request',
        loadState: 'deferred',
        patch: '',
        range: position.range,
        summary: {
          canLoad: true,
          reason: 'Loading the exact code region for this review thread.',
        },
      },
    ],
    status: currentFile?.status ?? 'modified',
  };
};

const mergeReviewCommentRegionFiles = (
  files: ReadonlyArray<ChangedFile>,
  regions: ReadonlyArray<ChangedFile>,
) => {
  const remaining = new Map(regions.map((file) => [file.path, file]));
  const merged = files.map((file) => {
    const region = remaining.get(file.path);
    if (!region) {
      return file;
    }
    remaining.delete(file.path);
    return { ...file, sections: [...file.sections, ...region.sections] };
  });
  return [...merged, ...remaining.values()];
};

export type RepositoryReviewHostProps = {
  bootstrap: RepositoryReviewBootstrap;
  config: CodiffConfig;
  disableCodeViewWorkerPool?: boolean;
  gitIdentity: GitIdentity | null;
  gitIdentityReady: boolean;
  initialHistory?: ReadonlyArray<HistoryEntry>;
  initialHistoryLoading?: boolean;
  initialWalkthroughFileError?: WalkthroughFileError | null;
  initialWalkthroughLoading?: boolean;
  initialWalkthroughResult?: NarrativeWalkthroughResult;
  launchOptions: CodiffLaunchOptions;
  onReady?: () => void;
  walkthroughSharingEnabled?: boolean;
};

export function RepositoryReviewHost({
  bootstrap,
  config,
  disableCodeViewWorkerPool = false,
  gitIdentity,
  gitIdentityReady,
  initialHistory = [],
  initialHistoryLoading = false,
  initialWalkthroughFileError,
  initialWalkthroughLoading = false,
  initialWalkthroughResult,
  launchOptions,
  onReady,
  walkthroughSharingEnabled = false,
}: RepositoryReviewHostProps) {
  const {
    historySource: initialHistorySource,
    initialScrollTarget,
    mainMode: initialMainMode,
    reloadDeltaPaths: initialReloadDeltaPaths,
    selectedPath: initialSelectedPath,
    sidebarMode: startupMode,
    state: initialState,
  } = bootstrap;
  const [loadError, setLoadError] = useState<RepositoryLoadError | null>(null);
  const [historyEntries, setHistoryEntries] = useState<ReadonlyArray<HistoryEntry>>(initialHistory);
  const [historyHasMore, setHistoryHasMore] = useState(initialHistory.length >= HISTORY_PAGE_SIZE);
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const [historyLoading, setHistoryLoading] = useState(initialHistoryLoading);
  const [reviewVersions, setReviewVersions] = useState<ReadonlyArray<ReviewVersionOption>>([]);
  const [reviewVersionsLoading, setReviewVersionsLoading] = useState(
    initialState.source.type === 'pull-request',
  );
  const [reviewVersionWarning, setReviewVersionWarning] = useState<string | null>(null);
  const [versionCompare, setVersionCompare] = useState<DiffComparisonView | null>(null);
  const [versionCompareLoading, setVersionCompareLoading] = useState(false);
  const [versionCompareError, setVersionCompareError] = useState<string | null>(null);
  const [versionCompareFromVersionId, setVersionCompareFromVersionId] =
    useState<ReviewVersionId | null>(null);
  const [versionCompareToVersionId, setVersionCompareToVersionId] =
    useState<ReviewVersionId | null>(null);
  const [versionCommitEvolution, setVersionCommitEvolution] =
    useState<ReviewCommitEvolution | null>(null);
  const [versionCommitEvolutionError, setVersionCommitEvolutionError] = useState<string | null>(
    null,
  );
  const [versionCommitEvolutionLoading, setVersionCommitEvolutionLoading] = useState(false);
  const [versionCommitEvolutionProgress, setVersionCommitEvolutionProgress] =
    useState<ReviewVersionEvolutionProgress | null>(null);
  const [versionWalkthroughStructure, setVersionWalkthroughStructure] =
    useState<VersionComparisonReviewStructure>();
  const [initialHistoryComplete, setInitialHistoryComplete] = useState(!initialHistoryLoading);
  const [historySource, setHistorySource] = useState<ReviewSource | null>(() =>
    initialHistorySource === undefined
      ? (getHistorySource(initialState.source) ?? null)
      : initialHistorySource,
  );
  const [localChangesDetected, setLocalChangesDetected] = useState(false);
  const [repositoryRefreshStatus, setRepositoryRefreshStatus] =
    useState<RepositoryRefreshStatus | null>(null);
  const [walkthroughStale, setWalkthroughStale] = useState(false);
  const [openReviewSourceKind, setOpenReviewSourceKind] = useState<OpenReviewSourceKind | null>(
    null,
  );
  const preferences = useMemo(() => getPreferencesFromConfig(config), [config]);
  const [reloadDeltaPaths, setReloadDeltaPaths] = useState<ReadonlySet<string>>(
    () => initialReloadDeltaPaths,
  );
  const [surfaceInitialScrollTarget, setSurfaceInitialScrollTarget] = useState(initialScrollTarget);
  const [isWindowFullscreen, setIsWindowFullscreen] = useState(false);
  const [pendingSource, setPendingSource] = useState<ReviewSource | null>(null);
  const [browserReviewError, setBrowserReviewError] = useState<{
    message: string;
    source: ReviewSource;
  } | null>(null);
  const [codeEditingStore] = useState(createCodeEditingStore);
  useUnsavedCodeEditsGuard(codeEditingStore);
  const [loadingSectionIds, setLoadingSectionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hydratedReviewContentRunKey, setHydratedReviewContentRunKey] = useState<string | null>(
    null,
  );
  const [, setSidebarCollapsed] = useState<boolean>(false);
  const [state, setState] = useState<RepositoryState | null>(() => ({
    ...initialState,
    files: sortFiles(initialState.files),
  }));
  const [reviewCommentRegions, setReviewCommentRegions] = useState<{
    files: ReadonlyArray<ChangedFile>;
    sourceKey: string;
  } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<CodiffUpdateStatus | null>(null);
  const reviewProjects = useReviewProjects(state?.root);
  const historyRequestRef = useRef(0);
  const versionCompareRequestRef = useRef(0);
  const versionEvolutionRequestIdRef = useRef<string | null>(null);
  const historySourceRef = useRef<ReviewSource | null>(null);
  const [diffContentRequests] = useState(createDiffContentRequestOwner);
  const loadingSectionKeysRef = useRef<Set<string>>(new Set());
  const reviewCommentsRequestRef = useRef(0);
  const repositoryRefreshRequestRef = useRef(0);
  const reviewCommentsInFlightRef = useRef<{
    generation: number;
    request: number;
    requestId: string;
    sourceKey: string;
  } | null>(null);
  const surfaceCommandBridgeRef = useRef<ReviewSurfaceCommandBridge | null>(null);
  const sourceSessionsRef = useRef<Map<string, SourceSession>>(new Map());
  const stateRef = useRef<RepositoryState | null>(state);
  const firstUsableMilestoneReportedRef = useRef(false);
  const deferredMilestoneReportedRef = useRef(false);
  const walkthroughFileFallbackAppliedRef = useRef(false);
  const initialViewed = readViewedForState(initialState);
  const initialCollapsed = getCollapsedViewedPaths(initialState.files, initialViewed);
  const collapsedRef = useRef<Set<string>>(initialCollapsed);
  const expandedReviewKeysRef = useRef<Set<string>>(new Set());
  const preferencesRef = useRef<CodiffPreferences>(preferences);
  const previousShowWhitespaceRef = useRef(config.settings.showWhitespace);
  const selectedPathRef = useRef<string | null>(null);
  const sourceRequestRef = useRef(0);
  const stateGenerationRef = useRef(0);
  const markdownRefreshQueueRef = useRef<Promise<void>>(Promise.resolve());
  const viewedRef = useRef<Record<string, string>>(initialViewed);
  const persistViewed = useCallback((nextViewed: Record<string, string>) => {
    const currentState = stateRef.current;
    if (currentState && usesViewedFileState(currentState.source)) {
      writeViewed(currentState.root, nextViewed);
    }
  }, []);
  const {
    bumpItemVersion,
    collapsed,
    expandedReviewKeys,
    itemVersionByKey,
    selectedPath,
    setCollapsed,
    setExpandedReviewKeys,
    setItemVersionByKey,
    setSelectedPath,
    setViewed,
    toggleViewed: toggleReviewViewed,
    viewed,
  } = useReviewFileState({
    initialCollapsed,
    initialSelectedPath,
    initialViewed,
    onViewedChange: persistViewed,
  });
  const { getRepositoryState, syncViewed } = usePullRequestViewedSync({
    setViewed,
    stateRef,
    viewedRef,
  });
  const toggleViewed = useCallback(
    (file: ChangedFile, isViewed: boolean, reviewIdentity?: ReviewIdentity) => {
      if (!stateRef.current) {
        return;
      }
      const previous = viewedRef.current;
      const next = updateReviewIdentityViewed(
        previous,
        reviewIdentity ?? getFileReviewIdentity(file),
        isViewed,
      );
      viewedRef.current = next;
      if (stateRef.current.source.type !== 'pull-request' && file.reviewFingerprint) {
        const change = reviewProgressChange(
          stateRef.current.root,
          file,
          next,
          reviewIdentity?.coverage?.hunkIds,
        );
        if (change) {
          void window.codiff.saveReviewProgress?.(change).catch(() => {});
        }
      }
      syncViewed(file, previous, next);
      if (reviewIdentity) {
        toggleReviewViewed(file, isViewed, reviewIdentity);
      } else {
        toggleReviewViewed(file, isViewed);
      }
    },
    [syncViewed, toggleReviewViewed],
  );

  const {
    askCodex,
    createComment,
    deleteComment,
    localReviewNotes,
    providerDrafts,
    providerInlineComments,
    resetCommentFocus,
    reviewComments,
    reviewCommentsRef,
    setLocalReviewNotes,
    setProviderDrafts,
    setReviewComments,
    updateActiveReviewCommentDraft,
    updateComment,
  } = useAppReviewComments({
    agentId: config.settings.agentBackend,
    draftKind: state?.source.type === 'pull-request' ? 'provider-draft' : 'local-note',
    initialReviewComments: getInitialReviewCommentsFromState(initialState),
    onCommentFileChange: bumpItemVersion,
    stateRef,
  });

  const hydrateReviewComments = useCallback(
    (requestedState: RepositoryState | null = stateRef.current) => {
      if (
        requestedState?.source.type !== 'pull-request' ||
        requestedState.reviewCommentsLoadState === 'loaded'
      ) {
        return;
      }

      const sourceKey = `${requestedState.root}:${getSourceRevisionKey(requestedState.source)}`;
      const generation = stateGenerationRef.current;
      const inFlight = reviewCommentsInFlightRef.current;
      if (inFlight?.sourceKey === sourceKey && inFlight.generation === generation) {
        return;
      }

      if (inFlight) {
        window.codiff.cancelDiffContentRequest(inFlight.requestId);
        diffContentRequests.delete(inFlight.requestId);
      }
      const request = reviewCommentsRequestRef.current + 1;
      const requestId = `review-comments:${request}`;
      reviewCommentsRequestRef.current = request;
      diffContentRequests.add(requestId);
      reviewCommentsInFlightRef.current = { generation, request, requestId, sourceKey };
      const isCurrentState = () => {
        const current = stateRef.current;
        return (
          reviewCommentsRequestRef.current === request &&
          stateGenerationRef.current === generation &&
          current != null &&
          `${current.root}:${getSourceRevisionKey(current.source)}` === sourceKey
        );
      };

      if (requestedState.reviewCommentsLoadState === 'failed') {
        const retryingState = {
          ...requestedState,
          reviewCommentsError: undefined,
          reviewCommentsLoadState: 'not-loaded' as const,
        };
        stateRef.current = retryingState;
        setState(retryingState);
      }

      void window.codiff
        .getReviewComments(requestedState.source, requestId)
        .then(({ generalComments, reviewComments: loadedComments }) => {
          if (!isCurrentState()) {
            return;
          }
          const current = stateRef.current;
          if (!current) {
            return;
          }
          const hydratedState = {
            ...current,
            generalComments,
            reviewComments: loadedComments,
            reviewCommentsError: undefined,
            reviewCommentsLoadState: 'loaded' as const,
          };
          stateRef.current = hydratedState;
          setState(hydratedState);
          setReviewComments((comments) => mergeStateReviewComments(hydratedState, comments));
        })
        .catch((error: unknown) => {
          if (!isCurrentState()) {
            return;
          }
          const current = stateRef.current;
          if (!current) {
            return;
          }
          const failedState = {
            ...current,
            reviewCommentsError: error instanceof Error ? error.message : String(error),
            reviewCommentsLoadState: 'failed' as const,
          };
          stateRef.current = failedState;
          setState(failedState);
        })
        .finally(() => {
          diffContentRequests.delete(requestId);
          if (reviewCommentsInFlightRef.current?.request === request) {
            reviewCommentsInFlightRef.current = null;
          }
        });
    },
    [diffContentRequests, setReviewComments],
  );
  const {
    activeReviewCommandTargetRef,
    cancelWalkthroughRequest,
    changeSidebarMode,
    closeCommitView,
    commitWalkthrough,
    enabledShareWalkthrough,
    loadNarrativeWalkthrough,
    mainModeRef,
    narrativeNavigation,
    narrativeWalkthrough,
    narrativeWalkthroughRef,
    openCommitView,
    pendingAssessmentThreadIds,
    persistedNarrativeWalkthrough,
    persistedNarrativeWalkthroughRef,
    plainCommitModel,
    refreshWalkthroughForState,
    setMainMode,
    setNarrativeWalkthrough,
    setShareWalkthroughEnabled,
    setSidebarMode,
    setWalkthroughError,
    setWalkthroughFileError,
    setWalkthroughLoading,
    setWalkthroughUnread,
    showPlainCommitView,
    sidebarMode,
    sidebarModeRef,
    subscribeToCommitOutput,
    updateActiveWalkthroughReviewTarget,
    updateWalkthroughCommitMessage,
    walkthroughError,
    walkthroughErrorRef,
    walkthroughFileError,
    walkthroughLoading,
    walkthroughProgress,
    walkthroughUnread,
  } = useAppWalkthrough({
    initialMainMode,
    initialSidebarMode: startupMode,
    initialWalkthroughFileError,
    initialWalkthroughLoading,
    initialWalkthroughResult,
    preferencesRef,
    preventAutomaticGeneration: Boolean(launchOptions.walkthroughFile),
    state,
    stateGenerationRef,
    stateRef,
  });

  useEffect(() => {
    if (
      walkthroughFileFallbackAppliedRef.current ||
      !initialWalkthroughFileError ||
      initialWalkthroughResult?.status !== 'unavailable' ||
      !state ||
      getSourceRevisionKey(state.source) !== getSourceRevisionKey(bootstrap.source)
    ) {
      return;
    }
    walkthroughFileFallbackAppliedRef.current = true;
    changeSidebarMode('history');
    setWalkthroughError(null);
    setWalkthroughLoading(false);
  }, [
    bootstrap.source,
    changeSidebarMode,
    initialWalkthroughFileError,
    initialWalkthroughResult,
    state,
    setWalkthroughError,
    setWalkthroughLoading,
  ]);

  useEffect(() => {
    if (
      !state ||
      state.source.type !== 'pull-request' ||
      state.reviewCommentsLoadState !== 'not-loaded'
    ) {
      return;
    }
    hydrateReviewComments(state);
  }, [hydrateReviewComments, state]);

  useEffect(() => {
    const reviewCommentsComplete =
      !state ||
      state.source.type !== 'pull-request' ||
      state.reviewCommentsLoadState !== 'not-loaded';
    if (
      !firstUsableMilestoneReportedRef.current ||
      !initialHistoryComplete ||
      !gitIdentityReady ||
      !reviewCommentsComplete ||
      walkthroughLoading ||
      deferredMilestoneReportedRef.current
    ) {
      return;
    }
    deferredMilestoneReportedRef.current = true;
    window.codiff.reportInitialLoadMilestone?.('deferred-review-data-complete');
  }, [gitIdentityReady, initialHistoryComplete, state, walkthroughLoading]);
  const [commentsMode, setCommentsMode] = useState(false);
  const activeSurfaceMode: ReviewMode = commentsMode ? 'comments' : sidebarMode;
  const changeSurfaceMode = useCallback(
    (mode: ReviewMode) => {
      if (mode === 'comments') {
        setMainMode('review');
        setCommentsMode(true);
        return;
      }
      setCommentsMode(false);
      if (mode === 'walkthrough' && walkthroughStale) {
        setMainMode('review');
        setSidebarMode('walkthrough');
        setWalkthroughUnread(false);
        return;
      }
      changeSidebarMode(mode);
    },
    [changeSidebarMode, setMainMode, setSidebarMode, setWalkthroughUnread, walkthroughStale],
  );

  const cancelDiffContentRequests = useCallback(
    () => diffContentRequests.cancelAll(),
    [diffContentRequests],
  );
  useEffect(() => cancelDiffContentRequests, [cancelDiffContentRequests]);

  const reviewContentRunKey = state ? getReviewContentRunKey(state) : null;
  const reviewContentSource = state?.source ?? null;
  const reviewContentRun = useMemo(
    () =>
      reviewContentRunKey && reviewContentSource
        ? createReviewContentRun({
            generation: reviewContentRunKey,
            source: reviewContentSource,
            transport: diffContentRequests.readRevisionContent,
          })
        : null,
    [diffContentRequests, reviewContentRunKey, reviewContentSource],
  );
  useEffect(
    () => () => {
      const error = new Error('The review content run was replaced.');
      error.name = 'AbortError';
      reviewContentRun?.abort(error);
    },
    [reviewContentRun],
  );

  const startupReviewContentRequests = useMemo(
    () =>
      state?.source.type === 'pull-request'
        ? state.files.flatMap((file) =>
            file.sections
              .filter(
                (section) =>
                  !section.binary &&
                  section.range != null &&
                  section.summary?.canLoad !== false &&
                  (shouldLoadDiffSectionContents(section) || isPatchOnlyDiffSection(section)),
              )
              .map((section) => ({ file, section })),
          )
        : [],
    [state],
  );
  const reviewContentReady =
    startupReviewContentRequests.length === 0 ||
    hydratedReviewContentRunKey === reviewContentRunKey;

  useEffect(() => {
    if (
      !state ||
      !reviewContentRun ||
      !reviewContentRunKey ||
      startupReviewContentRequests.length === 0
    ) {
      return;
    }

    let canceled = false;
    const requestedRunKey = reviewContentRunKey;
    void hydrateReviewContentRequests(reviewContentRun, startupReviewContentRequests).then(
      (results) => {
        if (canceled || getReviewContentRunKey(stateRef.current ?? state) !== requestedRunKey) {
          return;
        }

        const resultsBySectionId = new Map(
          results.map((result) => [
            `${result.request.file.path}\0${result.request.section.id}`,
            result,
          ]),
        );
        const current = stateRef.current ?? state;
        const hydratedState: RepositoryState = {
          ...current,
          files: current.files.map((file) => ({
            ...file,
            sections: file.sections.map((section) => {
              const result = resultsBySectionId.get(`${file.path}\0${section.id}`);
              if (!result) {
                return section;
              }
              return result.contents
                ? hydrateSectionFromContents(file, section, result.contents)
                : getFailedSectionLoadState(section);
            }),
          })),
        };
        stateRef.current = hydratedState;
        setState(hydratedState);
        setHydratedReviewContentRunKey(requestedRunKey);
      },
    );

    return () => {
      canceled = true;
    };
  }, [reviewContentRun, reviewContentRunKey, startupReviewContentRequests, state]);

  useEffect(() => {
    if (!state || !reviewContentReady || firstUsableMilestoneReportedRef.current) {
      return;
    }
    firstUsableMilestoneReportedRef.current = true;
    window.codiff.reportInitialLoadMilestone?.('first-usable-review-rendered');
  }, [reviewContentReady, state]);

  const loadDiffSection = useCallback(
    (file: ChangedFile, section: DiffSection, repositoryState = stateRef.current) => {
      const currentState = repositoryState;
      if (
        !currentState ||
        !supportsLazyDiffContent(currentState.source) ||
        (!shouldLoadDiffSectionContents(section) && !isPatchOnlyDiffSection(section)) ||
        !reviewContentRun
      ) {
        return;
      }

      const sourceKey = getSourceRevisionKey(currentState.source);
      const stateGeneration = stateGenerationRef.current;
      const reviewKey = getFileReviewIdentity(file).key;
      const key = `${currentState.root}:${sourceKey}:${section.id}`;
      if (loadingSectionKeysRef.current.has(key)) {
        return;
      }

      loadingSectionKeysRef.current.add(key);
      setLoadingSectionIds((current) => new Set(current).add(section.id));

      return reviewContentRun
        .resolveSectionContents(file, section)
        .then((contents) => {
          const loadedSection = hydrateSectionFromContents(file, section, contents);
          if (
            stateGenerationRef.current !== stateGeneration ||
            stateRef.current?.root !== currentState.root ||
            getSourceRevisionKey(stateRef.current.source) !== sourceKey
          ) {
            return;
          }
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== currentState.root ||
              getSourceRevisionKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: current.files.map((candidate) =>
                candidate.path === file.path
                  ? {
                      ...candidate,
                      sections: candidate.sections.map((candidateSection) =>
                        candidateSection.id === section.id ? loadedSection : candidateSection,
                      ),
                    }
                  : candidate,
              ),
            };
          });
          bumpItemVersion(reviewKey);
        })
        .catch(() => {
          if (
            stateGenerationRef.current !== stateGeneration ||
            stateRef.current?.root !== currentState.root ||
            getSourceRevisionKey(stateRef.current.source) !== sourceKey
          ) {
            return;
          }
          setState((current) => {
            if (
              stateGenerationRef.current !== stateGeneration ||
              !current ||
              current.root !== currentState.root ||
              getSourceRevisionKey(current.source) !== sourceKey
            ) {
              return current;
            }

            return {
              ...current,
              files: current.files.map((candidate) =>
                candidate.path === file.path
                  ? {
                      ...candidate,
                      sections: candidate.sections.map((candidateSection) =>
                        candidateSection.id === section.id
                          ? getFailedSectionLoadState(candidateSection)
                          : candidateSection,
                      ),
                    }
                  : candidate,
              ),
            };
          });
          bumpItemVersion(reviewKey);
        })
        .finally(() => {
          loadingSectionKeysRef.current.delete(key);
          setLoadingSectionIds((current) => {
            const next = new Set(current);
            next.delete(section.id);
            return next;
          });
        });
    },
    [bumpItemVersion, reviewContentRun],
  );

  const resolveSectionContents = useCallback(
    (file: ChangedFile, section: DiffSection) => {
      if (!reviewContentRun) {
        return Promise.reject(new Error(`Cannot load diff contents for '${file.path}'.`));
      }
      return reviewContentRun.resolveSectionContents(file, section);
    },
    [reviewContentRun],
  );

  const loadReviewCommentRegion = useCallback(
    async (comment: PullRequestExistingReviewComment) => {
      const current = stateRef.current;
      if (!current || !reviewContentRun) {
        return;
      }
      const file = createReviewCommentRegionFile(current, comment);
      if (!file) {
        return;
      }
      const section = file.sections[0]!;
      const loadedFile = {
        ...file,
        sections: [
          hydrateSectionFromContents(
            file,
            section,
            await reviewContentRun.resolveSectionContents(file, section),
          ),
        ],
      };
      const sourceKey = `${current.root}:${getSourceRevisionKey(current.source)}`;
      const latest = stateRef.current;
      if (!latest || `${latest.root}:${getSourceRevisionKey(latest.source)}` !== sourceKey) {
        return;
      }
      setReviewCommentRegions((regions) => ({
        files:
          regions?.sourceKey === sourceKey
            ? mergeReviewCommentRegionFiles(regions.files, [loadedFile])
            : [loadedFile],
        sourceKey,
      }));
    },
    [reviewContentRun],
  );

  const resolveImage = useCallback(
    (file: ChangedFile, section: DiffSection) =>
      reviewContentRun?.resolveImage(file, section) ??
      Promise.resolve({
        reason: `Cannot load image contents for '${file.path}'.`,
        status: 'unavailable' as const,
      }),
    [reviewContentRun],
  );

  const refreshMarkdownFile = useCallback(
    (file: ChangedFile, _section: DiffSection) => {
      const refresh = async () => {
        const currentState = stateRef.current;
        if (
          !currentState ||
          (currentState.source.type !== 'working-tree' &&
            currentState.source.type !== 'branch-working-tree')
        ) {
          return true;
        }
        const sourceRequest = sourceRequestRef.current;
        const stateGeneration = stateGenerationRef.current;
        const sourceKey = getSourceRevisionKey(currentState.source);

        try {
          const nextState = await window.codiff.getRepositoryState(
            getRefreshSource(currentState.source),
          );
          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files),
          };
          if (
            sourceRequestRef.current !== sourceRequest ||
            stateGenerationRef.current !== stateGeneration ||
            stateRef.current?.root !== currentState.root ||
            getSourceRevisionKey(stateRef.current.source) !== sourceKey
          ) {
            return false;
          }

          const changedPaths = getChangedPaths(currentState.files, orderedState.files);
          const walkthroughNeedsRefresh = haveChangedFiles(currentState.files, orderedState.files);
          stateGenerationRef.current += 1;
          stateRef.current = orderedState;
          setState(orderedState);
          setLocalChangesDetected(false);
          setReviewComments((comments) => mergeStateReviewComments(orderedState, comments));
          if (walkthroughNeedsRefresh) {
            refreshWalkthroughForState(orderedState);
          }
          setCollapsed((current) => {
            const next = new Set(current);
            for (const path of changedPaths) {
              next.delete(path);
            }
            return next;
          });
          setSelectedPath((current) =>
            current && orderedState.files.some((candidate) => candidate.path === current)
              ? current
              : (orderedState.files[0]?.path ?? null),
          );
          if (changedPaths.size === 0) {
            bumpItemVersion(file.path);
          } else {
            for (const path of changedPaths) {
              bumpItemVersion(path);
            }
          }
          return true;
        } catch {
          setLocalChangesDetected(true);
          return false;
        }
      };

      const result = markdownRefreshQueueRef.current.then(refresh, refresh);
      markdownRefreshQueueRef.current = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    [bumpItemVersion, refreshWalkthroughForState, setCollapsed, setReviewComments, setSelectedPath],
  );

  const saveCurrentSourceSession = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState) {
      return;
    }

    sourceSessionsRef.current.set(getSourceRevisionKey(currentState.source), {
      collapsed: new Set(collapsedRef.current),
      expandedReviewKeys: new Set(expandedReviewKeysRef.current),
      narrativeWalkthrough: persistedNarrativeWalkthroughRef.current,
      reviewComments: reviewCommentsRef.current,
      selectedPath: selectedPathRef.current,
      viewed: viewedRef.current,
      walkthroughError: walkthroughErrorRef.current,
      walkthroughFiles: currentState.files.map(({ fingerprint, path, status }) => ({
        fingerprint,
        path,
        status,
      })),
    });
  }, [persistedNarrativeWalkthroughRef, reviewCommentsRef, walkthroughErrorRef]);

  useEffect(
    () =>
      window.codiff.onRepositoryChanged(() => {
        setLocalChangesDetected(true);
      }),
    [],
  );

  useEffect(() => {
    void window.codiff.isWindowFullScreen().then(setIsWindowFullscreen, () => {});
    return window.codiff.onWindowFullScreenChanged(setIsWindowFullscreen);
  }, []);

  useEffect(() => {
    setShareWalkthroughEnabled(walkthroughSharingEnabled);
  }, [setShareWalkthroughEnabled, walkthroughSharingEnabled]);

  useEffect(() => {
    if (
      !state ||
      state.source.type === 'pull-request' ||
      !supportsLazyDiffContent(state.source) ||
      !selectedPath
    ) {
      return;
    }

    const selectedFile = state.files.find((file) => file.path === selectedPath);
    if (!selectedFile) {
      return;
    }

    const loadableSections = selectedFile.sections.filter(shouldLoadDiffSectionContents);

    if (!loadableSections.length) {
      return;
    }

    for (const section of loadableSections) {
      void loadDiffSection(selectedFile, section, state);
    }
  }, [loadDiffSection, selectedPath, state]);

  useEffect(() => {
    const previousShowWhitespace = previousShowWhitespaceRef.current;
    const nextPreferences = preferences;
    previousShowWhitespaceRef.current = nextPreferences.showWhitespace;

    if (previousShowWhitespace === nextPreferences.showWhitespace) {
      return;
    }

    const currentState = stateRef.current;
    if (!currentState) {
      return;
    }

    const request = sourceRequestRef.current + 1;
    sourceRequestRef.current = request;
    stateGenerationRef.current += 1;
    loadingSectionKeysRef.current.clear();
    setLoadingSectionIds(new Set());

    getRepositoryState(getRefreshSource(currentState.source))
      .then((nextState) => {
        if (sourceRequestRef.current !== request) {
          return;
        }

        const orderedState = {
          ...nextState,
          files: sortFiles(nextState.files),
        };
        const nextSelectedPath =
          selectedPathRef.current &&
          orderedState.files.some((file) => file.path === selectedPathRef.current)
            ? selectedPathRef.current
            : (orderedState.files[0]?.path ?? null);
        const nextViewed = readViewedForState(orderedState);
        const walkthroughNeedsRefresh = haveChangedFiles(currentState.files, orderedState.files);

        stateRef.current = orderedState;
        setState(orderedState);
        if (walkthroughNeedsRefresh) {
          refreshWalkthroughForState(orderedState);
        }
        setSelectedPath(nextSelectedPath);
        setReloadDeltaPaths(new Set());
        setItemVersionByKey({});
        setReviewComments((comments) => mergeStateReviewComments(orderedState, comments));
        setViewed(nextViewed);
        setCollapsed(getCollapsedViewedPaths(orderedState.files, nextViewed));
        setExpandedReviewKeys(new Set());
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (sourceRequestRef.current !== request) {
          return;
        }
        setLoadError(getRepositoryLoadError(error));
      });
  }, [
    getRepositoryState,
    preferences,
    refreshWalkthroughForState,
    setCollapsed,
    setExpandedReviewKeys,
    setItemVersionByKey,
    setReviewComments,
    setSelectedPath,
    setViewed,
  ]);

  useDocumentAppearance({
    cleanupCodeFontProperties: true,
    clearEmptyCodeFontFamily: true,
    codeFontFamily: preferences.codeFontFamily,
    codeFontSize: preferences.codeFontSize,
    theme: preferences.theme,
  });

  useEffect(() => {
    let canceled = false;
    window.codiff
      .getUpdateStatus()
      .then((status) => {
        if (!canceled) {
          setUpdateStatus(status);
        }
      })
      .catch(() => {});

    const unsubscribe = window.codiff.onUpdateStatusChanged(setUpdateStatus);
    return () => {
      canceled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    historySourceRef.current = historySource;
  }, [historySource]);

  useEffect(() => {
    if (!initialHistoryLoading) {
      return;
    }
    const request = historyRequestRef.current + 1;
    historyRequestRef.current = request;
    const requestedSource = historySource;
    const requestedSourceKey = requestedSource ? getSourceRevisionKey(requestedSource) : '';
    const stateGeneration = stateGenerationRef.current;
    queueMicrotask(() => {
      if (historyRequestRef.current !== request) {
        return;
      }
      setHistoryLoading(true);
      void window.codiff
        .getRepositoryHistory(HISTORY_PAGE_SIZE, requestedSource ?? undefined)
        .then((nextHistory) => {
          const currentSource = historySourceRef.current;
          const currentSourceKey = currentSource ? getSourceRevisionKey(currentSource) : '';
          if (
            historyRequestRef.current !== request ||
            stateGenerationRef.current !== stateGeneration ||
            currentSourceKey !== requestedSourceKey
          ) {
            return;
          }
          setHistoryEntries(nextHistory.entries);
          setHistoryHasMore(nextHistory.entries.length >= HISTORY_PAGE_SIZE);
        })
        .catch(() => {
          if (historyRequestRef.current === request) {
            setHistoryHasMore(false);
          }
        })
        .finally(() => {
          if (historyRequestRef.current === request) {
            setHistoryLoading(false);
            setInitialHistoryComplete(true);
          }
        });
    });
  }, [historySource, initialHistoryLoading]);

  useEffect(() => {
    collapsedRef.current = collapsed;
  }, [collapsed]);

  useEffect(() => {
    expandedReviewKeysRef.current = expandedReviewKeys;
  }, [expandedReviewKeys]);

  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);

  useEffect(() => {
    const removeListener = window.codiff.onCopyPendingCommentsRequest(() => {
      return surfaceCommandBridgeRef.current?.copyPendingComments() ?? '';
    });
    return removeListener;
  }, [reviewCommentsRef]);

  useEffect(() => {
    selectedPathRef.current = selectedPath;
  }, [selectedPath]);

  useEffect(() => {
    viewedRef.current = viewed;
  }, [viewed]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((current) => !current);
  }, []);

  const toggleWordWrap = useCallback(() => {
    void window.codiff.setWordWrap(!preferencesRef.current.wordWrap).catch(() => {});
  }, []);

  const expandSidebar = useCallback(() => {
    setSidebarCollapsed(false);
  }, []);

  const focusFileFilter = useCallback(() => {
    expandSidebar();
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('.sidebar-search');
      input?.focus();
      input?.select();
    });
  }, [expandSidebar]);

  const openFile = useCallback((file: ChangedFile) => {
    // Deleted files are still shown in diffs, but there is no current file to open.
    if (file.status === 'deleted') {
      return;
    }

    void window.codiff.openFile(file.path).catch(() => {});
  }, []);

  const getReviewCommandTarget = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState) {
      return null;
    }

    return resolveReviewCommandTarget({
      activeTarget: activeReviewCommandTargetRef.current,
      files: currentState.files,
      selectedPath: selectedPathRef.current,
      source: currentState.source,
      useActiveTarget:
        mainModeRef.current === 'review' &&
        sidebarModeRef.current === 'walkthrough' &&
        narrativeWalkthroughRef.current != null,
    });
  }, [activeReviewCommandTargetRef, mainModeRef, narrativeWalkthroughRef, sidebarModeRef]);

  const openSelectedFile = useCallback(() => {
    const target = getReviewCommandTarget();

    if (target) {
      openFile(target.file);
    }
  }, [getReviewCommandTarget, openFile]);

  const openSurfaceDiffSearch = useCallback(() => {
    surfaceCommandBridgeRef.current?.openDiffSearch();
  }, []);
  const copyPendingComments = useCallback(
    () => surfaceCommandBridgeRef.current?.copyPendingComments() ?? '',
    [],
  );
  useEffect(() => window.codiff.onFindInDiffs(openSurfaceDiffSearch), [openSurfaceDiffSearch]);
  const updateSurfaceCommandBridge = useCallback((bridge: ReviewSurfaceCommandBridge | null) => {
    surfaceCommandBridgeRef.current = bridge;
  }, []);

  const loadMoreHistory = useCallback(() => {
    if (historyLoading || !historyHasMore) {
      return;
    }

    const nextLimit = historyLimit + HISTORY_PAGE_SIZE;
    const request = historyRequestRef.current + 1;
    historyRequestRef.current = request;
    const requestedSourceKey = historySource ? getSourceRevisionKey(historySource) : '';
    const stateGeneration = stateGenerationRef.current;
    setHistoryLoading(true);
    window.codiff
      .getRepositoryHistory(nextLimit, historySource ?? undefined)
      .then((history) => {
        const currentSource = historySourceRef.current;
        const currentSourceKey = currentSource ? getSourceRevisionKey(currentSource) : '';
        if (
          historyRequestRef.current !== request ||
          stateGenerationRef.current !== stateGeneration ||
          currentSourceKey !== requestedSourceKey
        ) {
          return;
        }

        setHistoryEntries(history.entries);
        setHistoryLimit(nextLimit);
        setHistoryHasMore(history.entries.length >= nextLimit);
      })
      .catch(() => {
        if (historyRequestRef.current === request) {
          setHistoryHasMore(false);
        }
      })
      .finally(() => {
        if (historyRequestRef.current === request) {
          setHistoryLoading(false);
        }
      });
  }, [historyHasMore, historyLimit, historyLoading, historySource]);

  // Refresh the repository state in place after the working tree changed.
  // Unlike a window reload, this keeps all review UI state (selection, scroll,
  // search, walkthrough navigation, commit drafts, pending comments) and only
  // re-renders files whose reviewed code actually changed.
  useEffect(() => {
    if (repositoryRefreshStatus?.phase !== 'complete' || walkthroughStale) {
      return;
    }
    const timeout = window.setTimeout(() => setRepositoryRefreshStatus(null), 2500);
    return () => window.clearTimeout(timeout);
  }, [repositoryRefreshStatus, walkthroughStale]);

  const refreshRepository = useCallback(() => {
    const previousState = stateRef.current;
    if (!previousState || pendingSource) {
      return;
    }

    setRepositoryRefreshStatus({ phase: 'refreshing' });
    const request = repositoryRefreshRequestRef.current + 1;
    repositoryRefreshRequestRef.current = request;
    const sourceRequest = sourceRequestRef.current;
    reviewCommentsRequestRef.current += 1;
    reviewCommentsInFlightRef.current = null;
    const historyRequest = historyRequestRef.current + 1;
    historyRequestRef.current = historyRequest;
    const refreshSource = getRefreshSource(previousState.source);
    const refreshHistorySource = historySourceRef.current
      ? getRefreshSource(historySourceRef.current)
      : undefined;
    const pendingReviewComments = reviewComments.filter(isReviewDraft);

    Promise.all([
      getRepositoryState(refreshSource),
      window.codiff.getRepositoryHistory(historyLimit, refreshHistorySource),
    ])
      .then(([nextState, history]) => {
        if (
          repositoryRefreshRequestRef.current !== request ||
          sourceRequestRef.current !== sourceRequest ||
          historyRequestRef.current !== historyRequest
        ) {
          return;
        }

        const requestedState = {
          ...nextState,
          files: sortFiles(nextState.files),
        };
        const reconciliation = reconcileRepositoryRefresh({
          collapsed: collapsedRef.current,
          historySource: historySourceRef.current,
          mainMode: mainModeRef.current,
          nextState: requestedState,
          previousState,
          selectedPath: selectedPathRef.current,
        });
        const reviewedCodeChanged = reconciliation.walkthroughNeedsRefresh;
        const orderedState = reviewedCodeChanged
          ? requestedState
          : { ...requestedState, files: previousState.files };

        if (reviewedCodeChanged) {
          cancelDiffContentRequests();
          stateGenerationRef.current += 1;
          if (
            sidebarModeRef.current === 'walkthrough' ||
            narrativeWalkthrough != null ||
            walkthroughLoading
          ) {
            setWalkthroughStale(true);
          }
        }
        stateRef.current = orderedState;
        setState(orderedState);
        setReloadDeltaPaths(reconciliation.changedPaths);
        for (const path of reconciliation.changedPaths) {
          bumpItemVersion(path);
        }
        setCollapsed(reconciliation.collapsed);
        setHistoryEntries(history.entries);
        setHistoryHasMore(history.entries.length >= historyLimit);
        setHistoryLoading(false);
        setInitialHistoryComplete(true);
        setHistorySource(reconciliation.historySource);
        setReviewComments(
          mergeReviewComments(getReviewCommentsFromState(orderedState), pendingReviewComments),
        );
        setSelectedPath(reconciliation.selectedPath);
        if (reconciliation.mainMode !== mainModeRef.current) {
          setMainMode(reconciliation.mainMode);
        }
        setLocalChangesDetected(false);
        setRepositoryRefreshStatus({ phase: 'complete', updated: reviewedCodeChanged });
      })
      .catch((error: unknown) => {
        if (
          repositoryRefreshRequestRef.current === request &&
          sourceRequestRef.current === sourceRequest &&
          historyRequestRef.current === historyRequest
        ) {
          setHistoryLoading(false);
          setInitialHistoryComplete(true);
          setRepositoryRefreshStatus({
            phase: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        // Keep the current state; the banner stays up as a retry affordance.
      });
  }, [
    bumpItemVersion,
    cancelDiffContentRequests,
    getRepositoryState,
    historyLimit,
    mainModeRef,
    narrativeWalkthrough,
    pendingSource,
    reviewComments,
    setCollapsed,
    setMainMode,
    setReviewComments,
    setSelectedPath,
    sidebarModeRef,
    walkthroughLoading,
  ]);

  // ⌘R / the View menu's "Refresh Changes" item route here from the main
  // process instead of reloading the window.
  useEffect(() => window.codiff.onRefreshRequest(refreshRepository), [refreshRepository]);

  useEffect(() => {
    const writeCurrentReloadSelection = () => {
      const persistenceState = surfaceCommandBridgeRef.current?.getPersistenceState();
      writeReloadSelection(
        stateRef.current,
        persistenceState?.selectedPath ?? selectedPathRef.current,
        historySourceRef.current,
        mainModeRef.current,
      );
    };

    window.addEventListener('beforeunload', writeCurrentReloadSelection);
    return () => window.removeEventListener('beforeunload', writeCurrentReloadSelection);
  }, [mainModeRef]);

  const selectSource = useCallback(
    (source: ReviewSource, options: { fromBrowser?: boolean; throwOnError?: boolean } = {}) => {
      const currentState = stateRef.current;
      if (options.fromBrowser) {
        setBrowserReviewError(null);
      }
      const sourceKey = getSourceKey(source);
      const currentDisplayKey = getSourceKey(pendingSource ?? currentState?.source ?? source);
      if (currentDisplayKey === sourceKey) {
        return Promise.resolve();
      }

      saveCurrentSourceSession();
      cancelDiffContentRequests();
      cancelWalkthroughRequest();
      repositoryRefreshRequestRef.current += 1;
      const request = sourceRequestRef.current + 1;
      sourceRequestRef.current = request;
      reviewCommentsRequestRef.current += 1;
      reviewCommentsInFlightRef.current = null;
      historyRequestRef.current += 1;
      setHistoryLoading(false);
      setInitialHistoryComplete(true);
      setPendingSource(source);
      setRepositoryRefreshStatus(null);
      setWalkthroughStale(false);
      setSurfaceInitialScrollTarget(null);
      setLoadError(null);
      resetCommentFocus();
      setReloadDeltaPaths(new Set());
      setMainMode('review');
      setWalkthroughUnread(false);

      return getRepositoryState(source)
        .then((nextState) => {
          if (sourceRequestRef.current !== request) {
            return;
          }

          const orderedState = {
            ...nextState,
            files: sortFiles(nextState.files),
          };
          const session = sourceSessionsRef.current.get(getSourceRevisionKey(orderedState.source));
          const nextViewed = session?.viewed ?? readViewedForState(orderedState);
          const nextSelectedPath =
            session?.selectedPath &&
            orderedState.files.some((file) => file.path === session.selectedPath)
              ? session.selectedPath
              : (orderedState.files[0]?.path ?? null);
          const nextCollapsed =
            session?.collapsed ?? getCollapsedViewedPaths(orderedState.files, nextViewed);
          const nextExpandedReviewKeys = session?.expandedReviewKeys ?? new Set<string>();
          const sessionWalkthroughIsCurrent =
            session?.narrativeWalkthrough != null &&
            !haveChangedFiles(session.walkthroughFiles, orderedState.files);
          const nextNarrativeWalkthrough = sessionWalkthroughIsCurrent
            ? (session?.narrativeWalkthrough ?? null)
            : null;

          stateGenerationRef.current += 1;
          stateRef.current = orderedState;
          setState(orderedState);
          setHistorySource(getHistorySource(orderedState.source) ?? historySource);
          setCollapsed(new Set(nextCollapsed));
          setExpandedReviewKeys(new Set(nextExpandedReviewKeys));
          setItemVersionByKey({});
          setReviewComments(session?.reviewComments ?? getReviewCommentsFromState(orderedState));
          setReloadDeltaPaths(new Set());
          setViewed(nextViewed);
          setSelectedPath(nextSelectedPath);
          setNarrativeWalkthrough(nextNarrativeWalkthrough);
          setWalkthroughError(
            sessionWalkthroughIsCurrent ? (session.walkthroughError ?? null) : null,
          );
          setWalkthroughLoading(false);
          setWalkthroughUnread(false);
          setLocalChangesDetected(false);
          setPendingSource(null);
          if (!sessionWalkthroughIsCurrent) {
            refreshWalkthroughForState(orderedState, session?.narrativeWalkthrough ?? null);
          }
        })
        .catch((error: unknown) => {
          if (sourceRequestRef.current === request) {
            if (options.fromBrowser) {
              setBrowserReviewError({
                message: error instanceof Error ? error.message : String(error),
                source,
              });
            } else {
              setLoadError(getRepositoryLoadError(error));
            }
            setWalkthroughLoading(false);
            setPendingSource(null);
          }
          if (options.throwOnError) {
            throw error;
          }
        });
    },
    [
      cancelDiffContentRequests,
      cancelWalkthroughRequest,
      getRepositoryState,
      historySource,
      pendingSource,
      refreshWalkthroughForState,
      resetCommentFocus,
      saveCurrentSourceSession,
      setCollapsed,
      setExpandedReviewKeys,
      setItemVersionByKey,
      setMainMode,
      setNarrativeWalkthrough,
      setReviewComments,
      setSelectedPath,
      setViewed,
      setWalkthroughError,
      setWalkthroughLoading,
      setWalkthroughUnread,
    ],
  );

  const openReviewSource = useCallback(
    async (kind: OpenReviewSourceKind, value: string) => {
      if (kind === 'pull-request') {
        const url = await window.codiff.resolvePullRequestUrl(value);
        await selectSource({ type: 'pull-request', url }, { throwOnError: true });
        return;
      }

      await selectSource(
        kind === 'branch'
          ? { ref: value, type: 'branch-working-tree' }
          : { ref: value, type: 'commit' },
        { throwOnError: true },
      );
    },
    [selectSource],
  );

  const showOpenReviewSourceDialog = useCallback((kind: OpenReviewSourceKind) => {
    setOpenReviewSourceKind(kind);
  }, []);

  const openRepositoryFolder = useCallback(() => {
    void window.codiff.openRepositoryFolder().catch(() => {});
  }, []);

  useEffect(
    () => window.codiff.onOpenReviewSource(showOpenReviewSourceDialog),
    [showOpenReviewSourceDialog],
  );

  const commandBarCommands = useAppCommands({
    changeSidebarMode: changeSurfaceMode,
    copyPendingCommentsLabel: state
      ? getPendingCommentsLabel(getReviewAuthoringMode(state.source))
      : 'Copy Review Notes',
    focusFileFilter,
    getReviewCommandTarget,
    onCopyPendingComments: copyPendingComments,
    onOpenDiffSearch: openSurfaceDiffSearch,
    onOpenReviewSource: showOpenReviewSourceDialog,
    onOpenSelectedFile: openSelectedFile,
    onRefreshRepository: refreshRepository,
    onToggleSidebar: toggleSidebar,
    onToggleViewed: toggleViewed,
    onToggleWordWrap: toggleWordWrap,
    preferencesRef,
    viewedRef,
  });
  const desktopCommands = useMemo(
    () => commandBarCommands.filter((command) => !portableSurfaceCommandIds.has(command.id)),
    [commandBarCommands],
  );

  useEffect(() => {
    if (
      loadError ||
      (state &&
        (state.files.length === 0 ||
          showPlainCommitView ||
          (activeSurfaceMode === 'walkthrough' && !walkthroughLoading)))
    ) {
      onReady?.();
    }
  }, [activeSurfaceMode, loadError, onReady, showPlainCommitView, state, walkthroughLoading]);

  useEffect(() => {
    const source = state?.source;
    if (!source || source.type !== 'pull-request') {
      return;
    }
    const getReviewVersions = window.codiff.getReviewVersions;
    if (typeof getReviewVersions !== 'function') {
      let canceled = false;
      queueMicrotask(() => {
        if (!canceled) {
          setReviewVersionsLoading(false);
        }
      });
      return () => {
        canceled = true;
      };
    }
    let canceled = false;
    queueMicrotask(() => {
      if (!canceled) {
        setReviewVersionsLoading(true);
      }
    });
    const versionsRequest = getReviewVersions({
      includeActivity: false,
      source,
    });
    versionsRequest.then(
      (result) => {
        if (!canceled) {
          setReviewVersions(result.versions);
          setReviewVersionWarning(result.warning ?? null);
          setReviewVersionsLoading(false);
        }
      },
      (error: unknown) => {
        if (!canceled) {
          setReviewVersions([]);
          setReviewVersionWarning(error instanceof Error ? error.message : String(error));
          setReviewVersionsLoading(false);
        }
      },
    );
    return () => {
      canceled = true;
    };
  }, [state?.source]);

  useEffect(() => {
    const source = state?.source;
    if (
      !source ||
      source.type !== 'pull-request' ||
      !firstUsableMilestoneReportedRef.current ||
      reviewVersionsLoading
    ) {
      return;
    }
    const getReviewVersions = window.codiff.getReviewVersions;
    if (typeof getReviewVersions !== 'function') {
      return;
    }
    const sourceKey = getSourceKey(source);
    let canceled = false;
    void getReviewVersions({ includeActivity: true, source }).then(
      (result) => {
        if (canceled || !stateRef.current || getSourceKey(stateRef.current.source) !== sourceKey) {
          return;
        }
        const enrichedVersions = new Map(
          result.versions.map((version) => [version.versionId, version] as const),
        );
        setReviewVersions((current) =>
          current.map((version) => {
            const enriched = enrichedVersions.get(version.versionId);
            return enriched?.activity ? { ...version, activity: enriched.activity } : version;
          }),
        );
        if (result.warning) {
          setReviewVersionWarning((current) => [current, result.warning].filter(Boolean).join(' '));
        }
      },
      (error: unknown) => {
        if (!canceled) {
          const message = error instanceof Error ? error.message : String(error);
          setReviewVersionWarning((current) =>
            [current, `Reviewer activity unavailable: ${message}`].filter(Boolean).join(' '),
          );
        }
      },
    );
    return () => {
      canceled = true;
    };
  }, [reviewVersionsLoading, state?.source]);

  useEffect(() => {
    const subscribe = window.codiff.onReviewVersionEvolutionProgress;
    return typeof subscribe === 'function'
      ? subscribe(({ progress, requestId }) => {
          if (versionEvolutionRequestIdRef.current === requestId) {
            setVersionCommitEvolutionProgress(progress);
          }
        })
      : () => {};
  }, []);

  useEffect(
    () => () => {
      const requestId = versionEvolutionRequestIdRef.current;
      if (requestId) {
        void window.codiff.cancelReviewVersionEvolution?.(requestId);
      }
    },
    [],
  );

  const loadVersionCompare = useCallback(
    async (fromVersionId: ReviewVersionId, toVersionId: ReviewVersionId) => {
      const current = stateRef.current;
      if (current?.source.type !== 'pull-request' || fromVersionId === toVersionId) {
        return;
      }

      const request = ++versionCompareRequestRef.current;
      const previousEvolutionRequestId = versionEvolutionRequestIdRef.current;
      if (previousEvolutionRequestId) {
        void window.codiff.cancelReviewVersionEvolution?.(previousEvolutionRequestId);
      }
      const evolutionRequestId = `review-evolution-${crypto.randomUUID()}`;
      versionEvolutionRequestIdRef.current = evolutionRequestId;
      setNarrativeWalkthrough(null);
      setWalkthroughError(null);
      setVersionWalkthroughStructure(undefined);
      setVersionCompareFromVersionId(fromVersionId);
      setVersionCompareToVersionId(toVersionId);
      setVersionCompareError(null);
      setVersionCompareLoading(true);
      setVersionCommitEvolution(null);
      setVersionCommitEvolutionError(null);
      setVersionCommitEvolutionLoading(true);
      setVersionCommitEvolutionProgress({
        message: 'Reading previous and current commit stacks',
        phase: 'reading-stacks',
      });

      const comparisonRequest = {
        fromVersionId,
        requestId: evolutionRequestId,
        source: current.source,
        toVersionId,
      };
      const evolutionPromise = window.codiff.getReviewVersionEvolution(comparisonRequest).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );

      try {
        const result = await window.codiff.getReviewVersionAggregate(comparisonRequest);
        if (request !== versionCompareRequestRef.current) {
          return;
        }
        setVersionCompare(result.versionCompare);
        setVersionCompareFromVersionId(result.versionCompare.from.versionId);
        setVersionCompareToVersionId(result.versionCompare.to.versionId);
        if (result.warning) {
          setReviewVersionWarning(result.warning);
        }
      } catch (error: unknown) {
        if (request !== versionCompareRequestRef.current) {
          return;
        }
        setVersionCompare(null);
        setVersionCompareError(error instanceof Error ? error.message : String(error));
      } finally {
        if (request === versionCompareRequestRef.current) {
          setVersionCompareLoading(false);
        }
      }

      try {
        const outcome = await evolutionPromise;
        if ('error' in outcome) {
          throw outcome.error;
        }
        if (request !== versionCompareRequestRef.current) {
          return;
        }
        setVersionCommitEvolution(outcome.result.versionCommitEvolution);
        setVersionWalkthroughStructure(
          outcome.result.versionCommitEvolution.recommendation.suggestedStructure,
        );
        if (outcome.result.warning) {
          setReviewVersionWarning(outcome.result.warning);
        }
      } catch (error: unknown) {
        if (request !== versionCompareRequestRef.current) {
          return;
        }
        setVersionCommitEvolution(null);
        setVersionCommitEvolutionError(error instanceof Error ? error.message : String(error));
      } finally {
        if (request === versionCompareRequestRef.current) {
          setVersionCommitEvolutionLoading(false);
          setVersionCommitEvolutionProgress(null);
          if (versionEvolutionRequestIdRef.current === evolutionRequestId) {
            versionEvolutionRequestIdRef.current = null;
          }
        }
      }
    },
    [setNarrativeWalkthrough, setWalkthroughError],
  );

  const openVersionCompare = useCallback(() => {
    const suggested = suggestReviewComparison(reviewVersions);
    if (suggested) {
      void loadVersionCompare(suggested.fromVersionId, suggested.toVersionId);
    }
  }, [loadVersionCompare, reviewVersions]);

  const exitVersionCompare = useCallback(() => {
    versionCompareRequestRef.current += 1;
    const evolutionRequestId = versionEvolutionRequestIdRef.current;
    if (evolutionRequestId) {
      void window.codiff.cancelReviewVersionEvolution?.(evolutionRequestId);
      versionEvolutionRequestIdRef.current = null;
    }
    setVersionCompare(null);
    setVersionCompareFromVersionId(null);
    setVersionCompareToVersionId(null);
    setVersionCompareError(null);
    setVersionCompareLoading(false);
    setVersionCommitEvolution(null);
    setVersionCommitEvolutionError(null);
    setVersionCommitEvolutionLoading(false);
    setVersionCommitEvolutionProgress(null);
    setVersionWalkthroughStructure(undefined);
    setNarrativeWalkthrough(null);
    setWalkthroughError(null);
  }, [setNarrativeWalkthrough, setWalkthroughError]);

  const loadVersionUnitDiff = useCallback(
    async (unitId: EvolutionUnitId) => {
      const current = stateRef.current;
      if (current?.source.type !== 'pull-request') {
        return [];
      }
      const unit = versionCommitEvolution?.units.find(
        (candidate) => candidate.kind !== 'commit' && candidate.unitId === unitId,
      );
      if (!unit) {
        throw new Error(`Unknown Evolution Unit: ${unitId}`);
      }
      return window.codiff.getReviewVersionUnitDiff({
        source: current.source,
        unit,
      });
    },
    [versionCommitEvolution],
  );

  if (loadError) {
    return (
      <main className="empty-state">
        <div className="empty-panel squircle">
          <RepositoryLoadErrorPanel error={loadError} />
        </div>
      </main>
    );
  }

  if (!state) {
    return null;
  }

  if (!reviewContentReady) {
    return <ReviewSourceLoading />;
  }

  const source = state.source;
  const title =
    source.type === 'pull-request'
      ? source.title?.trim() || getSourceLabel(source)
      : source.type === 'commit'
        ? state.commitMetadata?.subject?.trim() || getSourceLabel(source)
        : getSourceLabel(source);
  const versionComparisonPreparing = Boolean(
    source.type === 'pull-request' &&
    versionCompareFromVersionId &&
    versionCompareToVersionId &&
    (versionCompareLoading || versionCommitEvolutionLoading),
  );
  const walkthroughStatus: ReviewWalkthroughStatus = walkthroughFileError
    ? 'idle'
    : walkthroughLoading || versionComparisonPreparing
      ? 'generating'
      : narrativeWalkthrough
        ? 'ready'
        : walkthroughError
          ? 'failed'
          : 'idle';
  const walkthroughAgent = launchOptions.agentBackend ?? config.settings.agentBackend;
  const snapshotState =
    reviewCommentRegions?.sourceKey === `${state.root}:${getSourceRevisionKey(state.source)}`
      ? {
          ...state,
          files: mergeReviewCommentRegionFiles(state.files, reviewCommentRegions.files),
        }
      : state;
  const reviewCommits = source.type === 'pull-request' ? toMergeRequestCommits(historyEntries) : [];
  const reviewClassification =
    source.type === 'pull-request'
      ? classifyTargetComparisonReviewStructure({
          commits: reviewCommits.map((commit) => ({
            authoredAt: commit.authoredAt,
            authorName: commit.authorName,
            message: commit.subject,
            parentShas: commit.parentShas,
            sha: commit.sha,
            shortSha: commit.shortSha,
            title: commit.subject,
            ...(commit.webUrl ? { webUrl: commit.webUrl } : {}),
          })),
          description: source.description,
          title: source.title,
        })
      : null;
  const targetBaseSha = source.type === 'pull-request' ? getTargetBaseSha(state) : null;
  const targetBaseEntry = targetBaseSha
    ? historyEntries.find((entry) => entry.scope === 'base' && entry.sha === targetBaseSha)
    : undefined;
  const versionComparisonActive = Boolean(
    source.type === 'pull-request' &&
    versionCompare &&
    versionCompareFromVersionId &&
    versionCompareToVersionId,
  );
  const activeVersionWalkthroughStructure: VersionComparisonReviewStructure =
    narrativeWalkthrough?.structure === 'commit-evolution' ||
    narrativeWalkthrough?.structure === 'complete-comparison'
      ? narrativeWalkthrough.structure
      : (versionWalkthroughStructure ??
        versionCommitEvolution?.recommendation.suggestedStructure ??
        'complete-comparison');
  const versionFrom = versionCompareFromVersionId
    ? reviewVersions.find((version) => version.versionId === versionCompareFromVersionId)
    : undefined;
  const versionTo = versionCompareToVersionId
    ? reviewVersions.find((version) => version.versionId === versionCompareToVersionId)
    : undefined;
  const snapshot = {
    ...buildSharedReviewSnapshot({
      preferences,
      ...(versionComparisonActive && versionFrom && versionTo
        ? {
            reviewScope: {
              from: {
                label: versionOptionLabelText(versionFrom),
                sha: versionOptionHeadSha(versionFrom),
              },
              kind: 'version-comparison' as const,
              structure: activeVersionWalkthroughStructure,
              to: {
                label: versionOptionLabelText(versionTo),
                sha: versionOptionHeadSha(versionTo),
              },
            },
          }
        : {
            reviewStructure:
              narrativeWalkthrough?.structure === 'commit-by-commit' ||
              narrativeWalkthrough?.structure === 'net-change'
                ? narrativeWalkthrough.structure
                : (reviewClassification?.structure ?? 'net-change'),
          }),
      state: snapshotState,
      title,
      walkthrough:
        persistedNarrativeWalkthrough ??
        createPlaceholderWalkthrough(state, title, walkthroughAgent),
    }),
    ...(source.type === 'pull-request'
      ? {
          reviewComments: providerInlineComments.map(toPullRequestExistingReviewComment),
        }
      : {}),
  };
  const generateWalkthrough = (options?: {
    force?: boolean;
    regenerateUnitId?: EvolutionUnitId;
    reviewStructure?: TargetComparisonReviewStructure | VersionComparisonReviewStructure;
  }) => {
    if (launchOptions.walkthroughFile || initialWalkthroughFileError || initialWalkthroughLoading) {
      return;
    }
    if (source.type !== 'pull-request') {
      return loadNarrativeWalkthrough({
        ...(options?.force ? { force: true } : {}),
        kind: 'single-diff',
        ...(options?.force && persistedNarrativeWalkthrough
          ? { previousWalkthrough: persistedNarrativeWalkthrough }
          : {}),
        source,
      });
    }
    if (!versionComparisonActive && !initialHistoryComplete) {
      return;
    }
    const request = versionComparisonActive
      ? {
          commits: reviewCommits.filter((commit) => commit.parentShas.length <= 1),
          ...(options?.force ? { force: true } : {}),
          kind: 'target-comparison' as const,
          previousWalkthrough: persistedNarrativeWalkthrough ?? undefined,
          ...(options?.regenerateUnitId ? { regenerateUnitId: options.regenerateUnitId } : {}),
          selection: {
            fromVersionId: versionCompareFromVersionId!,
            relation: 'version-comparison' as const,
            structure:
              options?.reviewStructure === 'commit-evolution' ||
              options?.reviewStructure === 'complete-comparison'
                ? options.reviewStructure
                : activeVersionWalkthroughStructure,
            toVersionId: versionCompareToVersionId!,
          },
          source,
        }
      : (() => {
          const range = state.files
            .flatMap((file) => file.sections)
            .find((section) => section.range)?.range;
          if (!range) {
            setWalkthroughError({
              reason: 'The pull request diff does not expose an immutable review range.',
              status: 'unavailable',
            });
            return null;
          }
          return {
            commits: reviewCommits.filter((commit) => commit.parentShas.length <= 1),
            ...(options?.force ? { force: true } : {}),
            kind: 'target-comparison' as const,
            previousWalkthrough: persistedNarrativeWalkthrough ?? undefined,
            selection: {
              range,
              relation: 'target-comparison' as const,
              structure:
                options?.reviewStructure === 'commit-by-commit' ||
                options?.reviewStructure === 'net-change'
                  ? options.reviewStructure
                  : (reviewClassification?.structure ?? 'net-change'),
            },
            source,
          };
        })();
    if (!request) {
      return;
    }
    if (request.selection.relation === 'version-comparison') {
      setVersionWalkthroughStructure(request.selection.structure);
    }
    return loadNarrativeWalkthrough(request);
  };
  const branchSource =
    historySource?.type === 'branch-diff'
      ? historySource
      : historySource?.type === 'branch-working-tree' &&
          historySource.baseSha &&
          historySource.headSha
        ? {
            baseSha: historySource.baseSha,
            headSha: historySource.headSha,
            ref: historySource.ref,
            type: 'branch-diff' as const,
          }
        : null;
  const isLocalCommitSource = source.type === 'working-tree';
  const providerSource =
    source.type === 'pull-request' && getProviderMutationDestination(source) ? source : null;
  const reviewAuthoringMode = getReviewAuthoringMode(source);
  const reviewedBase = source.type === 'pull-request' ? source.baseSha : undefined;
  const reviewedHead = source.type === 'pull-request' ? source.headSha : undefined;
  const earlierReviewDrafts = reviewedHead
    ? getPendingPullRequestReviewComments(providerDrafts).filter((comment) =>
        isDraftFromEarlierRevision(comment, reviewedHead, reviewedBase),
      )
    : [];
  const sharedDraftHandlers = {
    onCreate: createComment,
    onDelete: deleteComment,
    onDraftChange: updateActiveReviewCommentDraft,
    onUpdate: updateComment,
  };
  const annotationCapabilities: ReviewSurfaceCapabilities = providerSource
    ? {
        comments: {
          authoring: {
            canCreateInline: true,
            onAsk: askCodex,
          },
          destination: 'provider',
          inline: {
            onSubmit: async (comment, draft) =>
              toProviderSubmittedReviewComment(
                await window.codiff.submitPullRequestComment({
                  ...(state.draftScope && draft ? { drafts: [draft] } : {}),
                  comment,
                  source: providerSource,
                }),
                comment,
              ),
          },
          reviewSession: {
            drafts: {
              ...sharedDraftHandlers,
              onChange: setProviderDrafts,
              value: providerDrafts,
            },
            draftScope: state.draftScope,
            submit: ({ comments, drafts, outcome, summary, summaryDraft }) =>
              window.codiff.submitPullRequestReview({
                ...(summary ? { body: summary } : {}),
                ...(state.draftScope
                  ? {
                      drafts: [...(drafts ?? []), ...(summaryDraft ? [summaryDraft] : [])],
                    }
                  : {}),
                comments,
                event: toPullRequestReviewEvent(outcome),
                source: providerSource,
              }),
          },
        },
      }
    : source.type === 'pull-request'
      ? {}
      : {
          localReviewNotes: {
            canCreateInline: true,
            drafts: {
              ...sharedDraftHandlers,
              onChange: setLocalReviewNotes,
              value: localReviewNotes,
            },
            onAsk: askCodex,
          },
        };

  return (
    <ReviewSurface
      activeMode={{
        onChange: changeSurfaceMode,
        value: activeSurfaceMode,
      }}
      capabilities={{
        ...annotationCapabilities,
        content: {
          initialScrollTarget: surfaceInitialScrollTarget,
          itemVersionByKey,
          ...(!versionComparisonActive && state.diffStat
            ? {
                totalLineCount: {
                  additions: state.diffStat.additions,
                  countable: true,
                  deletions: state.diffStat.deletions,
                },
              }
            : {}),
          loadingSectionIds,
          onLoadCommentRegion: loadReviewCommentRegion,
          onLoadSection: loadDiffSection,
          onLoadSectionContents: resolveSectionContents,
          onRefreshMarkdown: refreshMarkdownFile,
          resolveImage,
          resolveSectionContents,
        },
        desktop: {
          beforeContent: (
            <>
              {!pendingSource && earlierReviewDrafts.length > 0 ? (
                <EarlierReviewDrafts comments={earlierReviewDrafts} onDiscard={deleteComment} />
              ) : null}
              <RepositoryChangeBanner
                onRefresh={refreshRepository}
                visible={
                  repositoryRefreshStatus == null &&
                  localChangesDetected &&
                  ((pendingSource ?? source).type === 'working-tree' ||
                    (pendingSource ?? source).type === 'branch-working-tree')
                }
              />
              <RepositoryRefreshBanner
                onRestartWalkthrough={() => {
                  setWalkthroughStale(false);
                  void generateWalkthrough({ force: true });
                }}
                onRetry={refreshRepository}
                status={repositoryRefreshStatus}
                walkthroughStale={walkthroughStale}
              />
              <ReviewCommentsLoadBanner
                onRetry={() => hydrateReviewComments(stateRef.current)}
                reason={
                  state.reviewCommentsLoadState === 'failed'
                    ? state.reviewCommentsError || 'Could not load review comments.'
                    : null
                }
              />
              <WalkthroughOutdatedBanner
                onDismiss={() => setWalkthroughFileError(null)}
                reason={walkthroughFileError?.reason ?? null}
              />
              {pendingSource ? <ReviewSourceLoading /> : null}
              {openReviewSourceKind ? (
                <OpenReviewSourceDialog
                  kind={openReviewSourceKind}
                  onClose={() => setOpenReviewSourceKind(null)}
                  onOpen={(value) => openReviewSource(openReviewSourceKind, value)}
                />
              ) : null}
            </>
          ),
          codeEditingStore,
          codeTheme: config.codeTheme,
          collapsed,
          commands: desktopCommands,
          ...(source.type === 'pull-request' && reviewCommits.length > 0
            ? {
                commitScope: {
                  commits: reviewCommits,
                  onLoadRangeDiff: async (fromSha: GitSha, toSha: GitSha) => {
                    const range = reviewCommitRange(reviewCommits, fromSha, toSha);
                    const rangeState = await window.codiff.getRepositoryState({
                      base: range.baseSha,
                      head: range.headSha,
                      symmetric: false,
                      type: 'range',
                    });
                    return sortFiles(rangeState.files);
                  },
                  targetBaseCommit: targetBaseEntry ? toMergeRequestCommit(targetBaseEntry) : null,
                },
              }
            : {}),
          ...(source.type === 'pull-request'
            ? {
                versionComparison: {
                  commitEvolution: versionCommitEvolution,
                  commitEvolutionError: versionCommitEvolutionError,
                  commitEvolutionLoading: versionCommitEvolutionLoading,
                  commitEvolutionProgress: versionCommitEvolutionProgress,
                  enabled: Boolean(
                    versionCompare ||
                    versionCompareLoading ||
                    versionCompareFromVersionId ||
                    versionCompareToVersionId,
                  ),
                  error: versionCompareError ?? reviewVersionWarning,
                  fromVersionId: versionCompareFromVersionId,
                  historyLoading: reviewVersionsLoading,
                  loading: versionCompareLoading,
                  onExit: exitVersionCompare,
                  onLoadUnitDiff: loadVersionUnitDiff,
                  onOpen: openVersionCompare,
                  onRangeChange: loadVersionCompare,
                  result: versionCompare,
                  toVersionId: versionCompareToVersionId,
                  versions: reviewVersions,
                },
              }
            : {}),
          ...(isLocalCommitSource && state.files.length > 0
            ? {
                commit: {
                  branch: state.branch,
                  draft: narrativeNavigation,
                  model: plainCommitModel,
                  onCommit: commitWalkthrough,
                  onCommitOutput: subscribeToCommitOutput,
                  onToggle: showPlainCommitView ? closeCommitView : openCommitView,
                  onUpdateMessage: updateWalkthroughCommitMessage,
                  open: showPlainCommitView,
                },
              }
            : {}),
          descriptionAssetUrls: state.descriptionAssetUrls,
          disableCodeViewWorkerPool,
          expandedReviewKeys,
          isSwitchingSource: pendingSource != null,
          isWindowFullscreen,
          onActiveWalkthroughReviewTargetChange: updateActiveWalkthroughReviewTarget,
          onCollapsedChange: setCollapsed,
          onExpandedReviewKeysChange: setExpandedReviewKeys,
          onFindDefinitions: window.codiff.findDefinitions,
          onOpenDefinition: (candidate) => {
            void window.codiff.openFile(candidate.path, candidate.lineNumber).catch(() => {});
          },
          onOpenFile: openFile,
          onOpenSelectedFile: openSelectedFile,
          onReady,
          onToggleViewed: toggleViewed,
          onViewedChange: setViewed,
          reloadDeltaPaths,
          reviewRequests: {
            error: browserReviewError,
            label:
              (reviewProjects.project?.provider ??
                (source.type === 'pull-request' ? source.provider : undefined)) === 'gitlab'
                ? 'MRs'
                : 'PRs',
            onDismissError: () => setBrowserReviewError(null),
            onRetryError: browserReviewError
              ? () => void selectSource(browserReviewError.source, { fromBrowser: true })
              : undefined,
            sidebar: (
              <ReviewRequestSidebar
                active={activeSurfaceMode === 'pull-requests'}
                currentSource={pendingSource ?? source}
                key={state.root}
                keymap={config.keymap}
                onSelect={(nextSource) => void selectSource(nextSource, { fromBrowser: true })}
                reviewProjects={reviewProjects}
                root={state.root}
              />
            ),
          },
          sidebarFooter: updateStatus ? (
            <UpdatePill
              onApply={() => {
                window.codiff.applyUpdate().then(setUpdateStatus, () => {});
              }}
              onDismiss={() => {
                window.codiff.dismissUpdate().then(setUpdateStatus, () => {});
              }}
              status={updateStatus}
            />
          ) : null,
          sourceMenu: (
            <OpenReviewSourceMenu
              onOpen={showOpenReviewSourceDialog}
              onOpenFolder={openRepositoryFolder}
            />
          ),
          viewed,
        },
        history: {
          branchSource,
          currentSource: pendingSource ?? source,
          entries: historyEntries,
          hasMore: historyHasMore,
          historySource,
          loading: historyLoading,
          onLoadMore: loadMoreHistory,
          onSelectSource: selectSource,
          pullRequestSource: historySource?.type === 'pull-request' ? historySource : null,
        },
        preferences: {
          diffLayout: {
            onChange: (value) => {
              void window.codiff.setDiffStyle(value).catch(() => {});
            },
            value: preferences.diffStyle,
          },
          outdatedVisibility: {
            onChange: (value) => {
              void window.codiff.setShowOutdated(value).catch(() => {});
            },
            value: preferences.showOutdated,
          },
          pendingCommentPrefix: {
            onChange: () => {},
            value: getPendingCommentsPrefix(reviewAuthoringMode, preferences.reviewCommentsPrefix),
          },
          selectedPath: {
            onChange: setSelectedPath,
            value: selectedPath,
          },
          wordWrap: {
            onChange: (value) => {
              void window.codiff.setWordWrap(value).catch(() => {});
            },
            value: preferences.wordWrap,
          },
        },
        walkthrough: {
          ...(isLocalCommitSource
            ? {
                commit: commitWalkthrough,
                commitOutput: subscribeToCommitOutput,
                updateCommitMessage: updateWalkthroughCommitMessage,
              }
            : {}),
          error: walkthroughFileError ? null : walkthroughError,
          generationProgress: walkthroughFileError ? null : walkthroughProgress.generation,
          generationReady:
            source.type !== 'pull-request' || versionComparisonActive || !historyLoading,
          onGenerate: generateWalkthrough,
          onShare: enabledShareWalkthrough,
          progress: walkthroughFileError ? null : (
            <WalkthroughProgress
              phase={walkthroughProgress.phase}
              progress={walkthroughProgress.generation}
              responseLabelIndex={walkthroughProgress.responseLabelIndex}
              stageRevision={walkthroughProgress.stageRevision}
            />
          ),
          status: walkthroughStatus,
          unread: walkthroughUnread,
        },
      }}
      externalUrl={source.type === 'pull-request' ? source.url : undefined}
      gitIdentity={gitIdentity}
      key={getSourceRevisionKey(source)}
      keymap={config.keymap}
      onCommandBridgeChange={updateSurfaceCommandBridge}
      pendingAssessmentThreadIds={pendingAssessmentThreadIds}
      providerLabel={
        source.type === 'pull-request' && source.provider === 'gitlab' ? 'GitLab' : 'GitHub'
      }
      sidebarPosition={config.settings.sidebarPosition}
      snapshot={snapshot}
      title={title}
    />
  );
}
