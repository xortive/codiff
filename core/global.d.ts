import type { NativeKeyboardLayout } from './config/keyboard-layout.ts';
import type { CodiffConfig } from './config/types.ts';
import type {
  AgentSkillStatus,
  ChangedFile,
  CodiffFeatureFlags,
  CodiffLaunchOptions,
  CodiffMarkdownDocument,
  CodiffPreferences,
  CodiffUpdateStatus,
  DefinitionSearchRequest,
  DefinitionSearchResult,
  DiffImageContentRequest,
  DiffImageContentResult,
  DiffSection,
  DiffSectionContentRequest,
  DiffSectionsContentRequest,
  DiffSectionsContentResult,
  GitIdentity,
  NarrativeWalkthroughRequestOptions,
  NarrativeWalkthroughRequest,
  NarrativeWalkthroughResult,
  NarrativeWalkthroughUpdate,
  OpenReviewSourceKind,
  PlanHandoffStatus,
  PlanReview,
  RepositoryHistory,
  RepositoryFileDocument,
  RepositoryState,
  ResolvedReviewSource,
  ReviewAssistantRequest,
  ReviewAssistantResult,
  ReviewProgressChange,
  ReviewProject,
  ReviewRequestListQuery,
  ReviewRequestPage,
  ReviewSource,
  ReviewVersionAggregateRequest,
  ReviewVersionAggregateResult,
  ReviewVersionCompareRequest,
  ReviewVersionCompareResult,
  ReviewVersionEvolutionRequest,
  ReviewVersionEvolutionProgressEvent,
  ReviewVersionEvolutionResult,
  ReviewVersionsRequest,
  ReviewVersionsResult,
  ReviewVersionUnitDiffRequest,
  SaveMarkdownDocumentRequest,
  SaveMarkdownDocumentResult,
  SaveRepositoryFileRequest,
  SaveRepositoryFileResult,
  SetPullRequestFileViewedRequest,
  SharePlanResult,
  SharedWalkthroughSnapshot,
  ShareWalkthroughResult,
  SubmitPullRequestCommentRequest,
  PullRequestGeneralCommentThread,
  PullRequestExistingReviewComment,
  RevisionContentBatchRequest,
  RevisionContentBatchResult,
  SubmitPullRequestReviewRequest,
  SubmitPullRequestReviewResult,
  TerminalHelperStatus,
  WalkthroughCommitMessageRequest,
  WalkthroughCommitMessageResult,
  WalkthroughCommitRequest,
  WalkthroughCommitResult,
  WalkthroughProgressEvent,
} from './types.ts';

declare module '*.css';

declare global {
  interface Window {
    codiff: {
      applyUpdate: () => Promise<CodiffUpdateStatus>;
      askReviewAssistant: (request: ReviewAssistantRequest) => Promise<ReviewAssistantResult>;
      cancelDiffContentRequest: (requestId: string) => void;
      cancelNarrativeWalkthrough: () => Promise<void>;
      cancelReviewVersionEvolution: (requestId: string) => Promise<void>;
      changeReviewDraft?: (
        scope: string,
        id: string,
        previousBody: string | null,
        draft:
          | import('./types.ts').StoredReviewDraft
          | import('./types.ts').ReviewSummaryDraft
          | null,
      ) => void;
      completePlan: (review: PlanReview, status: PlanHandoffStatus) => Promise<void>;
      createWalkthroughCommit: (
        request: WalkthroughCommitRequest,
      ) => Promise<WalkthroughCommitResult>;
      decreaseCodeFontSize: () => Promise<void>;
      dismissUpdate: () => Promise<CodiffUpdateStatus>;
      findDefinitions: (request: DefinitionSearchRequest) => Promise<DefinitionSearchResult>;
      getAgentSkillStatus: () => Promise<AgentSkillStatus>;
      getConfig: () => Promise<CodiffConfig>;
      getFeatureFlags: () => Promise<CodiffFeatureFlags>;
      getGitIdentity: () => Promise<GitIdentity>;
      getKeyboardLayout: () => Promise<NativeKeyboardLayout | null>;
      getLaunchOptions: () => Promise<CodiffLaunchOptions>;
      getMarkdownDocument: (request: {
        kind: CodiffMarkdownDocument['kind'];
        path: string;
      }) => Promise<CodiffMarkdownDocument>;
      getNarrativeWalkthrough: (
        request: NarrativeWalkthroughRequest,
      ) => Promise<NarrativeWalkthroughResult>;
      getPlanReview: () => Promise<PlanReview | null>;
      getPreferences: () => Promise<CodiffPreferences>;
      getRepositoryFile: (path: string) => Promise<RepositoryFileDocument>;
      getRepositoryHistory: (limit?: number, source?: ReviewSource) => Promise<RepositoryHistory>;
      getRepositoryState: (source?: ReviewSource) => Promise<RepositoryState>;
      getReviewComments: (
        source: Extract<ReviewSource, { type: 'pull-request' }>,
        requestId?: string,
      ) => Promise<{
        generalComments: ReadonlyArray<PullRequestGeneralCommentThread>;
        reviewComments: ReadonlyArray<PullRequestExistingReviewComment>;
      }>;
      getReviewProjects: () => Promise<ReadonlyArray<ReviewProject>>;
      getReviewVersionAggregate: (
        request: ReviewVersionAggregateRequest,
      ) => Promise<ReviewVersionAggregateResult>;
      getReviewVersionCompare: (
        request: ReviewVersionCompareRequest,
      ) => Promise<ReviewVersionCompareResult>;
      getReviewVersionEvolution: (
        request: ReviewVersionEvolutionRequest,
      ) => Promise<ReviewVersionEvolutionResult>;
      getReviewVersions: (request: ReviewVersionsRequest) => Promise<ReviewVersionsResult>;
      getReviewVersionUnitDiff: (
        request: ReviewVersionUnitDiffRequest,
      ) => Promise<ReadonlyArray<ChangedFile>>;
      getTerminalHelperStatus: () => Promise<TerminalHelperStatus>;
      getUpdateStatus: () => Promise<CodiffUpdateStatus>;
      increaseCodeFontSize: () => Promise<void>;
      installAgentSkill: () => Promise<AgentSkillStatus>;
      installTerminalHelper: () => Promise<TerminalHelperStatus>;
      isWindowFullScreen: () => Promise<boolean>;
      listReviewRequests: (query: ReviewRequestListQuery) => Promise<ReviewRequestPage>;
      markPlanReady: () => Promise<void>;
      markWindowReady: () => void;
      onConfigChanged: (callback: (config: CodiffConfig) => void) => () => void;
      onCopyPendingCommentsRequest: (callback: () => string | Promise<string>) => () => void;
      onFindInDiffs: (callback: () => void) => () => void;
      onKeyboardLayoutChanged: (callback: (layout: NativeKeyboardLayout) => void) => () => void;
      onMarkdownDocumentChanged: (
        callback: (
          change:
            | { deleted: true; id: string }
            | { deleted: false; document: CodiffMarkdownDocument; id: string },
        ) => void,
      ) => () => void;
      onNarrativeWalkthroughUpdated: (
        callback: (update: NarrativeWalkthroughUpdate) => void,
      ) => () => void;
      onOpenReviewSource: (callback: (kind: OpenReviewSourceKind) => void) => () => void;
      onPlanCloseRequested: (callback: () => void) => () => void;
      onRefreshRequest: (callback: () => void) => () => void;
      onRepositoryChanged: (callback: (change: { root: string }) => void) => () => void;
      onReviewVersionEvolutionProgress: (
        callback: (event: ReviewVersionEvolutionProgressEvent) => void,
      ) => () => void;
      onUpdateStatusChanged: (callback: (status: CodiffUpdateStatus) => void) => () => void;
      onWalkthroughCommitOutput: (callback: (chunk: string) => void) => () => void;
      onWalkthroughProgress: (callback: (progress: WalkthroughProgressEvent) => void) => () => void;
      onWindowFullScreenChanged: (callback: (isFullScreen: boolean) => void) => () => void;
      openConfigFile: () => Promise<void>;
      openFile: (path: string, lineNumber?: number) => Promise<void>;
      openReleasePage: () => Promise<void>;
      openRepositoryFolder: () => Promise<void>;
      readReviewDrafts?: (
        scope: string,
      ) => ReadonlyArray<import('./types.ts').StoredReviewDraft> | null;
      readReviewSummary?: (
        scope: string,
        id: string,
      ) => import('./types.ts').ReviewSummaryDraft | null;
      readRevisionContent: (
        request: RevisionContentBatchRequest,
      ) => Promise<RevisionContentBatchResult>;
      reportInitialLoadMilestone: (
        name: 'deferred-review-data-complete' | 'first-usable-review-rendered',
      ) => void;
      resetCodeFontSize: () => Promise<void>;
      resolvePullRequestUrl: (value: string) => Promise<string>;
      saveMarkdownDocument: (
        request: SaveMarkdownDocumentRequest,
      ) => Promise<SaveMarkdownDocumentResult>;
      savePlanReview: (review: PlanReview) => Promise<PlanReview>;
      saveRepositoryFile: (request: SaveRepositoryFileRequest) => Promise<SaveRepositoryFileResult>;
      saveReviewProgress?: (change: ReviewProgressChange) => Promise<void>;
      setDiffStyle: (value: CodiffPreferences['diffStyle']) => Promise<void>;
      setPullRequestFileViewed: (request: SetPullRequestFileViewedRequest) => Promise<void>;
      setShowOutdated: (value: boolean) => Promise<void>;
      setShowWhitespace: (value: boolean) => Promise<void>;
      setWordWrap: (value: boolean) => Promise<void>;
      sharePlan: (review: PlanReview) => Promise<SharePlanResult>;
      shareWalkthrough: (snapshot: SharedWalkthroughSnapshot) => Promise<ShareWalkthroughResult>;
      showInFolder: (path: string) => Promise<void>;
      submitPullRequestComment: (
        request: SubmitPullRequestCommentRequest,
      ) => Promise<PullRequestExistingReviewComment>;
      submitPullRequestReview: (
        request: SubmitPullRequestReviewRequest,
      ) => Promise<SubmitPullRequestReviewResult>;
      updateWalkthroughCommitMessage: (
        request: WalkthroughCommitMessageRequest,
      ) => Promise<WalkthroughCommitMessageResult>;
    };
  }
}
